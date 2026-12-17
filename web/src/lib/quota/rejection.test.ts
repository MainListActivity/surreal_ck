import { expect, test } from "bun:test";
import { mapQuotaFailure } from "@surreal-ck/shared/native-quota";
import { createBrowserConn } from "../surreal";
import { createResearchSaveClient } from "../research-save-client";
import { quotaConflict } from "../write-conflict.fixture";
import { retryConflictedTransaction } from "./transaction-retry";
import {
  apiNotice, checkQuotaResponse, listenQuota, nativeNotice, notifyCapacityGaps,
  notifyDatabase, quotaPresentation, quotaText, type QuotaNotice,
} from "./rejection";

function engine(code = "quota_exceeded", retryable = false) {
  return { kind: "Quota", details: { code, retryable, details: { violations: [
    { resource: "field", table: "ent_a", rule_ids: ["private"], current: 24, limit: 24, projected: 25, delta: 1, over_by: 1 },
    { resource: "record", table: "ent_b", rule_ids: [], current: 49, limit: 50, projected: 52, delta: 3, over_by: 2 },
  ] } } };
}

function observe() {
  const seen: QuotaNotice[] = [];
  const stop = listenQuota({ viewer: db => db === "old" ? null : "workspace_admin", show: notice => seen.push(notice) });
  return { seen, stop };
}

test("管理员显示真实当前值、上限和系统字段，不把批量写入预计值当用量", () => {
  const notice = nativeNotice(mapQuotaFailure({ cause: engine() }, { kind: "workspace_admin" }));
  expect(quotaText(notice, "zh")).toContain("当前 24，上限 24（含 2 个系统字段）");
  expect(quotaText(notice, "en")).toContain("includes 2 system fields");
  expect(quotaText(notice, "en")).toContain("49 used, limit 50");
  expect(JSON.stringify(notice)).not.toMatch(/private|ent_|52/);
});

test("参与者只看到自己操作的资源名及下一步", () => {
  const notice = nativeNotice(mapQuotaFailure(engine(), { kind: "participant", operated_table: "ent_b" }));
  expect(quotaText(notice, "zh")).toContain("删除不需要的行");
  expect(quotaText(notice, "en")).toContain("Rows");
  expect(JSON.stringify(notice)).not.toMatch(/field|ent_|private|49|50/);
});

test("原生策略、账本、版本和兼容性错误中英文均有下一步", () => {
  for (const code of ["quota_conflict", "quota_policy_changed", "quota_ledger_unavailable",
    "quota_ledger_rebuilding", "quota_generation_mismatch", "quota_policy_invalid", "quota_policy_exists",
    "quota_policy_not_found", "quota_rule_not_found", "native_quota_contract_incompatible", "quota_backend_incompatible"]) {
    const notice = nativeNotice(mapQuotaFailure(engine(code), { kind: "workspace_admin" }));
    expect(notice).toEqual(apiNotice({ error: { code } }));
    expect(quotaText(notice, "zh")).toMatch(/重试|联系/);
    expect(quotaText(notice, "en")).toMatch(/retry|contact|try again/i);
  }
});

test("额度、附件、会议和旧版错误码映射，忽略非配额错误和服务端自由文本", () => {
  for (const code of ["attachment-storage-full", "upload-insufficient-storage", "ai-allowance-insufficient",
    "ai-allowance-unavailable", "meeting-transcript-quota", "meeting-roster-quota", "meeting-vote-quota",
    "meeting-archive-quota", "claims-token-quota", "member-seat-limit-reached", "quota-sheets-exceeded",
    "quota-records-exceeded", "quota-fields-exceeded", "quota_exceeded"]) {
    const notice = apiNotice({ error: { code, message: "private", details: { current: "private", limit: 12 } } });
    expect(notice).not.toBeNull();
    expect(quotaText(notice!, "en")).not.toContain("private");
    expect(quotaText(notice!, "zh")).toContain("请");
  }
  expect(apiNotice({ code: "permission-denied", message: "quota_exceeded" })).toBeNull();
  expect(apiNotice(new Error("network unavailable"))).toBeNull();
});

