import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { homedir } from "node:os";
import { DateTime, Surreal, type SurrealTransaction } from "surrealdb";
import { pickForkPort } from "../../test/memory-surreal-fork";
import { ensureSystemSchema } from "../db/system-schema";
import { dateTimeTimestamp } from "../db/surreal-values";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { createOpsTestSubjectsRoutes } from "../routes/ops-test-subjects";

const namespace = `subject_registration_${crypto.randomUUID().replaceAll("-", "")}`;
const now = new Date("2026-12-26T16:00:00.000Z");
const origin = "qa-registration-fixture";
const expires = (days: number) => new Date(now.getTime() + days * 86400000).toISOString();
const clients: Surreal[] = [];
let engine: ReturnType<typeof Bun.spawn> | undefined;
let owner: Surreal, inspector: Surreal, dbA: Surreal, dbB: Surreal;
let endpoint: string, authentication: { username: string; password: string };

async function connect() {
  const db = new Surreal();
  clients.push(db);
  await db.connect(endpoint, { namespace, database: "_system", authentication, reconnect: false });
  return db;
}
beforeAll(async () => {
  const local = process.env.TEST_SUBJECT_REGISTRATION_FIXTURE_URL;
  if (local) {
    if (!/^ws:\/\/127\.0\.0\.1:\d+\/rpc$/u.test(local)) throw new Error("local fixture required");
    authentication = { username: "root", password: "root" }; // disposable CI TiKV fixture
    endpoint = local;
  } else {
    const port = pickForkPort();
    authentication = { username: "fixture", password: crypto.randomUUID() };
    endpoint = `ws://127.0.0.1:${port}/rpc`;
    engine = Bun.spawn([process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`, "start", "--no-banner",
      "--log", "none", "--bind", `127.0.0.1:${port}`, "--user", authentication.username, "--pass", authentication.password, "memory"],
      { stdout: "ignore", stderr: "ignore" });
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break; } } catch { /* wait */ }
      await Bun.sleep(100);
    }
    if (!ready) throw new Error("isolated fixture start failed");
  }
  owner = await connect();
  await ensureSystemSchema(owner, { namespace });
  inspector = await connect(); dbA = await connect(); dbB = await connect();
}, 120_000);
afterAll(async () => {
  await Promise.allSettled(clients.map(db => db.close()));
  engine?.kill("SIGTERM");
  if (engine) await engine.exited;
}, 15_000);

type TransactionHook = (transaction: SurrealTransaction) => {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
  commit(): Promise<void>; cancel(): Promise<void>;
};
function app(db: Surreal, hook?: TransactionHook) {
  return new Hono<AppBindings>().route("/", createOpsTestSubjectsRoutes({
    requireOperator: () => async (c, next) => {
      c.set("platformOperator", { subject: "fixture-admin", capabilities: ["test.manage"] });
      await next();
    },
    getSystemDb: async () => ({
      query: (sql, params) => db.query(sql, params).collect(),
      async beginTransaction() {
        const tx = await db.beginTransaction();
        return hook ? hook(tx) : {
          query: (sql, params) => tx.query(sql, params).collect(),
          commit: () => tx.commit(), cancel: () => tx.cancel(),
        };
      },
    }),
    now: () => now,
  })).onError(handleError);
}
const body = (days: number, contentCapabilities?: Array<"content.read" | "content.submit">) => ({
  email: "example@example.invalid", origin, expiresAt: expires(days),
  ...(contentCapabilities ? { contentCapabilities } : {}),
});
type Reply = { status: number; body: { subject?: string; expiresAt?: string; email?: string; origin?: string; error?: string } };
async function put(app: Hono<AppBindings>, subject: string, request: unknown): Promise<Reply> {
  const response = await app.request(`/api/ops/test-subjects/${subject}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  });
  return { status: response.status, body: await response.json() };
}
type Fixture = { subject: string; slug: string };
async function fixture(key: string, options: { otherOwner?: boolean; workspaceOrigin?: string; memberRole?: "admin" | "participant"; shared?: boolean } = {}) {
  const item: Fixture = { subject: `qa-fixture-${key}`, slug: `qa-fixture-${key}` };
  const dbName = `ws_qa_${key.replaceAll("-", "_")}`;
  await owner.query(`
    CREATE workspace CONTENT { slug: $slug, name: "Synthetic fixture only", db_name: $dbName,
      owner_subject: $owner, status: "active", test_origin: $workspaceOrigin, test_expires_at: $initial };
    INSERT INTO user_workspace_index { subject: $subject, email: "example@example.invalid",
      workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1), db_name: $dbName, role: $role };
  `, { ...item, dbName, owner: options.otherOwner ? `qa-fixture-owner-${key}` : item.subject,
    workspaceOrigin: options.workspaceOrigin ?? origin, initial: new DateTime(new Date(expires(1))), role: options.memberRole ?? "admin" }).collect();
  if (options.shared) {
    await owner.query(`
      INSERT INTO user_workspace_index { subject: $other, email: "other@example.invalid",
        workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1), db_name: $dbName, role: "participant" };
    `, { slug: item.slug, dbName, other: `qa-fixture-other-${key}` }).collect();
  }
  return item;
}
const iso = (v: unknown) => v == null ? null : new Date(dateTimeTimestamp(v)).toISOString();
async function state(f: Fixture) {
  const [subjects, operators, capabilities, workspace] = await inspector.query<[Record<string, unknown>[], Record<string,unknown>[], Record<string,unknown>[], Record<string,unknown>[]]>(`
    SELECT expires_at, origin, email, purge_in_progress FROM test_subject WHERE subject = $subject;
    SELECT kind, status FROM platform_operator WHERE subject = $subject;
    SELECT capability, status FROM platform_operator_capability WHERE operator.subject = $subject ORDER BY capability;
    SELECT test_expires_at, test_origin FROM workspace WHERE slug = $slug;
  `, f).collect();
  return {
    subjects: subjects.map(r => ({ expiresAt: iso(r.expires_at), origin: r.origin, email: r.email ?? null, purge: r.purge_in_progress ?? false })),
    operators, capabilities,
    workspace: workspace.map(r => ({ expiresAt: iso(r.test_expires_at), origin: r.test_origin })),
  };
}
function latch() {
  let release!: () => void, entered!: () => void;
  const hold = new Promise<void>(r => release = r), ready = new Promise<void>(r => entered = r);
  return { release, entered, hold, ready };
}
async function paired(f: Fixture, days: number, capabilities: number) {
  const s = await state(f);
  expect(s.subjects).toEqual([{ expiresAt: expires(days), origin, email: "example@example.invalid", purge: false }]);
  expect(s.workspace).toEqual([{ expiresAt: expires(days), origin }]);
  expect(s.operators).toHaveLength(capabilities ? 1 : 0);
  expect(s.capabilities).toHaveLength(capabilities);
}

describe("测试主体登记事务与标记一致性（真实公司 fork）", () => {
  test("合法重复登记收敛为一个主体、agent及对应许可和标记", async () => {
    const f = await fixture("normal"), req = body(3, ["content.read", "content.submit"]);
    const a = app(dbA);
    expect(await put(a, f.subject, req)).toMatchObject({ status: 200, body: { expiresAt: expires(3), origin } });
    expect(await put(a, f.subject, req)).toMatchObject({ status: 200, body: { expiresAt: expires(3), origin } });
    await paired(f, 3, 2);
  }, 20_000);

  test("后续许可拒绝使登记整体回滚，恢复后同请求完整提交", async () => {
    const f = await fixture("reject-capability"), req = body(4, ["content.read","content.submit"]);
    const a = app(dbA), before = await state(f);
    await owner.query(`DEFINE EVENT registration_fixture_cap_reject ON TABLE platform_operator_capability
      WHEN $event = "CREATE" AND $after.capability = "content.submit" THEN { THROW "synthetic capability write rejection"; };`).collect();
    try {
      expect((await put(a, f.subject, req)).status).toBeGreaterThanOrEqual(400);
      expect(await state(f)).toEqual(before);
    } finally { await owner.query("REMOVE EVENT registration_fixture_cap_reject ON TABLE platform_operator_capability;").collect(); }
    expect((await put(a, f.subject, req)).status).toBe(200);
    await paired(f, 4, 2);
  }, 20_000);

  test("工作区标记拒绝不提交任何登记及许可，恢复后同请求成功", async () => {
    const f = await fixture("reject-marker"), req = body(5, ["content.read","content.submit"]);
    const a = app(dbA), before = await state(f);
    await owner.query(`DEFINE EVENT registration_fixture_marker_reject ON TABLE workspace
      WHEN $event = "UPDATE" AND $after.slug = "qa-fixture-reject-marker" AND $after.test_expires_at != $before.test_expires_at
      THEN { THROW "synthetic marker write rejection"; };`).collect();
    try {
      expect((await put(a, f.subject, req)).status).toBeGreaterThanOrEqual(400);
      expect(await state(f)).toEqual(before);
    } finally { await owner.query("REMOVE EVENT registration_fixture_marker_reject ON TABLE workspace;").collect(); }
    expect((await put(a, f.subject, req)).status).toBe(200);
    await paired(f, 5, 2);
  }, 20_000);

  test("两次合法登记交错提交不会混合有效期与回执", async () => {
    const f = await fixture("compete"), wait = latch(), before = await state(f);
    const a = app(dbA, tx => ({
      async query(sql, params) {
        if (sql.startsWith("UPDATE $wid SET test_expires_at")) { wait.entered(); await wait.hold; }
        return tx.query(sql, params).collect();
      }, commit: () => tx.commit(), cancel: () => tx.cancel(),
    }));
    const left = put(a, f.subject, body(6));
    try {
      await Promise.race([wait.ready, left.then(() => { throw new Error("marker write boundary not reached"); })]);
      expect(await state(f)).toEqual(before);
      const right = await put(app(dbB), f.subject, body(7));
      expect(right).toMatchObject({ status: 200, body: { expiresAt: expires(7) } });
      await paired(f, 7, 0);
      wait.release();
      expect((await left).status).toBe(409);
      await paired(f, 7, 0);
    } finally { wait.release(); await left.catch(() => {}); }
  }, 30_000);

  test("成员准入在登记事务中交错提交时拒绝过时的独占判断", async () => {
    const f = await fixture("membership-race"), before = await state(f), wait = latch();
    const a = app(dbA, tx => ({
      async query(sql, params) {
        if (sql.startsWith("UPDATE $wid SET test_expires_at")) { wait.entered(); await wait.hold; }
        return tx.query(sql, params).collect();
      }, commit: () => tx.commit(), cancel: () => tx.cancel(),
    }));
    const pending = put(a, f.subject, body(6));
    try {
      await Promise.race([wait.ready, pending.then(() => { throw new Error("registration did not reach marker boundary"); })]);
      expect(await state(f)).toEqual(before);
      // 模拟正式成员准入的同事务 workspace revision 更新和成员索引写入，限定本地合成标记库。
      await owner.query(`
        BEGIN TRANSACTION;
        LET $wid = SELECT VALUE id FROM ONLY workspace WHERE slug = $slug;
        UPDATE $wid SET member_admission_revision = (member_admission_revision ?? 0) + 1;
        INSERT INTO user_workspace_index { subject: "qa-fixture-new-member", email: "new@example.invalid",
          workspace: $wid, db_name: "ws_qa_membership_race", role: "participant" };
        COMMIT TRANSACTION;
      `, { slug: f.slug }).collect();
      wait.release();
      expect((await pending).status).toBe(409);
      expect(await state(f)).toEqual(before);
      expect(await put(app(dbB), f.subject, { ...body(6), confirm: `确认到期清理 ${f.subject}` })).toMatchObject({
        status: 409, body: { error: "test-subject-conflict-shared-workspace-admin" },
      });
    } finally { wait.release(); await pending.catch(() => {}); }
  }, 30_000);

  test("来源冲突、非所有者、共享管理员及清理中的主体均拒绝且不写", async () => {
    const a = app(dbA);
    for (const [f, expected] of [
      [await fixture("other-origin", { workspaceOrigin: "qa-other-fixture" }), "test-subject-workspace-origin-conflict"],
      [await fixture("other-owner", { otherOwner: true }), "test-subject-workspace-origin-conflict"],
      [await fixture("shared-admin", { shared: true }), "test-subject-conflict-shared-workspace-admin"],
    ] as const) {
      const before = await state(f);
      expect(await put(a, f.subject, { ...body(4), confirm: `确认到期清理 ${f.subject}` })).toMatchObject({
        status: 409, body: { error: expected },
      });
      expect(await state(f)).toEqual(before);
    }
    const f = await fixture("purging");
    await owner.query(`INSERT INTO test_subject { subject: $subject, email: "example@example.invalid", origin: $origin,
      expires_at: $expiresAt, purge_in_progress: true };`, { subject: f.subject, origin, expiresAt: new DateTime(new Date(expires(1))) }).collect();
    const before = await state(f);
    expect(await put(a, f.subject, body(4))).toMatchObject({ status: 409, body: { error: "test-subject-purge-in-progress" } });
    expect(await state(f)).toEqual(before);
    const claim = await fixture("claimed");
    await owner.query(`INSERT INTO test_subject { subject: $subject, email: "example@example.invalid", origin: $origin,
      expires_at: $expiresAt, purge_in_progress: false, expiry_claim: "fixture-expiry-claim" };`, {
        subject: claim.subject, origin, expiresAt: new DateTime(new Date(expires(1))),
      }).collect();
    const claimedBefore = await state(claim);
    expect(await put(a, claim.subject, body(4))).toMatchObject({ status: 409, body: { error: "test-subject-purge-in-progress" } });
    expect(await state(claim)).toEqual(claimedBefore);
  }, 20_000);

  test("已有主体来源不允许覆盖，省略来源保持原登记归属", async () => {
    const f = await fixture("existing-origin"), a = app(dbA);
    expect((await put(a, f.subject, body(3))).status).toBe(200);
    const before = await state(f);
    expect(await put(a, f.subject, { ...body(4), origin: "qa-other-fixture" })).toMatchObject({
      status: 409, body: { error: "test-subject-origin-conflict" },
    });
    expect(await state(f)).toEqual(before);
    const { origin: _omitted, ...req } = body(4);
    expect(await put(a, f.subject, req)).toMatchObject({ status: 200, body: { expiresAt: expires(4), origin } });
    await paired(f, 4, 0);
  }, 20_000);

  test("共享工作区参与者经原确认登记只更新主体，不改共享工作区原标记", async () => {
    const f = await fixture("shared-participant", { shared: true, otherOwner: true, memberRole: "participant", workspaceOrigin: "qa-other-fixture" });
    const before = await state(f), a = app(dbA);
    expect(await put(a, f.subject, body(4))).toMatchObject({ status: 409, body: { error: "test-subject-confirmation-required" } });
    expect(await state(f)).toEqual(before);
    expect(await put(a, f.subject, { ...body(4), confirm: `确认到期清理 ${f.subject}` })).toMatchObject({ status: 200, body: { expiresAt: expires(4) } });
    const after = await state(f);
    expect(after.subjects[0]?.expiresAt).toBe(expires(4));
    expect(after.workspace).toEqual(before.workspace);
    expect(after.operators).toEqual([]);
    expect(after.capabilities).toEqual([]);
  }, 20_000);

  test("提交响应不明时不自动再写，同请求明确重入后可核对完整结果", async () => {
    const f = await fixture("receipt-unknown"), req = body(3, ["content.read"]);
    let commits = 0;
    const a = app(dbA, tx => ({
      query: (sql, params) => tx.query(sql, params).collect(),
      async commit() { commits++; await tx.commit(); throw new Error("synthetic response lost after commit"); },
      cancel: () => tx.cancel(),
    }));
    expect((await put(a, f.subject, req)).status).toBe(500);
    expect(commits).toBe(1);
    await paired(f, 3, 1);
    expect(await put(app(dbB), f.subject, req)).toMatchObject({ status: 200, body: { expiresAt: expires(3), origin } });
    await paired(f, 3, 1);
  }, 20_000);
});
