import { describe, expect, test } from "bun:test";
import { DateTime, Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import {
  hasCompleteClaimRateSegment as hasCompleteManagerSegment,
  listClaimSubmissions,
  listInterestCalculations,
  recalculateSubmission,
  recalculateSubmissionItems,
} from "./claims-interest";
import { buildPortalInterestDraft, hasCompleteClaimRateSegment, parseRateSegmentsJson } from "./claims-portal-interest";

test("仅本金或仅填写计息区间时不发送利率，忽略旧版空区间的默认分段", () => {
  expect(hasCompleteClaimRateSegment({ annual_rate: 0.06, start: null, end: null })).toBe(false);
  expect(buildPortalInterestDraft({ start: "", end: "", segmentsJson: "" })).toEqual({
    ok: true,
    fields: { interest_start: null, interest_end: null, interest_method: null },
  });
  expect(buildPortalInterestDraft({ start: "2026-01-01", end: "2026-02-01", segmentsJson: "" })).toEqual({
    ok: true,
    fields: { interest_start: "2026-01-01T00:00:00.000Z", interest_end: "2026-02-01T00:00:00.000Z", interest_method: null },
  });
});

test("主动填写年利率与有效日期后才生成计息分段", () => {
  const input = { annualRate: 0, segmentsJson: "", start: "2026-01-01", end: "2026-02-01" };
  expect(buildPortalInterestDraft({ ...input, end: "" })).toMatchObject({
    ok: true, fields: { interest_end: null, rate_segments: [{ annual_rate: 0, start: input.start }] },
  });
  expect(buildPortalInterestDraft(input)).toMatchObject({
    ok: true, fields: { rate_segments: [{ annual_rate: 0, start: input.start, end: input.end }], interest_method: "simple" },
  });
  expect(buildPortalInterestDraft({ start: "", end: "", segmentsJson: JSON.stringify([
    { annual_rate: 0.05, start: input.start, end: input.end },
    { annual_rate: 0.08, start: input.end, end: "2026-03-01" },
  ]) })).toMatchObject({
    ok: true, fields: { interest_start: "2026-01-01T00:00:00.000Z", interest_end: null },
  });
});
test("public JSON dates and manager SDK dates keep the same filing semantics", () => {
  const valid={annual_rate:0, start:"2026-02-01", end:"2026-03-01"};
  expect(hasCompleteClaimRateSegment(valid)).toBe(true);
  expect(hasCompleteManagerSegment(valid)).toBe(true);
  expect(hasCompleteClaimRateSegment({...valid,start:"2026-02-30"})).toBe(false);
  expect(hasCompleteClaimRateSegment({...valid,end:null})).toBe(false);
  expect(hasCompleteManagerSegment({...valid,start:new DateTime("2026-02-01T00:00:00Z"),end:new DateTime("2026-03-01T00:00:00Z")})).toBe(true);
});
import { createBrowserConn, type SurrealConn } from "./surreal";

type Call = { kind: "query"; sql: string } | { kind: "create"; table: string; data: Record<string, unknown> };

function fakeConn(opts: {
  submission?: Record<string, unknown> | null;
  submissions?: Array<Record<string, unknown>>;
  calculations?: Array<Record<string, unknown>>;
}): { conn: SurrealConn; calls: Call[] } {
  const calls: Call[] = [];
  const conn = {
    async query<T>(sql: string): Promise<T[]> {
      calls.push({ kind: "query", sql });
      if (sql.includes("FROM interest_calculation")) {
        return (opts.calculations ?? []) as T[];
      }
      if (sql.includes("FROM $submission")) {
        return (opts.submission ? [opts.submission] : []) as T[];
      }
      if (sql.includes("FROM claim_submission")) {
        return (opts.submissions ?? []) as T[];
      }
      return [] as T[];
    },
    async createRecord<T>(table: string, data: Record<string, unknown>): Promise<T> {
      calls.push({ kind: "create", table, data });
      return { id: "interest_calculation:t1", ...data } as T;
    },
  } as unknown as SurrealConn;
  return { conn, calls };
}

const manualSubmission = {
  id: "claim_submission:s1",
  principal: 100000,
  interest_start: new DateTime("2024-01-01T00:00:00Z"),
  interest_end: new DateTime("2025-01-01T00:00:00Z"),
  interest_method: "simple",
  rate_segments: [
    { start: "2024-01-01", end: "2024-07-01", annual_rate: 0.06 },
    { start: "2024-07-01", end: "2025-01-01", annual_rate: 0.08 },
  ],
  penalty: null,
};

describe("recalculateSubmission", () => {
  test("手算例题快照：分段与合计写库，rule_version 持久化", async () => {
    const { conn, calls } = fakeConn({ submission: manualSubmission });
    const res = await recalculateSubmission(conn, "claim_submission:s1");

    expect(res.ok).toBe(true);
    const create = calls.find((c) => c.kind === "create");
    expect(create).toBeDefined();
    if (create?.kind !== "create") throw new Error("expected create call");
    expect(create.table).toBe("interest_calculation");
    expect(create.data.rule_version).toBe("interest-rules/v1");
    expect(create.data.days_total).toBe(366);
    expect((create.data.segments as Array<Record<string, unknown>>).map((s) => s.interest))
      .toEqual([2991.78, 4032.88]);
    expect(create.data.total_interest).toBe(7024.66);
    expect(create.data.penalty_amount).toBe(0);
    expect(create.data.total_amount).toBe(7024.66);
    expect((create.data.inputs as Record<string, unknown>).interest_start).toBe("2024-01-01");
    expect(create.data.calculated_at).toBeInstanceOf(DateTime);
  });

  test("申报不存在 → submission-not-found，不写库", async () => {
    const { conn, calls } = fakeConn({ submission: null });
    const res = await recalculateSubmission(conn, "claim_submission:missing");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("submission-not-found");
    expect(calls.filter((c) => c.kind === "create")).toHaveLength(0);
  });

  test("无效申报（空分段/缺起息日/截止不晚于起息）→ 明确错误且不写半截金额", async () => {
    for (const [code, patch] of [
      ["empty-rate-segments", { rate_segments: [] }],
      ["missing-interest-start", { interest_start: null }],
      ["interest-end-not-after-start", { interest_end: new DateTime("2023-01-01T00:00:00Z") }],
      ["invalid-rate-segment", { rate_segments: [{ start: "2024-01-01", end: "2025-01-01" }] }],
    ] as const) {
      const { conn, calls } = fakeConn({ submission: { ...manualSubmission, ...patch } });
      const res = await recalculateSubmission(conn, "claim_submission:s1");
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe(code);
      expect(calls.filter((c) => c.kind === "create")).toHaveLength(0);
    }
  });

  test("只读申报：不触碰 creditor_roster / enterprise_ledger，不写 claim_submission", async () => {
    const { conn, calls } = fakeConn({ submission: manualSubmission });
    await recalculateSubmission(conn, "claim_submission:s1");
    const sql = calls.filter((c) => c.kind === "query").map((c) => (c as { sql: string }).sql).join("\n");
    expect(sql).not.toContain("creditor_roster");
    expect(sql).not.toContain("enterprise_ledger");
    expect(calls.filter((c) => c.kind === "create").map((c) => (c as { table: string }).table))
      .toEqual(["interest_calculation"]);
  });
});

describe("listClaimSubmissions", () => {
  test("只读列出申报行并规整字段", async () => {
    const submissions = [{
      id: "claim_submission:s1",
      identity_code: "91320100MA01HC001X",
      status: "draft",
      principal: 100000,
      submitted_at: new DateTime("2024-06-01T00:00:00Z"),
      interest_start: new DateTime("2024-05-01T00:00:00Z"),
    }];
    const { conn } = fakeConn({ submissions });
    const rows = await listClaimSubmissions(conn);
    expect(rows).toEqual([{
      id: "claim_submission:s1",
      identity_code: "91320100MA01HC001X",
      status: "draft",
      principal: 100000,
      submitted_at: "2024-06-01T00:00:00.000Z",
      interest_start: "2024-05-01",
      interest_end: null,
    }]);
  });
});

describe("parseRateSegmentsJson", () => {
  test("留空 → null（走单段简表）", () => {
    expect(parseRateSegmentsJson("")).toEqual({ ok: true, segments: null });
    expect(parseRateSegmentsJson("   ")).toEqual({ ok: true, segments: null });
  });

  test("合法两段数组原样返回", () => {
    const res = parseRateSegmentsJson(
      '[{"start":"2024-01-01","end":"2024-07-01","annual_rate":0.06},{"start":"2024-07-01","end":"2025-01-01","annual_rate":0.08}]',
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.segments).toHaveLength(2);
  });

  test("非法 JSON / 非数组 / 空数组 / 非对象元素 → 错误", () => {
    for (const bad of ["{", "123", "[]", "[1]", '"x"']) {
      const res = parseRateSegmentsJson(bad);
      expect(res.ok).toBe(false);
    }
  });
});

describe("listInterestCalculations", () => {
  test("历史快照按 calculated_at 倒序返回，rule_version/segments 原样读出", async () => {
    const calculations = [{
      id: "interest_calculation:old",
      submission_id: "claim_submission:s1",
      rule_version: "interest-rules/v1",
      inputs: { principal: 100000 },
      segments: [{ index: 0, days: 182, interest: 2991.78 }],
      days_total: 366,
      total_interest: 7024.66,
      penalty_amount: 0,
      total_amount: 7024.66,
      calculated_at: new DateTime("2024-06-01T00:00:00Z"),
    }];
    const { conn } = fakeConn({ calculations });
    const rows = await listInterestCalculations(conn, "claim_submission:s1");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.rule_version).toBe("interest-rules/v1");
    expect(rows[0]!.segments[0]!.interest).toBe(2991.78);
  });
});