test("SDK 写入、查询与事务提交失败原样抛出，通知不串库", async () => {
  const { seen, stop } = observe();
  const cause = engine();
  const fail = async () => { throw cause; };
  const db = createBrowserConn({
    query: () => ({ collect: fail }),
    create: () => ({ content: fail }), update: () => ({ merge: fail }), delete: fail,
    beginTransaction: async () => ({ commit: fail, cancel: async () => {} }),
  } as never);
  try {
    for (const write of [() => db.query("test"), () => db.createRecord("items", {}),
      () => db.updateRecord("items:one", {}), () => db.deleteRecord("items:one"),
      () => db.transaction(async () => {})]) {
      await expect(write()).rejects.toBe(cause);
    }
    notifyDatabase(cause, "old");
    notifyDatabase(new Error("network"));
    expect(seen).toHaveLength(5);
    expect(seen.every(n => n.usage[0]?.current === 24)).toBe(true);
    notifyCapacityGaps([{ resource: "table", used: 0, limit: 1, needed: 2 }]);
    expect(quotaText(seen[5]!, "zh")).toContain("当前 0，上限 1，本次需要 2");
  } finally { stop(); }
});

test("瞬时冲突成功重试不提示", async () => {
  const { seen, stop } = observe();
  let attempts = 0;
  try {
    await retryConflictedTransaction(async () => {
      if (attempts++ === 0) {
        const conflict = quotaConflict();
        notifyDatabase(conflict);
        throw conflict;
      }
    });
    expect(seen).toHaveLength(0);
  } finally { stop(); }
});

test("HTTP 保留原响应，研究保存 SSE 配额失败既通知也照常转交", async () => {
  const { seen, stop } = observe();
  try {
    const body = { error: { code: "ai-allowance-insufficient", details: { required: 20 } } };
    const res = await checkQuotaResponse(Response.json(body, { status: 402 }));
    expect(await res.json()).toEqual(body);
    expect(quotaText(seen[0]!, "zh")).toContain("本次需要 20");
    const client = createResearchSaveClient({
      getToken: () => null,
      fetchImpl: async () => new Response('data: {"kind":"error","stage":"persisting","message":"quota-records-exceeded"}\n\n'),
    });
    const events: string[] = [];
    await client.save({}, event => events.push(event.kind));
    expect(events).toEqual(["error"]);
    expect(seen[1]?.usage[0]?.resource).toBe("record");
  } finally { stop(); }
});

test("配额摘要和详情随界面语言切换，多项超限逐项给出建议", () => {
  const { seen, stop } = observe();
  try {
    notifyDatabase(new Error("save failed"));
    expect(seen).toHaveLength(0);
    notifyDatabase(engine());
    expect(seen).toHaveLength(1);
    const zh = quotaPresentation(seen[0]!, "zh");
    const en = quotaPresentation(seen[0]!, "en");
    expect(zh.summary).toContain("当前 24，上限 24（含 2 个系统字段）");
    expect(zh.details.join(" ")).toContain("删除数据行不会腾出字段额度");
    expect(en.summary).toContain("24 used, limit 24 (includes 2 system fields)");
    expect(en.details.join(" ")).toContain("49 used, limit 50");
    expect(JSON.stringify(en)).not.toMatch(/\p{Script=Han}|ent_|private/u);
    expect(quotaPresentation(seen[0]!, "zh")).toEqual(zh);
  } finally { stop(); }
});

test("转写 4409 是准入拒绝，并非必然已耗尽；AI 拒绝不承诺试用自动刷新", () => {
  const notice = apiNotice("meeting-transcript-quota")!;
  expect(quotaText(notice, "zh")).toContain("会议可继续");
  expect(quotaText(notice, "zh")).not.toMatch(/已用完|已达到上限/);
  expect(quotaText(notice, "en")).toContain("meeting can continue");
  expect(quotaText(apiNotice("ai-allowance-insufficient")!, "zh")).toContain("已保存的数据仍可查看");
});

test("零增长保留模式的拒绝不建议删除", () => {
  for (const limit of [0n, 0, "0"]) {
    const notice = { reason: "capacity" as const, usage: [{ resource: "record" as const, limit }] };
    expect(quotaText(notice, "zh")).toContain("保留已有数据");
    expect(quotaText(notice, "en")).not.toContain("remove");
  }
});
