import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecordId, Surreal } from "surrealdb";
import { ensureSystemSchema } from "../db/system-schema";
import { probeServerFeaturesFromUrl } from "../db/server-features";
import { createMemberManager } from "./member-manager";

/**
 * 撤权能力矩阵集成测试：同一套操作对 e9593fb（无撤权）与新版 fork（有撤权）
 * 各跑一遍（SURREAL_BINARY 指向哪个二进制就是哪版），两边都必须成功：
 * 降级、移除、停用语义落库正确；forcedDisconnect 与节点能力声明一致——
 * 旧版 false（走旧流程、不失败），新版 true（同事务撤权）。
 *
 * 运行：RUN_LOCAL_SURREALDB_MEMBER_REVOCATION_TESTS=1 SURREAL_BINARY=<path> \
 *   bun test src/workspaces/member-revocation.integration.test.ts --preload ./test/setup-env.ts
 */
const run = process.env.RUN_LOCAL_SURREALDB_MEMBER_REVOCATION_TESTS === "1";
const localTest = test.skipIf(!run);
const sessions = new Map<string, Surreal>();
let server: ReturnType<typeof Bun.spawn> | undefined;
let endpoint = "";
let directory = "";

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
  directory = await mkdtemp(join(tmpdir(), "surreal-ck-revocation-"));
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
  `);
  const workspace = await getDbSession("ws_abc");
  await workspace.query(`
    DEFINE TABLE user SCHEMALESS;
    DEFINE INDEX user_email_unique ON TABLE user FIELDS email UNIQUE;
    CREATE user:admin CONTENT {
      email: "admin@example.test", subject: "admin-sub", kind: "human",
      is_admin: true, disabled_at: NONE
    };
    CREATE user:member CONTENT {
      email: "member@example.test", subject: "member-sub", kind: "human",
      is_admin: true, disabled_at: NONE
    };
  `);
  await system.query(`INSERT INTO user_workspace_index {
    subject: "member-sub", email: "member@example.test", workspace: workspace:abc,
    db_name: "ws_abc", role: "admin", disabled_at: NONE
  };`);
});

afterAll(async () => {
  await Promise.all([...sessions.values()].map((db) => db.close()));
  sessions.clear();
  server?.kill();
  if (server) await server.exited;
  if (directory) await rm(directory, { recursive: true, force: true });
});

localTest("降级：节点能力决定是否同事务撤权，两版都必须成功", async () => {
  const features = await probeServerFeaturesFromUrl(endpoint);
  const manager = createMemberManager({ getDbSession, namespace: "main", getFeatures: async () => features });
  const result = await manager.updateMemberRole({
    callerSubject: "admin-sub",
    slug: "abc",
    userId: "member",
    isAdmin: false,
  });
  expect(result.kind).toBe("updated");
  if (result.kind !== "updated") return;
  expect(result.forcedDisconnect).toBe(features.authRevocation);
  const rows = await (await getDbSession("ws_abc")).query(
    "SELECT is_admin FROM user:member;",
  ) as Array<Array<{ is_admin: boolean }>>;
  expect(rows[0]?.[0]?.is_admin).toBe(false);
  const indexRows = await (await getDbSession("_system")).query(
    "SELECT role FROM user_workspace_index WHERE email = \"member@example.test\";",
  ) as Array<Array<{ role: string }>>;
  expect(indexRows[0]?.[0]?.role).toBe("participant");
});

localTest("移除（停用）：节点能力决定是否同事务撤权，两版都必须成功", async () => {
  const features = await probeServerFeaturesFromUrl(endpoint);
  const manager = createMemberManager({ getDbSession, namespace: "main", getFeatures: async () => features });
  const result = await manager.removeMember({
    callerSubject: "admin-sub",
    slug: "abc",
    userId: "member",
  });
  expect(result.kind).toBe("removed");
  if (result.kind !== "removed") return;
  expect(result.forcedDisconnect).toBe(features.authRevocation);
  const rows = await (await getDbSession("ws_abc")).query(
    "SELECT disabled_at FROM user:member;",
  ) as Array<Array<{ disabled_at?: unknown }>>;
  expect(rows[0]?.[0]?.disabled_at).toBeDefined();
});

localTest("员工暂停同款机制：撤权函数在新版存在、旧版缺失（能力门控的根本原因）", async () => {
  const features = await probeServerFeaturesFromUrl(endpoint);
  const db = await getDbSession("ws_abc");
  const probe = await db.query(
    `BEGIN TRANSACTION;
     auth::revoke_record(user:member);
     COMMIT TRANSACTION;`,
  ).then(
    () => "ok" as const,
    () => "error" as const,
  );
  // 新版：root 撤权提交成功（员工 pause/retire 用的是同一函数同一门控）；
  // 旧版：函数不存在，证明不门控时同事务调用会让管理操作整体失败。
  expect(probe).toBe(features.authRevocation ? "ok" : "error");
});
