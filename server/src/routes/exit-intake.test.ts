import { expect, test } from "bun:test";
import { DateTime, RecordId, Surreal } from "surrealdb";
import { ensureSystemSchema } from "../db/system-schema";
import { handleError } from "../middleware/error";
import { listPrivacyRequests, recordPrivacyResponse } from "../ops/legal-billing";
import { createExitIntakeRoutes, exitPolicy, exitReceipt, processExit } from "./exit-intake";

test("默认待定，错误配置不产生保管权限", () => {
  expect(exitPolicy({})).toEqual({ coolingDays: null, retentionDays: null, custodianRoles: null });
  expect(exitPolicy({ WORKSPACE_EXIT_COOLING_DAYS: "0", WORKSPACE_EXIT_ATTACHMENT_CUSTODIAN_ROLES: "admin,*" })).toEqual(exitPolicy({}));
  expect(exitPolicy({ WORKSPACE_EXIT_COOLING_DAYS: "7", WORKSPACE_EXIT_ATTACHMENT_RETENTION_DAYS: "90",
    WORKSPACE_EXIT_ATTACHMENT_CUSTODIAN_ROLES: "legal,records" })).toEqual({ coolingDays: 7, retentionDays: 90, custodianRoles: ["legal", "records"] });
});

test("答复与删除完成分离，不返回受限信息", () => {
  const date = new DateTime("2026-01-01T00:00:00Z");
  const row = { id: new RecordId("privacy_request", "fixture"), received_at: date, due_at: date,
    exit_cooling_days: 1, responded_at: date, decision: "referred" as const, response_summary_ref: "private", exit_subject: "private" };
  expect(exitReceipt(row)).toMatchObject({ status: "responded", coolingUntil: "2026-01-02T00:00:00.000Z",
    attachments: "retained", deletionConfirmed: false });
  expect(JSON.stringify(exitReceipt(row))).not.toContain("private");
});

test("不接受客户端自选主体、对象保管权限或删除动作", async () => {
  const app = createExitIntakeRoutes(async () => { throw new Error("db"); }, async (c, next) => {
    c.set("user", { subject: "a", rawToken: "fixture", raw: {} });
    await next();
  }).onError(handleError);
  for (const operation of [{ action: "delete" }, { action: "request", confirmed: false, previous: null },
    { action: "status", subject: "b" }, { action: "request", confirmed: true, previous: null, roles: ["admin"] }]) {
    const res = await app.request("/api/exit-intake", { method: "POST", body: JSON.stringify({ target: { kind: "account" }, operation }) });
    expect(res.status).toBe(400);
  }
});

test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1")("真实库：受理、去重、隔离、撤回、答复、无拆库", async () => {
  const db = new Surreal();
  const ns = "exit_" + crypto.randomUUID().replaceAll("-", "");
  const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("local only");
  await db.connect(url, { authentication: { username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root", password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root" } });
  try {
    await db.query(`DEFINE NAMESPACE ${ns};`).collect();
    await db.use({ namespace: ns });
    await ensureSystemSchema(db, { namespace: ns });
    const submit = { action: "request", confirmed: true, previous: null } as const;
    const call = (op: Parameters<typeof processExit>[3]) => processExit(db, "fixture", undefined, op);
    expect((await call({ action: "status" })).receipt).toBeNull();
    const receipt = (await call(submit)).receipt!;
    expect(receipt.status).toBe("accepted");
    expect((await call(submit)).receipt).toEqual(receipt);
    expect((await processExit(db, "different", undefined, { action: "status" })).receipt).toBeNull();
    expect((await listPrivacyRequests(db, 0, false)).items).toHaveLength(1);
    const withdraw = { action: "withdraw", caseKey: receipt.caseKey } as const;
    await expect(processExit(db, "different", undefined, withdraw)).rejects.toMatchObject({ status: 409 });
    expect((await call(withdraw)).receipt?.status).toBe("withdrawn");
    await expect(call(submit)).rejects.toMatchObject({ status: 409 });
    const again = (await call({ ...submit, previous: receipt.caseKey })).receipt!;
    expect(again.caseKey).not.toBe(receipt.caseKey);
    await expect(call(withdraw)).rejects.toMatchObject({ status: 409 });
    const row = (await listPrivacyRequests(db, 0, false)).items.find((item) => !item.exitIntake?.withdrawnAt)!;
    const answer = { id: new (await import("surrealdb")).StringRecordId(row.id), respondedAt: new DateTime(new Date()), responseSummaryRef: "fixture" };
    expect(await recordPrivacyResponse(db, { ...answer, decision: "fulfilled" }, "operator")).toBe("intake_only");
    await recordPrivacyResponse(db, { ...answer, decision: "referred" }, "operator");
    expect((await call({ action: "status" })).receipt?.status).toBe("responded");
    await db.query(`CREATE workspace:alpha SET db_name = "ws_alpha", owner_subject = "fixture", slug = "alpha", name = "alpha", status = "active";
      CREATE user_workspace_index SET workspace = workspace:alpha, role = "admin", subject = "fixture", db_name = "ws_alpha";`).collect();
    const ws = await db.forkSession();
    await ws.use({ namespace: ns, database: "ws_alpha" });
    await ws.query('CREATE user:fixture SET kind = "human", subject = "fixture", is_admin = true;').collect();
    const app = createExitIntakeRoutes(async (name) => name === "_system" ? db : ws, async (c, next) => {
      c.set("user", { subject: "fixture", rawToken: "fixture", raw: { db: "ws_alpha" } });
      await next();
    }).onError(handleError);
    const invoke = () => app.request("/api/exit-intake", { method: "POST", body: JSON.stringify({ target: { kind: "workspace", slug: "alpha" }, operation: submit }) });
    expect((await invoke()).status).toBe(200);
    await ws.query("UPDATE user:fixture SET is_admin = false;").collect();
    expect((await invoke()).status).toBe(403);
    expect((await db.query('SELECT VALUE status FROM workspace;').collect())[0]).toEqual(["active"]);
  } finally {
    await db.query(`REMOVE NAMESPACE IF EXISTS ${ns};`).collect();
    await db.close();
  }
}, 60_000);