test("管理人补录起息日和年利率，以受理日作为止息上限并记录覆盖依据", async () => {
  const { conn, calls } = fakeConn({ submission: {
    id: "claim_submission:s1", principal: 36500, acceptance_date: "2026-02-01",
  } });
  const result = await recalculateSubmission(conn, "claim_submission:s1", {
    interestStartOverride: "2026-01-01", interestEndOverride: "2026-03-01", annualRateOverride: 0.05,
  });
  expect(result).toMatchObject({ ok: true, result: { interest_end: "2026-02-01", days_total: 31, total_interest: 155 } });
  expect(calls.find((call) => call.kind === "create")).toMatchObject({
    data: { inputs: { interest_start_override: "2026-01-01", interest_end_override: "2026-03-01",
      annual_rate_override: 0.05, acceptance_date: "2026-02-01" } },
  });
});

test("受理日裁切原计息分段，并保留早于受理日的手动止息日", async () => {
  const { conn } = fakeConn({ submission: { ...manualSubmission, acceptance_date: "2024-08-01" } });
  expect(await recalculateSubmission(conn, "claim_submission:s1")).toMatchObject({
    ok: true, result: { interest_end: "2024-08-01", segments: [
      { end: "2024-07-01", annual_rate: 0.06 }, { end: "2024-08-01", annual_rate: 0.08 },
    ] },
  });
  expect(await recalculateSubmission(conn, "claim_submission:s1", { interestEndOverride: "2024-03-01" })).toMatchObject({
    ok: true, result: { interest_end: "2024-03-01", segments: [{ end: "2024-03-01", annual_rate: 0.06 }] },
  });
  expect(await recalculateSubmission(conn, "claim_submission:s1", { interestEndOverride: "2024-02-30" })).toMatchObject({
    ok: false, error: { code: "invalid-interest-end" },
  });
});

