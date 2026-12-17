import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, RecordId, Surreal, Table } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { WORKSPACE_MEMBER_RECHECK } from "@surreal-ck/shared/workspace-member-recheck";
import { createMemberRecheckReader } from "./member-recheck";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { ensureSystemSchema } from "../db/system-schema";
import { createMemberManager } from "./member-manager";
import { createWorkspaceScopeModule } from "./workspace-scope";

const run = process.env.RUN_LOCAL_SURREALDB_MEMBER_REJOIN_TESTS === "1";
const localTest = test.skipIf(!run);
const sessions = new Map<string, Surreal>();
let directory = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let endpoint = "";

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") return reject(new Error("no test port"));
      listener.close(() => resolve(address.port));
    });
  });
}

async function getDbSession(database: string): Promise<Surreal> {
  const existing = sessions.get(database);
  if (existing) return existing;
  const db = new Surreal();
  await db.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
    namespace: "main",
    database,
  });
  sessions.set(database, db);
  return db;
}

beforeAll(async () => {
  if (!run) return;
  directory = await mkdtemp(join(tmpdir(), "surreal-ck-member-rejoin-"));
  endpoint = `ws://127.0.0.1:${await freePort()}`;
  server = Bun.spawn([
    process.env.SURREAL_BINARY ?? "surreal", "start", "--no-banner", "--log", "none",
    "--bind", endpoint.slice(5), "--user", "root", "--pass", "root",
    `rocksdb:${join(directory, "data")}`,
  ], { stdout: "ignore", stderr: "pipe" });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = Bun.spawn([process.env.SURREAL_BINARY ?? "surreal", "is-ready", "--endpoint", endpoint], {
      stdout: "ignore", stderr: "ignore",
    });
    if (await probe.exited === 0) break;
    if (attempt === 49) throw new Error("local SurrealDB did not become ready");
    await Bun.sleep(100);
  }
  const bootstrap = new Surreal();
  await bootstrap.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" } });
  await bootstrap.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS _system; DEFINE DATABASE IF NOT EXISTS ws_abc;");
  await bootstrap.close();

  const system = await getDbSession("_system");
  await ensureSystemSchema(system, { namespace: "main" });
  await system.query(`
    CREATE workspace:abc CONTENT {
      slug: "abc", db_name: "ws_abc", name: "ABC", status: "active", owner_subject: "admin-sub",
      desired_entitlement: resource_entitlement:one, applied_entitlement: resource_entitlement:one,
      desired_quota_projection: quota_policy_projection:one, applied_quota_projection: quota_policy_projection:one,
      quota_migration_state: "native_verified"
    };
    CREATE workspace_quota_runtime:abc CONTENT {
      workspace: workspace:abc, sync_state: "in_sync", service_mode: "standard",
      quota_compliance: "compliant", capacity_state: "normal", ledger_state: "ready", usage_trusted: true,
      last_native_audit_at: time::now()
    };
  `);
  const workspace = await getDbSession("ws_abc");
  await workspace.query(`
    DEFINE TABLE user SCHEMALESS;
    DEFINE INDEX user_email_unique ON TABLE user FIELDS email UNIQUE;
    CREATE user:admin CONTENT {
      email: "admin@example.test", subject: "admin-sub", kind: "human",
      is_admin: true, disabled_at: NONE
    };
  `);
}, 30000);

afterAll(async () => {
  await Promise.all([...sessions.values()].map((db) => db.close()));
  sessions.clear();
  server?.kill();
  if (server) await server.exited;
  if (directory) await rm(directory, { recursive: true, force: true });
});

