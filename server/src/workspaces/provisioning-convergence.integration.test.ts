import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { StringRecordId, Surreal } from "surrealdb";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { createWorkspaceCreator, type CreateWorkspaceSessionFactory } from "./create-workspace";
import { runProvisioningConvergence } from "./provisioning-convergence";
import type { ConvergenceOpsAlertInput } from "../ops-alert/convergence-alert";

const binary = process.env.SURREAL_BINARY;
const localTest = test.skipIf(!binary);
const namespace = "main";
const migrationsUrl = new URL("../../../shared/sql/system/", import.meta.url);

let server: ReturnType<typeof Bun.spawn> | undefined;
let endpoint = "";
const sessions = new Map<string, Surreal>();

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") {
        listener.close();
        reject(new Error("failed to allocate SurrealDB port"));
        return;
      }
      listener.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

const getDbSession: CreateWorkspaceSessionFactory = async database => {
  const existing = sessions.get(database);
  if (existing) return existing;
  const db = new Surreal();
  await db.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
    namespace,
    database,
  });
  sessions.set(database, db);
  return db;
};

async function systemDb() {
  return await getDbSession("_system", namespace);
}

async function databaseNames(): Promise<string[]> {
  const system = await systemDb();
  const [catalog] = await system.query<[{ databases: { name: string }[] }]>("INFO FOR NS STRUCTURE;");
  return catalog.databases.map(row => row.name);
}