test("逐笔重算按分项、覆写和申报费率分别计息，保存唯一一条带分项归属的快照", async () => {
  const start = "2026-01-01";
  const cutoff = "2026-03-01";
  const { conn, calls } = fakeConn({ submission: {
    id: "claim_submission:s1", acceptance_date: cutoff,
    interest_start: new DateTime(`${start}T00:00:00Z`), interest_end: new DateTime("2026-04-01T00:00:00Z"),
    rate_segments: [{ start, end: "2026-04-01", annual_rate: 0.05 }], penalty: 15,
    claim_items: [
      { title: "分段借款", nature: "secured", principal: 36500, penalty: 3, annual_rate: 0.99, rate_segments: [
        { start, end: "2026-02-01", annual_rate: 0.04 }, { start: "2026-02-01", end: "2026-04-01", annual_rate: 0.08 },
      ] },
      { title: "律师覆盖", nature: "ordinary", principal: 36500, penalty: 5, interest_start: "2026-01-10", annual_rate: 0.01 },
      { title: "沿用申报", nature: "ordinary", principal: 36500 },
      { title: "分项年利率", nature: "ordinary", principal: 36500, interest_start: "2026-01-15", interest_end: "2026-01-20", annual_rate: 0.07 },
      { title: "仅违约金", nature: "ordinary", principal: 0, penalty: 7 },
    ],
  } });
  const override = { start: "2026-02-01", end: "2026-02-11", annualRate: 0 };
  expect(await recalculateSubmissionItems(conn, "claim_submission:s1", { 1: override })).toMatchObject({
    ok: true, calculation_id: "interest_calculation:t1", total_interest: 678,
    items: [
      { item_index: 0, title: "分段借款", nature: "secured", start, end: cutoff, days_total: 59, annual_rate: null, total_interest: 348 },
      { item_index: 1, start: override.start, end: override.end, days_total: 10, annual_rate: 0, total_interest: 0 },
      { item_index: 2, start, end: cutoff, days_total: 59, annual_rate: 0.05, total_interest: 295 },
      { item_index: 3, days_total: 5, annual_rate: 0.07, total_interest: 35 },
    ],
  });
  expect(calls.filter((call) => call.kind === "create")).toMatchObject([{
    table: "interest_calculation", data: {
      inputs: { mode: "per_item", acceptance_date: cutoff, items: [
        { item_index: 0, penalty_amount: 3 }, { item_index: 1, overrides: override, penalty_amount: 5 },
        { item_index: 2, penalty_amount: 0 }, { item_index: 3, penalty_amount: 0 },
      ] },
      days_total: 133, total_interest: 678, penalty_amount: 15, total_amount: 693,
      segments: [
        { item_index: 0, item_title: "分段借款", annual_rate: 0.04 }, { item_index: 0, item_title: "分段借款", end: cutoff, annual_rate: 0.08 },
        { item_index: 1, annual_rate: 0 }, { item_index: 2, annual_rate: 0.05 }, { item_index: 3, annual_rate: 0.07 },
      ],
    },
  }]);
});