localTest("remove → re-add → switch retains one index row and repairs legacy duplicate rows", async () => {
  const manager = createMemberManager({ getDbSession, namespace: "main" });
  const scope = createWorkspaceScopeModule({ getDbSession, namespace: "main" });
  const input = { callerSubject: "admin-sub", slug: "abc", email: "member@example.test", isAdmin: false };
  const identity = { subject: "member-sub", email: input.email, workspaceSlug: "abc", emailVerified: true };
  const system = await getDbSession("_system");

  expect(await manager.addMember(input)).toEqual({ kind: "added" });
  expect(await scope.switchWorkspace(identity)).toEqual({ kind: "switched", scope: { db: "ws_abc", ac: "participant" } });
  const userRows = await (await getDbSession("ws_abc")).query(
    "SELECT id FROM user WHERE email = $email;", { email: input.email },
  ) as Array<Array<{ id: unknown }>>;
  const userId = (userRows[0]?.[0]?.id as RecordId).id as string;
  expect(await manager.removeMember({ callerSubject: "admin-sub", slug: "abc", userId })).toEqual({ kind: "removed" });
  expect(await scope.listWorkspaces(identity)).toMatchObject({ workspaces: [] });
  expect(await manager.addMember(input)).toEqual({ kind: "added" });
  expect(await scope.switchWorkspace(identity)).toEqual({ kind: "switched", scope: { db: "ws_abc", ac: "participant" } });

  let rows = await system.query(
    "SELECT id, subject, disabled_at FROM user_workspace_index WHERE email = $email;", { email: input.email },
  ) as Array<Array<{ id: unknown; subject?: string; disabled_at?: unknown }>>;
  expect(rows[0]).toHaveLength(1);
  expect(rows[0]?.[0]?.subject).toBe("member-sub");
  expect(rows[0]?.[0]?.disabled_at).toBeUndefined();

  // 模拟旧版本遗留状态：已绑定的旧行 disabled，另有 active 的 NONE 行。
  await system.query("UPDATE user_workspace_index SET disabled_at = time::now() WHERE email = $email;", { email: input.email });
  await system.query(`INSERT INTO user_workspace_index {
    subject: NONE, email: $email, workspace: workspace:abc,
    db_name: "ws_abc", role: "participant", disabled_at: NONE
  };`, { email: input.email });
  expect(await scope.switchWorkspace(identity)).toEqual({ kind: "switched", scope: { db: "ws_abc", ac: "participant" } });
  rows = await system.query("SELECT id, subject, disabled_at FROM user_workspace_index WHERE email = $email;", { email: input.email }) as typeof rows;
  expect(rows[0]).toHaveLength(2);
  expect(rows[0]?.filter((row) => row.disabled_at === undefined)).toHaveLength(1);
  expect(rows[0]?.find((row) => row.disabled_at === undefined)?.subject).toBe("member-sub");
});

localTest("可复制邀请链接：真实 system schema 下写入 idp_user_id，移除 pending 成员先撤销 IdP 邀请", async () => {
  const activationUrl = "https://idp.example.test/t/ck/activate-account?token=integration-fixture";
  const cancellations: string[] = [];
  const idp = {
    findUserByEmail: async () => null,
    ensureUser: async () => ({
      created: true,
      activationUrl,
      user: { id: "idp-integration-user", email: "copyable@example.test", displayName: "Copyable", status: "provisioned" },
    }),
    reissueActivation: async () => { throw new Error("unexpected reissue"); },
    cancelProvisionedUser: async (userId: string) => {
      cancellations.push(userId);
      return "cancelled" as const;
    },
  };
  const manager = createMemberManager({ getDbSession, namespace: "main", idpAdminSource: async () => idp });
  const input = { callerSubject: "admin-sub", slug: "abc", email: "copyable@example.test", isAdmin: false };

  const added = await manager.addMember(input);
  expect(added).toEqual({ kind: "added", activationUrl, accountState: "new", idpUserId: "idp-integration-user" });
  const system = await getDbSession("_system");
  const rows = await system.query(
    "SELECT subject, idp_user_id FROM user_workspace_index WHERE email = $email AND disabled_at = NONE;",
    { email: input.email },
  ) as Array<Array<{ subject?: string; idp_user_id?: string }>>;
  expect(rows[0]).toHaveLength(1);
  expect(rows[0]?.[0]?.subject).toBeUndefined();
  expect(rows[0]?.[0]?.idp_user_id).toBe("idp-integration-user");

  const userRows = await (await getDbSession("ws_abc")).query(
    "SELECT id FROM user WHERE email = $email;", { email: input.email },
  ) as Array<Array<{ id: RecordId }>>;
  const userId = userRows[0]?.[0]?.id.id as string;
  expect(await manager.removeMember({ callerSubject: "admin-sub", slug: "abc", userId })).toEqual({ kind: "removed" });
  expect(cancellations).toEqual(["idp-integration-user"]);
});