beforeAll(async () => {
  if (!binary) return;
  const port = await allocatePort();
  endpoint = `ws://127.0.0.1:${port}`;
  server = Bun.spawn([
    binary, "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`,
    "--user", "root", "--pass", "root", "memory",
  ], { stdout: "ignore", stderr: "ignore" });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok) break;
    await Bun.sleep(50);
  }

  const bootstrap = new Surreal();
  await bootstrap.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" } });
  await bootstrap.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS _system;`);
  await bootstrap.close();

  const system = await systemDb();
  const migrations = (await readdir(migrationsUrl)).filter(entry => /^\d{3}-.+\.surql$/u.test(entry)).sort();
  for (const migration of migrations) await system.query(await readFile(new URL(migration, migrationsUrl), "utf8"));
  await seedQuotaPlans({ getDbSession, namespace });
  await system.query(`
    DEFINE DATABASE IF NOT EXISTS platform_content;
    USE DB platform_content;
    DEFINE TABLE IF NOT EXISTS content_read_gate SCHEMALESS;
    DEFINE TABLE IF NOT EXISTS content_authorization_projection SCHEMALESS;
    USE DB _system;
  `);
});

afterAll(async () => {
  await Promise.all([...sessions.values()].map(async db => await db.close()));
  sessions.clear();
  server?.kill();
  if (server) await server.exited;
});

describe("provisioning convergence against local SurrealDB", () => {
  async function createActiveWorkspace(slug: string, id: string) {
    const creator = createWorkspaceCreator({
      getDbSession,
      namespace,
      generateId: () => id,
      loadTemplateScripts: async () => [],
      loadTemplatePackScripts: async () => [],
    });
    const input = {
      operationId: `test:${slug}`,
      subject: `owner-${slug}`,
      email: `${slug}@example.invalid`,
      name: slug,
      slug,
      resourceSource: { planKey: "pro", sourceKind: "manual" as const },
    };
    const result = await creator.createWorkspace(input);
    expect(result).toMatchObject({ kind: "created", dbName: `ws_${id}` });
    const system = await systemDb();
    const [workspaceRows] = await system.query<[Record<string, unknown>[]]>(
      "SELECT * FROM workspace WHERE slug = $slug;",
      { slug },
    );
    const workspace = workspaceRows[0];
    expect(workspace).toBeDefined();
    return { input, workspace: workspace!, dbName: `ws_${id}` };
  }

  async function makeLegacyPolicyApplied(slug: string) {
    const system = await systemDb();
    await system.query(
      `UPDATE workspace SET
        status = "provisioning",
        provisioning_stage = "policy_applied",
        provisioning_operation = NONE,
        provisioning_execution = NONE,
        provisioning_lease_until = NONE,
        provisioning_database_id = NONE,
        provisioning_database_marker = NONE
      WHERE slug = $slug;`,
      { slug },
    );
  }

  localTest("卡住 legacy policy_applied 开通被幂等补偿，库、成员索引、配额控制和内容投影一致清理", async () => {
    const slug = "converge-legacy";
    const { workspace, dbName } = await createActiveWorkspace(slug, "converge_legacy");
    await makeLegacyPolicyApplied(slug);
    const system = await systemDb();
    const content = await getDbSession("platform_content", namespace);
    await content.query(
      "CREATE content_read_gate CONTENT { workspace_id: $dbName, probe: true }; CREATE content_authorization_projection CONTENT { workspace_id: $dbName, probe: true };",
      { dbName },
    );

    const future = new Date(Date.now() + 60_000 + 30 * 60_000);
    const alerts: ConvergenceOpsAlertInput[] = [];
    const first = await runProvisioningConvergence({
      systemDb: system,
      now: future,
      alert: async input => { alerts.push(input); },
    });
    expect(first).toMatchObject({ candidates: 1, cleaned: 1, skipped: 0, failed: 0 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      converger: "workspace-provisioning",
      items: [{ slug, stage: "policy_applied", result: "cleaned" }],
    });
    expect(alerts[0]?.items[0]?.createdAt).toEqual(expect.any(String));
    expect(JSON.stringify(alerts[0])).not.toMatch(/example\.invalid|activation_url|token|secret|password/iu);

    const workspaceId = new StringRecordId(String(workspace.id));
    const [workspaces, indexes, entitlements, projections, runtimes, items, subscriptions, compensation] = await system.query<
      [unknown[], unknown[], unknown[], unknown[], unknown[], unknown[], unknown[], Record<string, unknown>[]]
    >(
      `SELECT VALUE id FROM workspace WHERE id = $workspace;
       SELECT VALUE id FROM user_workspace_index WHERE workspace = $workspace;
       SELECT VALUE id FROM resource_entitlement WHERE workspace = $workspace;
       SELECT VALUE id FROM quota_policy_projection WHERE workspace = $workspace;
       SELECT VALUE id FROM workspace_quota_runtime WHERE workspace = $workspace;
       SELECT VALUE id FROM quota_subscription_item WHERE workspace = $workspace;
       SELECT VALUE id FROM quota_subscription WHERE id = $subscription;
       SELECT operation, reason, slug, db_name FROM workspace_provisioning_compensation WHERE workspace = $workspace;`,
      { workspace: workspaceId, subscription: new StringRecordId(`quota_subscription:provision_${dbName}`) },
    );
    expect(workspaces).toEqual([]);
    expect(indexes).toEqual([]);
    expect(entitlements).toEqual([]);
    expect(projections).toEqual([]);
    expect(runtimes).toEqual([]);
    expect(items).toEqual([]);
    expect(subscriptions).toEqual([]);
    expect(compensation).toEqual([{ operation: "legacy-provisioning", reason: "stale-provisioning-convergence", slug, db_name: dbName }]);
    expect(await databaseNames()).not.toContain(dbName);
    expect(await content.query("SELECT VALUE id FROM content_read_gate WHERE workspace_id = $dbName; SELECT VALUE id FROM content_authorization_projection WHERE workspace_id = $dbName;", { dbName }))
      .toEqual([[], []]);

    const second = await runProvisioningConvergence({
      systemDb: system,
      now: future,
      alert: async input => { alerts.push(input); },
    });
    expect(second).toMatchObject({ candidates: 0, cleaned: 0, skipped: 0, failed: 0 });
    expect(alerts).toHaveLength(1);
    const [compensationAfterReplay] = await system.query<[unknown[]]>(
      "SELECT VALUE id FROM workspace_provisioning_compensation WHERE workspace = $workspace;",
      { workspace: workspaceId },
    );
    expect(compensationAfterReplay).toHaveLength(1);
  }, 20_000);

  localTest("active 工作区与租约仍有效的开通不进入补偿", async () => {
    const active = await createActiveWorkspace("converge-active", "converge_active");
    const leased = await createActiveWorkspace("converge-leased", "converge_leased");
    const system = await systemDb();
    await system.query(
      `UPDATE workspace SET
        status = "provisioning",
        provisioning_stage = "policy_applied",
        provisioning_lease_until = time::now() + 10m
      WHERE slug = $slug;`,
      { slug: leased.input.slug },
    );

    const future = new Date(Date.now() + 60_000 + 30 * 60_000);
    const summary = await runProvisioningConvergence({ systemDb: system, now: future });
    expect(summary).toMatchObject({ candidates: 0, cleaned: 0, skipped: 0, failed: 0 });
    expect(await databaseNames()).toEqual(expect.arrayContaining([active.dbName, leased.dbName]));
    const rows = await system.query(
      "SELECT slug, status FROM workspace WHERE slug IN [$activeSlug, $leasedSlug] ORDER BY slug;",
      { activeSlug: active.input.slug, leasedSlug: leased.input.slug },
    );
    expect(rows).toEqual([[
      { slug: active.input.slug, status: "active" },
      { slug: leased.input.slug, status: "provisioning" },
    ]]);
  }, 20_000);

  localTest("账本围栏阻止删除时独立重建，失败按库退避，随后完整重验并原子补偿", async () => {
    const slug = "converge-rebuild";
    const { dbName } = await createActiveWorkspace(slug, "converge_rebuild");
    const system = await systemDb();
    await system.query(`UPDATE workspace SET status = "provisioning", provisioning_stage = "entitlement_resolved",
      provisioning_lease_until = NONE WHERE slug = $slug;`, { slug });
    let blocked = true;
    let rebuilds = 0;
    let checks = 0;
    const failures = new Map<string, { count: number; until: number }>();
    const systemDbProbe = {
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("convergence-unverified")) checks++;
        if (blocked && sql.includes("REMOVE DATABASE")) {
          throw new Error("Database quota usage is not writable while its ledger is rebuilding");
        }
        if (sql.startsWith("REBUILD")) {
          expect(sql).toBe(`REBUILD QUOTA IF NEEDED ON DATABASE ${dbName};`);
          if (++rebuilds === 1) throw new Error("scan failed");
          blocked = false;
        }
        return await system.query(sql, params);
      },
    };
    const now = Date.now() + 31 * 60_000;
    const tick = (minute: number) => runProvisioningConvergence({
      systemDb: systemDbProbe, failures, now: new Date(now + minute * 60_000),
    });
    expect((await tick(0)).failed).toBe(1);
    expect(await databaseNames()).toContain(dbName);
    expect((await tick(1)).candidates).toBe(0);
    expect((await tick(2)).cleaned).toBe(1);
    expect(checks).toBe(5);
    expect(rebuilds).toBe(2);
    expect(failures.size).toBe(0);
    expect(await databaseNames()).not.toContain(dbName);
  }, 20_000);

  localTest("现代 ownership 标记匹配的卡住开通按原 operation 补偿", async () => {
    const slug = "converge-owned";
    const { input, workspace, dbName } = await createActiveWorkspace(slug, "converge_owned");
    const system = await systemDb();
    await system.query(
      `UPDATE workspace SET
        status = "provisioning_error",
        provisioning_stage = "policy_applied",
        provisioning_lease_until = NONE
      WHERE slug = $slug;`,
      { slug },
    );

    const future = new Date(Date.now() + 60_000 + 30 * 60_000);
    const summary = await runProvisioningConvergence({ systemDb: system, now: future });
    expect(summary).toMatchObject({ candidates: 1, cleaned: 1, skipped: 0, failed: 0 });
    expect(await databaseNames()).not.toContain(dbName);
    expect(await system.query("SELECT operation, reason, slug, db_name FROM workspace_provisioning_compensation WHERE workspace = $workspace;", { workspace: workspace.id }))
      .toEqual([[{ operation: input.operationId, reason: "stale-provisioning-convergence", slug, db_name: dbName }]]);
  }, 20_000);

  localTest("并发重入扫描只有一个执行补偿，另一个安全退出", async () => {
    const slug = "converge-reentrant";
    const { workspace } = await createActiveWorkspace(slug, "converge_reentrant");
    await makeLegacyPolicyApplied(slug);
    const system = await systemDb();
    const future = new Date(Date.now() + 60_000 + 30 * 60_000);
    const [first, second] = await Promise.all([
      runProvisioningConvergence({ systemDb: system, now: future }),
      runProvisioningConvergence({ systemDb: system, now: future }),
    ]);
    expect(first.cleaned + second.cleaned).toBe(1);
    expect(first.failed + second.failed).toBe(0);
    expect(await system.query("SELECT VALUE id FROM workspace_provisioning_compensation WHERE workspace = $workspace;", { workspace: workspace.id }))
      .toEqual([[expect.anything()]]);
  }, 20_000);

  localTest("出现非 owner 成员索引的卡住开通跳过，不删库也不释放 slug", async () => {
    const slug = "converge-foreign-member";
    const { workspace, dbName } = await createActiveWorkspace(slug, "converge_foreign_member");
    const system = await systemDb();
    await system.query(
      "CREATE user_workspace_index CONTENT { subject: 'foreign-member', email: 'foreign@example.invalid', workspace: $workspace, db_name: $dbName, role: 'participant' };",
      { workspace: new StringRecordId(String(workspace.id)), dbName },
    );
    await makeLegacyPolicyApplied(slug);

    const future = new Date(Date.now() + 60_000 + 30 * 60_000);
    const summary = await runProvisioningConvergence({ systemDb: system, now: future });
    expect(summary.cleaned).toBe(0);
    expect(summary.failed).toBe(0);
    expect(summary.results.find(result => result.slug === slug)).toMatchObject({ outcome: "skipped", reason: "ownership-unverified" });
    expect(await databaseNames()).toContain(dbName);
    expect(await system.query("SELECT count() AS members FROM user_workspace_index WHERE workspace = $workspace GROUP ALL;", { workspace: workspace.id }))
      .toEqual([[{ members: 2 }]]);
    expect(await system.query("SELECT slug, status FROM workspace WHERE id = $workspace;", { workspace: workspace.id }))
      .toEqual([[{ slug, status: "provisioning" }]]);
  }, 20_000);

  localTest("现代行物理库标记不匹配时跳过，不删库也不释放 slug", async () => {
    const slug = "converge-unverified";
    const { input, workspace, dbName } = await createActiveWorkspace(slug, "converge_unverified");
    const system = await systemDb();
    await system.query(
      `UPDATE workspace SET
        status = "provisioning",
        provisioning_stage = "policy_applied",
        provisioning_lease_until = NONE,
        provisioning_database_marker = "corrupted-marker"
      WHERE slug = $slug;`,
      { slug },
    );

    const future = new Date(Date.now() + 60_000 + 30 * 60_000);
    const summary = await runProvisioningConvergence({ systemDb: system, now: future });
    expect(summary.cleaned).toBe(0);
    expect(summary.failed).toBe(0);
    expect(summary.results.find(result => result.slug === slug)).toMatchObject({ outcome: "skipped", reason: "ownership-unverified" });
    expect(await databaseNames()).toContain(dbName);
    expect(await system.query("SELECT slug, status, provisioning_operation FROM workspace WHERE id = $workspace;", { workspace: workspace.id }))
      .toEqual([[{ slug, status: "provisioning", provisioning_operation: input.operationId }]]);
  }, 20_000);
});