test("逐笔重算遇到失败项时保留其序号及标题，之前成功的分项也不落库", async () => {
  const row = { ...manualSubmission, claim_items: [
    { title: "有效分项", nature: "ordinary", principal: 36500 },
    { title: "期间有误的分项", nature: "ordinary", principal: 36500, interest_end: "2024-02-30" },
  ] };
  const { conn, calls } = fakeConn({ submission: row });
  expect(await recalculateSubmissionItems(conn, "claim_submission:s1")).toEqual({ ok: false,
    error: { code: "invalid-interest-end", message: "第 2 笔债权「期间有误的分项」：止息日无效", item_index: 1, item_title: "期间有误的分项" } });
  expect(calls).toHaveLength(1);
  for (const claim_items of [undefined, [], [{ title: "仅利息", principal: 0 }]]) {
    const fixture = fakeConn({ submission: { ...row, claim_items } });
    expect(await recalculateSubmissionItems(fixture.conn, "claim_submission:s1")).toMatchObject({ ok: false, error: { code: "no-positive-claim-items" } });
    expect(fixture.calls).toHaveLength(1);
  }
});

const binary = process.env.SURREAL_BINARY;
test.skipIf(!binary)("公司 fork：逐笔重算快照兼容实际模板，失败后既无新快照也未改动申报", async () => {
  const reserve = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const address = `127.0.0.1:${reserve.port}`;
  reserve.stop(true);
  const password = crypto.randomUUID();
  const fork = Bun.spawn([binary!, "start", "--allow-all", "--bind", address, "--user", "fixture", "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" });
  const db = new Surreal();
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fetch(`http://${address}/health`).then((res) => res.ok, () => false)) break;
      if (fork.exitCode !== null || attempt === 99) throw new Error("公司 fork 未启动");
      await Bun.sleep(50);
    }
    await db.connect(`ws://${address}/rpc`, { namespace: "main", database: "ws_claim_items",
      authentication: { username: "fixture", password } });
    for (const migration of await loadTemplateScripts({ oidcJwksUrl: "https://fixture.test/jwks" })) await db.query(migration.sql).collect();
    const conn = createBrowserConn(db);
    await conn.query(`
      CREATE bankruptcy_case:current SET case_name = "逐笔计息", acceptance_date = "2026-02-01";
      CREATE creditor_roster:item SET name = "逐笔测试债权人", identity_code = "FIXTURE-ITEM", subject_type = "enterprise";
      CREATE claim_submission:item SET roster_id = creditor_roster:item, identity_code = "FIXTURE-ITEM", status = "submitted",
        principal = 73000, penalty = 2, interest_start = d"2026-01-01T00:00:00Z",
        rate_segments = [{ start: "2026-01-01", end: "2026-03-01", annual_rate: 0.05 }], claim_items = [
          { title: "按合同利率", nature: "ordinary", principal: 36500, annual_rate: 0.04, penalty: 2 },
          { title: "按申报利率", nature: "secured", principal: 36500, interest_start: "2026-01-22", interest_end: "2026-03-01" }
        ];
    `);
    const id = "claim_submission:item";
    const before = await conn.query("SELECT * FROM claim_submission:item;");
    expect(await recalculateSubmissionItems(conn, id)).toMatchObject({ ok: true, total_interest: 174 });
    expect(await recalculateSubmissionItems(conn, id, { 1: { start: "2026-02-01" } })).toMatchObject({
      ok: false, error: { item_index: 1, item_title: "按申报利率" },
    });
    expect(await listInterestCalculations(conn, id)).toMatchObject([{
      inputs: { mode: "per_item", acceptance_date: "2026-02-01", items: [{ title: "按合同利率" }, { title: "按申报利率" }] },
      segments: [{ item_index: 0, item_title: "按合同利率" }, { item_index: 1, item_title: "按申报利率" }],
      total_interest: 174, penalty_amount: 2, total_amount: 176,
    }]);
    expect(await conn.query("SELECT * FROM claim_submission:item;")).toEqual(before);
  } finally {
    await db.close();
    fork.kill();
    await fork.exited;
  }
}, 20_000);