localTest("实际跨库事务：索引或信号失败一起回滚；移除恢复、降级、重加与到期清理", async () => {
  const manager = createMemberManager({ getDbSession, namespace: "main" });
  const scope = createWorkspaceScopeModule({ getDbSession, namespace: "main" });
  const verify = createMemberRecheckReader(getDbSession);
  const input = { callerSubject: "admin-sub", slug: "abc", email: "atomic-peer@example.test", isAdmin: false };
  const identity = { subject: "atomic-peer-sub", email: input.email, workspaceSlug: "abc", emailVerified: true };
  const current = () => verify({ subject: identity.subject, namespace: "main", dbName: "ws_abc" });
  const workspace = await getDbSession("ws_abc");
  const system = await getDbSession("_system");
  const migration = (await loadTemplateScripts()).find(({ version }) => version === 105)!;
  const quota = new SurrealNativeQuotaClient(workspace);
  await quota.applyPolicy({ database: "ws_abc", rules: [{
    rule_id: "member_fixture_tables", resource: "table", selector: { kind: "regex", pattern: "^ent_" }, limit: { kind: "finite", value: 1 },
  }] });
  await workspace.query("DEFINE TABLE ent_member_fixture SCHEMALESS;").collect();
  await workspace.query(migration.sql).collect();
  await workspace.query(migration.sql).collect(); // idempotent install; no quota slot taken
  const usage = await quota.info("ws_abc");
  expect(usage.policy).not.toBeNull();
  expect(usage.usage?.table_buckets.find((rule) => rule.rule_id === "member_fixture_tables")?.used).toBe(1);

  await workspace.query(`
    DEFINE TABLE IF NOT EXISTS schema_version SCHEMALESS;
    UPSERT schema_version:current SET version = 104;
  `).collect();
  await manager.addMember(input);
  await scope.switchWorkspace(identity);
  const rows = await workspace.query<[{ id: RecordId }[]]>("SELECT id FROM user WHERE email = $email;", { email: input.email }).collect();
  const userId = String(rows[0]![0]!.id.id);
  const managed = { callerSubject: input.callerSubject, slug: input.slug, userId };
  const marker = new RecordId(WORKSPACE_MEMBER_RECHECK, identity.subject);
  const markerRows = () => workspace.query<[unknown[]]>("SELECT revision, expires_at FROM $marker;", { marker }).collect();
  expect(await current()).toBe("participant");

  // Old origins/workspaces still enforce membership before 105; no hint is written.
  expect(await manager.removeMember(managed)).toEqual({ kind: "removed" });
  expect(await current()).toBe("removed");
  expect(await markerRows()).toEqual([[]]);
  await manager.addMember(input);
  await scope.switchWorkspace(identity);
  await workspace.query("UPDATE schema_version:current SET version = 105;").collect();

  const live = await workspace.live(new Table(WORKSPACE_MEMBER_RECHECK)).fields("revision").where(eq("id", marker));
  const frames: string[] = [];
  const off = live.subscribe(({ value }) => frames.push(String(value.revision)));
  try {
    const reject = async (place: "index" | "hint") => {
      const table = place === "index" ? "user_workspace_index" : WORKSPACE_MEMBER_RECHECK;
      const connection = place === "index" ? system : workspace;
      await connection.query(`DEFINE EVENT fixture_reject_p2 ON TABLE ${table} WHEN $event INSIDE ['UPDATE', 'CREATE']
        THEN { THROW 'fixture-membership-denied'; };`).collect();
      try {
        await expect(manager.removeMember(managed)).rejects.toBeDefined();
        await Bun.sleep(220);
        expect(await current()).toBe("participant");
        expect(await markerRows()).toEqual([[]]);
        expect(frames).toEqual([]);
      } finally { await connection.query(`REMOVE EVENT fixture_reject_p2 ON TABLE ${table};`).collect(); }
    };
    await reject("index");
    await reject("hint");

    const removed = await manager.removeMember(managed);
    expect(removed).toMatchObject({ kind: "removed", recheckRevision: expect.any(String) });
    const revision = removed.kind === "removed" ? removed.recheckRevision : undefined;
    const firstDeadline = Date.now() + 3_000;
    while (frames.length !== 1 && Date.now() < firstDeadline) await Bun.sleep(20);
    expect(frames).toEqual([revision]);
    expect(await current()).toBe("removed");
    expect(await manager.removeMember(managed)).toEqual({ kind: "removed" });
    await manager.addMember(input); // real rejoin clears that old revision
    expect(await current()).toBe("participant");
    expect(await markerRows()).toEqual([[]]);

    await manager.updateMemberRole({ ...managed, isAdmin: true });
    expect(await current()).toBe("admin");
    expect(await markerRows()).toEqual([[]]);
    const expired = new RecordId(WORKSPACE_MEMBER_RECHECK, "fixture-expired");
    await workspace.query("UPSERT $expired SET revision = rand::uuid(), expires_at = time::now() - 1h;", { expired }).collect();
    const downgraded = await manager.updateMemberRole({ ...managed, isAdmin: false });
    expect(downgraded).toMatchObject({ kind: "updated", recheckRevision: expect.any(String) });
    expect(await current()).toBe("participant");
    expect(await workspace.query("SELECT id FROM $expired;", { expired }).collect()).toEqual([[]]);
  } finally {
    off();
    await live.kill();
  }
}, 30_000);
