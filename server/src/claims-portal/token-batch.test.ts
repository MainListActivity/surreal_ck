import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { createClaimsPortalRoutes } from "../routes/claims-portal";
import { ClaimsPortalService, type ClaimsQueryable } from "./service";

const PEPPER = "test-claims-portal-pepper-32bytes-min!!";
const ROSTER = [
  { id: "creditor_roster:a", name: "企业甲", identity_code: "91110000" },
  { id: "creditor_roster:b", name: "张三", identity_code: "110101" },
];

type Behaviour = {
  info?: () => unknown;
  transaction?: (vars: Record<string, unknown>) => unknown;
};

function quotaInfo(remaining: number | null, trusted = true) {
  const usage = (value: number | null) => ({
    effective_rule_ids: value == null ? [] : ["t1"],
    exceeded: false,
    limit: value == null ? { kind: "unlimited" } : { kind: "finite", value: 10 },
    limit_origin: value == null ? "unmatched" : "exact",
    matched_rule_ids: value == null ? [] : ["t1"],
    remaining: value,
    used: 0,
  });
  return [{
    database: "ws_case_a",
    format_version: 1,
    latest_change: null,
    ledger: { active_epoch: 1, state: trusted ? "ready" : "rebuilding", usage_trusted: trusted },
    observed_at: "2026-11-29T00:00:00Z",
    policy: null,
    usage: {
      table_buckets: [],
      tables: [{ table: "claim_access_token", field: usage(null), record: usage(remaining) }],
      unmatched: { table: [], field: [], record: [] },
    },
  }];
}

function setup(behaviour: Behaviour = {}) {
  const transactions: Array<Record<string, unknown>> = [];
  const db: ClaimsQueryable = {
    async query(sql, vars = {}) {
      if (sql.includes("FROM creditor_roster WHERE id INSIDE")) {
        const wanted = (vars.rosterIds as unknown[]).map(String);
        return [ROSTER.filter((row) => wanted.includes(row.id))];
      }
      if (sql.includes("INFO FOR QUOTA")) return behaviour.info ? behaviour.info() : quotaInfo(null);
      if (sql.includes("BEGIN TRANSACTION")) {
        if (behaviour.transaction) return behaviour.transaction(vars);
        transactions.push(vars);
        return [];
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const service = new ClaimsPortalService({
    getSession: async () => db,
    resolveWorkspace: async (slug) => (slug === "case-a" ? { dbName: "ws_case_a" } : null),
    getPepper: () => PEPPER,
  });
  const user: MiddlewareHandler<AppBindings> = async (c, next) => {
    c.set("user", { subject: "user-123", email: "ada@example.test", raw: { db: "ws_case_a", ac: "admin" }, rawToken: "t" });
    await next();
  };
  const app = new Hono<AppBindings>();
  app.onError(handleError);
  app.route("/", createClaimsPortalRoutes({
    service, requireUser: () => user,
    workspaceScope: { async hasCurrentAdminScope({ subject }) { return subject === "user-123"; } },
  }));
  const batch = (headers: Record<string, string> = {}) =>
    app.request("/api/workspaces/case-a/claims-portal/tokens:batch", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ rosterIds: ROSTER.map((row) => row.id) }),
    });
  return { service, app, batch, transactions };
}

async function errorOf(response: Response) {
  return (await response.json() as { error: { code: string; message: string } }).error;
}

describe("批量签发债权人填报链接（JJI-013）", () => {
  test("企业与个人两条名册在同一事务内签发，并下载含两条链接的 CSV", async () => {
    const { batch, transactions } = setup();
    const res = await batch({ origin: "https://l.maplayer.top" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const lines = (await res.text()).replace(/^\uFEFF/, "").trim().split("\r\n");
    expect(lines[0]).toBe("名称,识别码,链接");
    expect(lines.slice(1).map((line) => line.split(",").slice(0, 2).join(","))).toEqual(["企业甲,91110000", "张三,110101"]);
    expect(lines.slice(1).every((line) => line.includes(",https://l.maplayer.top/claims/case-a/"))).toBe(true);
    expect(transactions).toHaveLength(1);
    expect((transactions[0]!.entries as unknown[]).length).toBe(2);
  });

  test("Origin 缺失、为 null 或非 http(s) 时回退到请求来源，不抛 500", async () => {
    for (const origin of [undefined, "null", "chrome-extension://abc", "not a url"]) {
      const { batch } = setup();
      const res = await batch(origin === undefined ? {} : { origin });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(",http://localhost/claims/case-a/");
    }
  });

  test("配额 INFO 读取失败或契约不兼容时跳过预检，由事务内引擎裁决", async () => {
    for (const info of [
      () => { throw new Error("IAM error: Not enough permissions"); },
      () => [{ database: "ws_case_a", unexpected: true }],
      () => [],
    ]) {
      const { batch, transactions } = setup({ info });
      const res = await batch();
      expect(res.status).toBe(200);
      expect(transactions).toHaveLength(1);
    }
  });

  test("可信配额剩余不足时 409 且不执行签发事务", async () => {
    const { batch, transactions } = setup({ info: () => quotaInfo(1) });
    const res = await batch();
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: "claims-token-quota", message: "案件记录配额不足，未更改任何链接" });
    expect(transactions).toHaveLength(0);
  });

  test("ledger 不可信时不按陈旧剩余量拒绝", async () => {
    const { batch, transactions } = setup({ info: () => quotaInfo(0, false) });
    expect((await batch()).status).toBe(200);
    expect(transactions).toHaveLength(1);
  });

  test("事务内名册缺失映射为 404，未知事务错误提示核对签发结果而非 Internal server error", async () => {
    const missing = setup({ transaction: () => { throw new Error("An error occurred: claims-roster-not-found"); } });
    const notFound = await missing.batch();
    expect(notFound.status).toBe(404);
    expect((await errorOf(notFound)).code).toBe("claims-roster-not-found");

    const broken = setup({ transaction: () => { throw new Error("The query was not executed due to a failed transaction"); } });
    const failed = await broken.batch();
    expect(failed.status).toBe(500);
    const error = await errorOf(failed);
    expect(error.code).toBe("claims-token-issue-failed");
    expect(error.message).toContain("请刷新链接列表核对");
    expect(error.message).not.toContain("未创建");
    expect(error.message).not.toBe("Internal server error");
  });

  test("单条签发仍成功（不做配额预检）", async () => {
    const { service, transactions } = setup({ info: () => { throw new Error("should not be called"); } });
    const minted = await service.mintToken({ workspaceDb: "ws_case_a", slug: "case-a", rosterId: "creditor_roster:a", createdBy: "u" });
    expect(minted.status).toBe("active");
    expect(minted.portalPath).toStartWith("/claims/case-a/");
    expect(transactions).toHaveLength(1);
  });
});
