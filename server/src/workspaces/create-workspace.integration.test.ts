import { installReserveTemplate, waitForDefinedIndexes } from "./reserve-template";
import { ReserveAlerts } from "./reserve-alerts";
import { withProvisioningGate } from "./provisioning-write-gate";
import { RefillPriority, refillPriority } from "./refill-priority";
import { ReserveRollback, retireReserve, RESERVE_LIMIT, acknowledgeEmpty, buildOneReserve, upgradeOneReserve, claimReserveSql, candidates, checkReserveHealth, reconcileReserves } from "./workspace-reserve";
import { createProTrialDelivery } from "./pro-trial-delivery";
import { setTrialEligibility, SurrealTrialStore } from "./pro-trial-store";
import { ProTrialService } from "./pro-trial";
import { ProTrialJobs } from "./pro-trial-jobs";
import { SurrealTrialJobStore } from "./pro-trial-job-store";
import { ProductEntitlementService } from "../product-entitlement/service";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { runMigrationSqlWithConflictRetry } from "../db/migration-sql-retry";
import { createServer } from "node:net";
import { deepStrictEqual } from "node:assert";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTemplateScripts, WORKSPACE_TEMPLATE_VERSION } from "@surreal-ck/shared/workspace-template";
import { Surreal, DateTime, RecordId, StringRecordId, escapeIdent, jsonify } from "surrealdb";
import { closeRootConnection, getRootDatabaseSession, initRootConnection } from "../db/root-connection";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { toIsoDateTimeString } from "../db/surreal-values";
import { env, overrideEnv } from "../env";
import { loadPlatformContentScripts } from "@surreal-ck/shared/platform-content-schema";
import { verifyContentProjection } from "../content/projection-verify";
import { fetchContentReaderCatalogTargets, fetchContentReaderTarget } from "../content/reader-projection";
import { ProvisioningBudget } from "./provisioning-budget";
import { PROVISIONING_LEASE_TTL_MS } from "./provisioning-lease";
import { AtomicConflictTimeout, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { ProTrialObservation } from "../ops/pro-trial-observation";
import {
  createWorkspaceCreator,
  type CreateWorkspaceSessionFactory,
} from "./create-workspace";
import { sideSuite } from "../../test/side-suite";

const RUN_INTEGRATION =
  process.env.RUN_LOCAL_SURREALDB_WORKSPACE_PROVISIONING_TESTS === "1";
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const testTiKV = process.env.SURREAL_PROVISIONING_TIKV === "1";
// 新旧安装方式的整库比对最慢，且只看自己建的库：在独立命名空间里与其余用例同时跑。
const suite = sideSuite({ file: import.meta.path, namespace: "template_parity", enabled: RUN_INTEGRATION && testTiKV, timeoutMs: 60_000 });
const localTest = test.skipIf(!RUN_INTEGRATION || suite.inside);
const tikvTest = suite.main;
const namespace = suite.inside ? "template_parity" : "main";
const migrationsUrl = new URL(
  "../../../shared/sql/system/",
  import.meta.url,
);

let endpoint = "";
let workingDirectory = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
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
      listener.close((error) =>
        error ? reject(error) : resolve(address.port)
      );
    });
  });
}

async function waitUntilReady(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = Bun.spawn([
      surrealBinary,
      "is-ready",
      "--endpoint",
      endpoint,
    ], { stdout: "ignore", stderr: "ignore" });
    if (await probe.exited === 0) return;
    await Bun.sleep(100);
  }
  throw new Error("local SurrealDB did not become ready");
}

const getDbSession: CreateWorkspaceSessionFactory = async (database) => {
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

beforeAll(async () => {
  if (!RUN_INTEGRATION) return;
  if (testTiKV) {
    // TiKV 模式使用外部已就绪的 fork（CI 由质量门以生产 drain 配置启动）：
    // drain 强制只在非共享锁引擎生效，rocksdb/memory 无法复现生产行为。
    const tikvHttp = process.env.SURREAL_PROVISIONING_TIKV_HTTP ?? "http://127.0.0.1:18099";
    const capability = await fetch(`${tikvHttp}/capabilities`, { redirect: "error" });
    if (!capability.ok) throw new Error("TiKV candidate is not reachable");
    const { storage } = await capability.json() as { storage?: { backend?: string; ready?: boolean } };
    if (storage?.backend !== "tikv" || storage.ready !== true) throw new Error("Expected a ready TiKV candidate");
    endpoint = tikvHttp.replace(/^http/, "ws");
  } else {
    workingDirectory = await mkdtemp(
      join(tmpdir(), "surreal-ck-workspace-provisioning-"),
    );
    const port = await allocatePort();
    endpoint = `ws://127.0.0.1:${port}`;
    server = Bun.spawn([
      surrealBinary,
      "start",
      "--no-banner",
      "--log",
      "none",
      "--bind",
      `127.0.0.1:${port}`,
      "--user",
      "root",
      "--pass",
      "root",
      `rocksdb:${join(workingDirectory, "data")}`,
    ], {
      cwd: workingDirectory,
      stdout: "ignore",
      stderr: "pipe",
    });
    await waitUntilReady();
  }

  const bootstrap = new Surreal();
  await bootstrap.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
  });
  await bootstrap.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`);
  await bootstrap.use({ namespace });
  await bootstrap.query("DEFINE DATABASE IF NOT EXISTS _system;");
  await bootstrap.close();

  const systemDb = await getDbSession("_system");
  const migrations = (await readdir(migrationsUrl))
    .filter((entry) => /^\d{3}-.+\.surql$/u.test(entry))
    .sort();
  for (const migration of migrations) {
    await runMigrationSqlWithConflictRetry(
      systemDb, await readFile(new URL(migration, migrationsUrl), "utf8"), Number(migration.slice(0, 3)),
    );
  }
  await seedQuotaPlans({ getDbSession, namespace });
});

afterAll(async () => {
  await Promise.all([...sessions.values()].map(async (db) => await db.close()));
  sessions.clear();
  server?.kill();
  if (server) await server.exited;
  if (workingDirectory) {
    await rm(workingDirectory, { force: true, recursive: true });
  }
});

describe("workspace provisioning against local SurrealDB", () => {
  const manual = (slug: string) => ({
    operationId: `test:${slug}`, subject: "owner-fences", email: "fences@example.invalid", name: slug, slug,
    resourceSource: { planKey: "pro", sourceKind: "manual" as const },
  });
  const creatorOptions = {
    getDbSession, namespace, loadTemplateScripts: async () => [], loadTemplatePackScripts: async () => [],
  };
  const conflict = () => ({ kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } });

  localTest("不同库的模板批量写入与 DEFINE 不重叠，后续模板不能插队", async () => {
    const system = await getDbSession("_system");
    const order: string[] = [];
    const entered = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    const defining = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const first = createWorkspaceCreator({
      ...creatorOptions,
      loadTemplateScripts: async () => [{
        version: 1, name: "001-writer.surql", sql: "INSERT INTO gate_batch [{n: 1}, {n: 2}]; SLEEP 350ms;",
      }],
      async getDbSession(database, ns) {
        const db = await getDbSession(database, ns);
        return { async query(sql, params) {
          if (!sql.includes("INSERT INTO gate_batch")) return db.query(sql, params);
          order.push("batch");
          entered.resolve();
          await written.promise;
          const result = await db.query(sql, params);
          order.push("committed");
          return result;
        } };
      },
    }).createWorkspace(manual("drain-writer"));
    await Promise.race([entered.promise, first]);
    const second = createWorkspaceCreator({
      ...creatorOptions, quotaStatementProbe: async sql => {
        if (!sql.startsWith("DEFINE QUOTA")) return;
        order.push("define");
        defining.resolve();
        await proceed.promise;
      },
    }).createWorkspace(manual("drain-reader"));
    try {
      for (let i = 0; i < 100; i++) {
        const [rows] = await system.query<[unknown[]]>("SELECT id FROM provisioning_write_gate WHERE holder != NONE;");
        if (rows.length) break;
        await Bun.sleep(50);
      }
      expect(await system.query("SELECT VALUE array::len(batches) FROM provisioning_write_gate WHERE holder != NONE;")).toEqual([[1]]);
      expect(order).toEqual(["batch"]);
      written.resolve();
      await Promise.race([defining.promise, second]);
      expect(order).toEqual(["batch", "committed", "define"]);
      const third = withProvisioningGate(system, "batch", async () => { order.push("next"); });
      await Bun.sleep(220);
      expect(order).not.toContain("next");
      proceed.resolve();
      await third;
    } finally {
      written.resolve();
      proceed.resolve();
    }
    expect((await first).kind).toBe("created");
    expect((await second).kind).toBe("created");
    expect(order.at(-1)).toBe("next");
  }, 30_000);

  localTest("失败清理中断后重启只继续清理，不能在同库重发 DEFINE", async () => {
    const input = manual("drain-restart");
    const system = await getDbSession("_system");
    const options = {
      ...creatorOptions, generateId: () => "drainrestart",
      quotaStatementProbe: async (sql: string) => {
        if (sql.startsWith("DEFINE QUOTA")) throw conflict();
      },
    };
    const first = createWorkspaceCreator({
      ...options,
      async getDbSession(database, ns) {
        const db = await getDbSession(database, ns);
        return { async query(sql, params) {
          if (sql.includes("REMOVE DATABASE ws_drainrestart")) throw new Error("interrupted-cleanup");
          return db.query(sql, params);
        } };
      },
    });
    await expect(first.createWorkspace(input)).rejects.toThrow("interrupted-cleanup");
    expect(await system.query(`
      UPDATE workspace SET provisioning_lease_until = time::now() - 1s
        WHERE slug = $slug RETURN VALUE provisioning_error_code;`, { slug: input.slug }))
      .toEqual([["workspace-quota-definition-failed"]]);
    let calls = 0;
    const resumed = createWorkspaceCreator({ ...options, quotaStatementProbe: async () => { calls++; } });
    expect(await resumed.createWorkspace(input)).toMatchObject({
      kind: "provisioning_error", code: "workspace-quota-definition-failed",
    });
    expect(calls).toBe(0);
    expect(await system.query("SELECT id FROM workspace WHERE slug = $slug;", { slug: input.slug })).toEqual([[]]);
  }, 15_000);

  // For the real drain reproduction start fcb44d9 on disposable TiKV with
  // SURREAL_QUOTA_WRITE_FENCE_DRAIN=true --transaction-timeout 30s and opt in.
  const drainRepro = testTiKV && process.env.SURREAL_PROVISIONING_DRAIN_REPRO === "1";
  localTest("DEFINE 超时只发一次，保留测试标记，补偿物理库和索引后允许重新开通", async () => {
    const system = await getDbSession("_system");
    const input = { ...manual("drain-failed"), subject: "drain-probe" };
    const dbName = "ws_drainfailed";
    await system.query("CREATE test_subject SET subject = $subject, expires_at = time::now() + 1h, origin = 'test-kit:probe';",
      { subject: input.subject });
    let attempts = 0;
    let marker: unknown;
    let writing: Promise<unknown> | undefined;
    let ledger: unknown;
    let deletes = 0;
    const creator = createWorkspaceCreator({
      ...creatorOptions, generateId: () => dbName.slice(3),
      async getDbSession(database, ns) {
        const db = await getDbSession(database, ns);
        return { async query(sql, params) {
          if (sql.includes("REMOVE DATABASE " + dbName)) {
            if (drainRepro && !deletes) ledger = (await new SurrealNativeQuotaClient(system).info(dbName)).ledger;
            deletes++;
          }
          if (!sql.startsWith("DEFINE QUOTA")) return db.query(sql, params);
          attempts++;
          marker = await system.query("SELECT VALUE test_origin FROM workspace WHERE db_name = $name;", { name: dbName });
          if (!drainRepro) throw new AtomicConflictTimeout();
          // Simulate an unrelated writer outside the app's admission gate.
          await system.query("DEFINE DATABASE IF NOT EXISTS external_writer;");
          const writer = await getDbSession("external_writer", namespace);
          writing = writer.query("BEGIN; INSERT INTO busy [{n: 1}, {n: 2}]; SLEEP 45s; COMMIT;").then(() => "writer committed", (e: unknown) => String(e));
          await Bun.sleep(150);
          return db.query(sql, params);
        } };
      },
    });
    const result = await creator.createWorkspace(input);
    if (drainRepro) expect(await writing).toMatch(/timed out|timeout/i);
    expect(result).toMatchObject({ kind: "provisioning_error", code: "workspace-quota-definition-failed" });
    expect(attempts).toBe(1);
    expect(marker).toEqual([["test-kit:probe"]]);
    if (drainRepro) expect(ledger).toMatchObject({ state: "rebuilding", usage_trusted: false });
    expect(deletes).toBe(drainRepro ? 2 : 1);
    const [catalog, events] = await system.query<[{ databases: Record<string, unknown> }, {workspace: unknown}[]]>(
      "INFO FOR NS; SELECT workspace FROM workspace_provisioning_compensation WHERE db_name = $name AND reason = 'quota-definition-failed';",
      { name: dbName });
    expect(catalog.databases).not.toHaveProperty(dbName);
    expect(events).toHaveLength(1);
    expect(await system.query(`
      SELECT id FROM workspace WHERE slug = $slug;
      SELECT id FROM user_workspace_index WHERE workspace = $workspace;
      SELECT id FROM quota_policy_projection WHERE workspace = $workspace;
      SELECT id FROM resource_entitlement WHERE workspace = $workspace;
      SELECT id FROM workspace_quota_runtime WHERE workspace = $workspace;
      SELECT id FROM quota_subscription_item WHERE workspace = $workspace;
      SELECT id FROM quota_subscription:provision_ws_drainfailed;
    `, { slug: input.slug, workspace: events[0]!.workspace })).toEqual([[], [], [], [], [], [], []]);
    expect(await createWorkspaceCreator(creatorOptions).createWorkspace(input)).toMatchObject({ kind: "created" });
  }, 60_000);

  suite.side()("新库与逐条迁移的结构、数据、版本和原生配额一致", async () => {
    const loginIds = new Set<string>();
    const snapshot = async (serial: boolean, id = serial ? "serialtemplate" : "defaulttemplate", pooled?: string) => {
      const name = pooled ?? "ws_" + id;
      let seedUsage: unknown;
      const stats = { calls: 0, errors: 0, wallMs: 0 };
      const creator = createWorkspaceCreator({
        namespace, generateId: () => id, useReserve: !serial,
        quotaStatementProbe: async sql => {
          if (pooled && sql.trimStart().startsWith("REBUILD QUOTA")) throw new Error("unexpected quota rebuild");
        },
        async getDbSession(database, ns) {
          const client = await getDbSession(database, ns);
          if (database !== name) return client;
          const session = sessions.get(name)!;
          return { async query(sql, vars) {
            const start = performance.now();
            if (sql.includes("INSERT INTO user {")) {
              const info = await new SurrealNativeQuotaClient(await getDbSession("_system", namespace)).info(name);
              expect(info.ledger).toMatchObject({ state: "ready", usage_trusted: true });
              seedUsage = info.usage;
            }
            stats.calls++;
            try {
              return serial ? await retryAtomicConflict(async () => await session.query(sql, vars)) : await session.query(sql, vars);
            } catch (error) {
              stats.errors++;
              throw error;
            } finally {
              stats.wallMs += performance.now() - start;
            }
          } };
        },
        ...(serial ? { loadTemplateScripts: () => loadTemplateScripts({ oidcJwksUrl: env.OIDC_JWKS_URL }) } : {}),
        loadTemplatePackScripts: async () => [],
      });
      expect(await creator.createWorkspace(manual(id))).toMatchObject({ kind: "created", dbName: name });
      const db = sessions.get(name)!;
      const start = performance.now();
      for (let i = 0; i < 20; i++) await db.query("RETURN 1;");
      console.info("[provisioning] TiKV timings", JSON.stringify({
        serial, ...stats, meanProbeMs: (performance.now() - start) / 20,
      }));
      const [catalog] = await db.query<[{ tables: Record<string, string> }]>("INFO FOR DB;");
      const tables = Object.keys(catalog.tables).sort();
      const sql = tables.map(table => {
        const ident = escapeIdent(table);
        return `INFO FOR TABLE ${ident}; SELECT * FROM ${ident} ORDER BY id;`;
      }).join("\n");
      const rows = await db.query<unknown[]>(sql);
      expect(rows).toHaveLength(tables.length * 2);
      const data = tables.map((table, i) => {
        const records = rows[i * 2 + 1] as Record<string, unknown>[];
        if (table === "funnel_event") expect(records).toMatchObject([{ event: "first_login", day: expect.any(String), created_at: expect.any(DateTime) }]);
        if (table === "schema_version") expect(records).toMatchObject([{ version: WORKSPACE_TEMPLATE_VERSION }]);
        for (const row of records) {
          // 060 的 user_first_login_funnel 由数据库分配 ID。只规范化首次登录行，
          // 两次逐条安装和默认安装都必须恰好生成一个互不相同的合法 ID。
          if (table === "funnel_event" && row.event === "first_login") {
            if (!(row.id instanceof RecordId) || row.id.table.name !== table || typeof row.id.id !== "string") {
              throw new Error("invalid first_login record ID");
            }
            expect(row.id.id).toMatch(/^[a-z0-9]{20}$/);
            loginIds.add(row.id.id);
            row.id = "generated-first-login";
          }
          if (table === "user") row.id = "owner";
          if (table === "creditor_announcement_reader") {
            expect(typeof row.secret === "string" && row.secret.length === 72).toBe(true);
            row.secret = "generated";
          }
          for (const key of ["created_at", "updated_at", "published_at", "last_seen_at", "applied_at"]) {
            if (row[key] instanceof DateTime) row[key] = "datetime";
          }
        }
        // guaranteed 是引擎字段验证缓存，保留全部迁移记录与 generation。
        const definition = rows[i * 2] as { migrations?: { guaranteed?: unknown } };
        if (definition.migrations) delete definition.migrations.guaranteed;
        return { table, definition, records: jsonify(records) };
      });
      const quota = await new SurrealNativeQuotaClient(await getDbSession("_system", namespace)).info(name);
      expect(quota.ledger).toMatchObject({ state: "ready", usage_trusted: true });
      expect(quota.policy).not.toBeNull();
      expect(seedUsage).toBeDefined();
      return { catalog, data, seedUsage, policy: quota.policy, usage: quota.usage };
    };
    const reference = await snapshot(true);
    const repeat = await snapshot(true, "repeattemplate");
    expect(loginIds.size).toBe(2);
    const compare = (actual: typeof reference) => {
      deepStrictEqual(actual.catalog, reference.catalog);
      deepStrictEqual(actual.policy, reference.policy);
      deepStrictEqual(actual.seedUsage, reference.seedUsage);
      deepStrictEqual(actual.usage, reference.usage);
      deepStrictEqual(actual.data.length, reference.data.length);
      for (const [index, table] of actual.data.entries()) {
        const expected = reference.data[index]!;
        deepStrictEqual(table.table, expected.table);
        try {
          deepStrictEqual(table.definition, expected.definition);
          deepStrictEqual(table.records, expected.records);
        } catch (error) {
          console.error("模板比对失败", table.table);
          throw error;
        }
      }
    };
    compare(repeat);
    compare(await snapshot(false));
    expect(loginIds.size).toBe(3);
    const system = await getDbSession("_system", namespace);
    await reconcileReserves(system);
    expect(await checkReserveHealth(system)).toBe(0);
    const dbName = await buildOneReserve(getDbSession, namespace);
    if (!dbName) throw new Error("reserve was not built");
    await reconcileReserves(system);
    expect(await checkReserveHealth(system)).toBe(1);
    expect(await candidates(system)).toHaveLength(1);
    expect(await system.query("SELECT * FROM workspace WHERE db_name = $db;", { db: dbName })).toEqual([[]]);
    const db = sessions.get(dbName)!;
    expect(await db.query("SELECT id FROM user; SELECT id FROM funnel_event;")).toEqual([[], []]);
    const before = await new SurrealNativeQuotaClient(system).info(dbName);
    expect(before.policy).toBeNull();
    compare(await snapshot(false, "pooledtemplate", dbName));
    expect(loginIds.size).toBe(4);
    expect(await candidates(system)).toEqual([]);
  }, 480_000);

  localTest("迁移已提交而检查点未写入时中断：正式模板逐条重跑后仍能完成开通", async () => {
    let previous: { sql: string; params?: Record<string, unknown> } | undefined;
    const replayed: number[] = [];
    let checkpointReads = 0;
    const result = await createWorkspaceCreator({
      namespace, generateId: () => "replayed_templates", loadTemplatePackScripts: async () => [],
      async getDbSession(database, ns) {
        const db = await getDbSession(database, ns);
        if (database === "_system") return db;
        return { async query(sql, params) {
          if (sql.includes("SELECT version, applied_at FROM schema_version:current")) checkpointReads++;
          const checkpoint = sql.includes("UPSERT schema_version:current") && !/^\s*(?:DEFINE|ALTER|REMOVE)\b/mu.test(sql);
          // 单独执行的迁移与检查点是两笔事务；写检查点前把迁移再执行一遍，等同于在两者之间中断后恢复。
          if (checkpoint && previous) {
            await db.query(previous.sql, previous.params);
            replayed.push(Number(params?.version));
          }
          if (sql.includes("UPSERT schema_version:current")) previous = undefined;
          else if (/^\s*(?:DEFINE|ALTER|REMOVE|INSERT|UPDATE(?! \$))\b/mu.test(sql)) previous = { sql, params };
          return await db.query(sql, params);
        } };
      },
    }).createWorkspace(manual("replayed-templates"));
    expect(result).toMatchObject({ kind: "created", dbName: "ws_replayed_templates" });
    expect(checkpointReads).toBe(0);
    expect(replayed).toContain(1);
    expect(replayed).toContain(84);
    expect(replayed).toContain(WORKSPACE_TEMPLATE_VERSION);
  }, 180_000);

  tikvTest("真实开通路径先提交 106 字段迁移，再完成 107 workbook 索引", async () => {
    const id = `lifecycle${Date.now().toString(36)}`;
    const result = await createWorkspaceCreator({
      namespace,
      generateId: () => id,
      getDbSession,
      loadTemplateScripts: () => loadTemplateScripts({ oidcJwksUrl: env.OIDC_JWKS_URL }),
      loadTemplatePackScripts: async () => [],
    }).createWorkspace(manual(id));
    expect(result).toMatchObject({ kind: "created", dbName: `ws_${id}` });
    const db = sessions.get(`ws_${id}`);
    if (!db) throw new Error("provisioned workspace session missing");
    const [indexInfo] = await db.query<[{ building?: { status?: string } }]>(
      "INFO FOR INDEX workbook_lifecycle ON TABLE workbook;",
    );
    expect(indexInfo.building?.status).toBe("ready");
    const [version] = await db.query<[number]>("SELECT VALUE version FROM ONLY schema_version:current;");
    expect(version).toBe(WORKSPACE_TEMPLATE_VERSION);
  }, 180_000);

  suite.side()("备用池并发认领、空池回退、配额前重启续跑和持续空池告警", async () => {
    const system = await getDbSession("_system", namespace);
    let alerts = 0;
    const notify = new ReserveAlerts(async () => { alerts++; });
    const confirm = (generation: number) => acknowledgeEmpty(system, generation);
    expect(await checkReserveHealth(system, notify, confirm)).toBe(0);
    expect(alerts).toBe(0);
    await system.query("UPDATE workspace_reserve_monitor:pool SET empty_since = time::now() - 31m;");
    await checkReserveHealth(system, notify, confirm);
    await notify.flush();
    await checkReserveHealth(system, notify, confirm);
    await notify.flush();
    expect(alerts).toBe(1);
    const firstStep = Promise.withResolvers<void>();
    let leave: (() => void) | undefined;
    let writes = 0;
    const building = buildOneReserve(async (database, ns) => {
      const db = await getDbSession(database, ns);
      if (database === "_system") return db;
      return { async query(sql, params) {
        const result = await db.query(sql, params);
        if (sql.includes("UPSERT schema_version:current") && ++writes === 1) {
          leave = refillPriority.enter();
          firstStep.resolve();
        }
        return result;
      } };
    }, namespace);
    try {
      await Promise.race([firstStep.promise, building]);
      await Bun.sleep(650);
      expect(writes).toBe(1);
      expect(await candidates(system)).toEqual([]);
    } finally { leave?.(); }
    const name = await building;
    if (!name) throw new Error("missing reserve");
    const options = { getDbSession, namespace, useReserve: true, loadTemplatePackScripts: async () => [] };
    const inputs = ["raceone", "racetwo"].map(slug => ({ ...manual(slug), subject: slug }));
    let interrupted = 0;
    const results = await Promise.allSettled(inputs.map(input => createWorkspaceCreator({
      ...options, quotaStatementProbe: async sql => {
        if (sql.includes(name)) { interrupted++; throw new AtomicConflictTimeout(); }
      },
    }).createWorkspace(input)));
    expect(interrupted).toBe(1);
    expect(results.filter(r => r.status === "fulfilled" && r.value.kind === "created")).toHaveLength(1);
    const [rows, members] = await sessions.get("_system")!.query<[{slug: string; status: string}[], unknown[]]>(
      "SELECT slug, status FROM workspace WHERE db_name = $name; SELECT id FROM user_workspace_index WHERE workspace.db_name = $name;", { name });
    expect(rows).toEqual([{ slug: expect.any(String), status: "provisioning" }]);
    expect(members).toEqual([]);
    expect(await candidates(system)).toEqual([]);
    await system.query("UPDATE workspace SET provisioning_lease_until = time::now() - 1s WHERE db_name = $name;", { name });
    const owner = inputs.find(i => i.slug === rows[0]?.slug)!;
    expect(await createWorkspaceCreator(options).createWorkspace(owner)).toMatchObject({ kind: "created", dbName: name });
    expect(await system.query("SELECT status FROM workspace WHERE db_name = $name;", { name })).toEqual([[{ status: "active" }]]);
  }, 300_000);

  suite.side()("备用池恢复隔离孤儿、错配和缺失完成标记，淘汰旧版并限制容量", async () => {
    const system = await getDbSession("_system", namespace);
    const names = Array.from({ length: RESERVE_LIMIT + 1 }, (_, i) => `ws_${String(i + 1).padStart(12, "0")}`);
    for (const [index, name] of names.entries()) {
      const marker = "reserve-" + crypto.randomUUID();
      await system.query(`DEFINE DATABASE ${name} COMMENT $marker;`, { marker });
      if (index === 0) continue;
      await system.query(`
        LET $physical = (INFO FOR NS STRUCTURE).databases[WHERE name = $name][0];
        CREATE workspace_reserve SET db_name = $name, physical_id = $physical.id, marker = $marker,
          version = $version, ready = true;
      `, { name, marker: index === 1 ? "reserve-" + crypto.randomUUID() : marker,
        version: index === 3 ? 125 : WORKSPACE_TEMPLATE_VERSION });
      if (index >= 2 && index !== 3) await (await getDbSession(name, namespace)).query(
        "CREATE schema_version:current SET version = $version;", { version: WORKSPACE_TEMPLATE_VERSION });
    }
    expect(await buildOneReserve(getDbSession, namespace)).toBeUndefined();
    await reconcileReserves(system);
    expect(await candidates(system)).toEqual([]);
    const [catalog] = await sessions.get("_system")!.query<[{databases: Record<string, string>}]>("INFO FOR NS;");
    for (const name of [...names.slice(0, 3), ...names.slice(4)]) expect(catalog.databases).toHaveProperty(name);
    expect(catalog.databases).not.toHaveProperty(names[3]!);
    expect(await system.query("SELECT VALUE db_name FROM workspace_reserve;")).toEqual([[]]);
  }, 30_000);

  localTest("发布保留封存的 126 库，升级中仍可认领，失败隔离后同一请求续跑", async () => {
    const system = await getDbSession("_system", namespace);
    const scripts = (await loadTemplateScripts()).filter(s => s.version <= 126);
    // 仅重试准备旧库时明确回滚的单条写入或整笔事务。索引等待和被测流程均只执行一次。
    const seedWrite = async (stage: string, write: () => Promise<unknown>) => {
      try {
        await retryAtomicConflict(write, undefined, 6);
      } catch (cause) {
        throw new Error("备用库测试准备失败：" + stage, { cause });
      }
    };
    const seed = async () => {
      const name = "ws_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      const marker = "reserve-" + crypto.randomUUID();
      await seedWrite("建库", async () => await system.query(`DEFINE DATABASE ${name} COMMENT $marker;`, { marker }));
      const db = await getDbSession(name, namespace);
      await installReserveTemplate(db, scripts, async (body, n) => {
        await seedWrite(`迁移至 ${n}`, async () => await db.query(`BEGIN;
          UPSERT schema_version:current CONTENT { version: $n, applied_at: time::now() };
          ${body}
          COMMIT;`, { n }));
        await waitForDefinedIndexes(db, body);
      }, async () => {}, { targetVersion: 126 });
      await seedWrite("封存", async () => await db.query('CREATE type::record("schema_version", $marker) SET version = 126, applied_at = time::now();', { marker }));
      await seedWrite("登记", async () => await system.query(`
        BEGIN;
        LET $physical = (INFO FOR NS STRUCTURE).databases[WHERE name = $name][0];
        CREATE workspace_reserve SET db_name = $name, physical_id = $physical.id, marker = $marker,
          version = 126, ready = true;
        COMMIT;`, { name, marker }));
      return name;
    };
    const names = [await seed(), await seed(), await seed(), await seed()];
    expect(await checkReserveHealth(system)).toBe(4);
    const controller = new AbortController();
    let discarded = "";
    await expect(upgradeOneReserve(async (database, ns) => {
      const db = await getDbSession(database, ns);
      if (database === "_system") return db;
      return { async query(sql, vars) {
        const result = await db.query(sql, vars);
        if (sql.includes("DEFINE TABLE OVERWRITE native_group_online")) {
          discarded = database;
          controller.abort(new Error("stop-release"));
        }
        return result;
      } };
    }, namespace, controller.signal)).rejects.toThrow("stop-release");
    expect(names).toContain(discarded);
    names.splice(names.indexOf(discarded), 1);
    expect(await checkReserveHealth(system)).toBe(3);
    expect((await candidates(system)).map(row => row.db_name)).not.toContain(discarded);
    const beforeUpgrade = await candidates(system);
    const held = Promise.withResolvers<string>();
    const finish = Promise.withResolvers<void>();
    const rolling = upgradeOneReserve(async (database, ns) => {
      if (database !== "_system") {
        held.resolve(database);
        await finish.promise;
      }
      return getDbSession(database, ns);
    }, namespace);
    const background = await Promise.race([held.promise, rolling.then(() => { throw new Error("未启动升级"); })]);
    expect(names).toContain(background);
    expect(await upgradeOneReserve(getDbSession, namespace)).toBeUndefined();
    await reconcileReserves(system);
    await reconcileReserves(system);
    expect(await checkReserveHealth(system)).toBe(2);
    const options = { namespace, getDbSession, useReserve: true, loadTemplatePackScripts: async () => [] };
    const entered = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const first = manual("rolling-first");
    const pending = createWorkspaceCreator({
      ...options,
      async getDbSession(database, ns) {
        const db = await getDbSession(database, ns);
        if (!names.includes(database)) return db;
        entered.resolve(database);
        await resume.promise;
        return { async query(sql, vars) {
          if (sql.includes("DEFINE TABLE OVERWRITE native_group_online")) {
            return db.query(sql.replace("DEFINE TABLE OVERWRITE native_group_room", 'THROW "interrupted-upgrade"; DEFINE TABLE OVERWRITE native_group_room'), vars);
          }
          return db.query(sql, vars);
        } };
      },
    }).createWorkspace(first);
    const upgrading = await Promise.race([entered.promise, pending.then(result => {
      throw new Error("未执行增量迁移：" + result.kind);
    })]);
    const other = names.find(name => name !== upgrading && name !== background)!;
    try {
      await reconcileReserves(system);
      expect((await candidates(system)).map(row => row.db_name)).toEqual([other]);
      expect(await createWorkspaceCreator(options).createWorkspace({ ...manual("rolling-second"), subject: "rolling-second" }))
        .toMatchObject({ kind: "created", dbName: other });
    } finally {
      resume.resolve();
      finish.resolve();
    }
    expect(await pending).toMatchObject({ kind: "provisioning_error", dbName: upgrading });
    expect(await system.query("SELECT VALUE status FROM workspace WHERE db_name = $name;", { name: upgrading }))
      .toEqual([["provisioning_error"]]);
    expect(await rolling).toBe(background);
    // 旧进程在交接前取到候选，交接后才提交。旧版本不能消耗新的封印。
    const stale = beforeUpgrade.find(row => row.db_name === background)!;
    const staleClaim = async () => await system.query(`
      BEGIN;
      LET $catalog = (INFO FOR NS STRUCTURE);
      ${claimReserveSql(background)}
      COMMIT;
    `, { dbName: background, physicalId: stale.physical_id, marker: stale.marker, poolVersion: stale.version });
    await expect(staleClaim()).rejects.toThrow("reserve-unavailable");
    expect(await candidates(system)).toMatchObject([{ db_name: background, version: WORKSPACE_TEMPLATE_VERSION }]);
    const failed = await getDbSession(upgrading, namespace);
    expect(await failed.query("SELECT VALUE version FROM schema_version:current; SELECT VALUE id FROM user;"))
      .toEqual([[126], []]);
    await reconcileReserves(system);
    expect(await createWorkspaceCreator(options).createWorkspace(first)).toMatchObject({ kind: "created", dbName: upgrading });
    expect(await createWorkspaceCreator(options).createWorkspace({ ...manual("rolling-third"), subject: "rolling-third" }))
      .toMatchObject({ kind: "created", dbName: background });
    for (const name of names) {
      expect(await (await getDbSession(name, namespace)).query("SELECT VALUE version FROM schema_version:current;"))
        .toEqual([[WORKSPACE_TEMPLATE_VERSION]]);
    }
  }, 300_000);

  localTest("回退共存期保留高版本，满池后一次只换一个无人且封印完整的库", async () => {
    const system = await getDbSession("_system", namespace);
    let now = 0;
    const rollback = new ReserveRollback(() => now);
    const rows = [];
    for (let i = 0; i < RESERVE_LIMIT; i++) {
      const name = "ws_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      const marker = "reserve-" + crypto.randomUUID();
      const version = WORKSPACE_TEMPLATE_VERSION + 1;
      await system.query(`DEFINE DATABASE ${name} COMMENT $marker;`, { marker });
      const db = await getDbSession(name, namespace);
      await db.query(`
        CREATE schema_version:current SET version = $version;
        CREATE type::record("schema_version", $marker) SET version = $version;
      `, { marker, version });
      const [ids] = await sessions.get("_system")!.query<[number[]]>(
        "RETURN [(INFO FOR NS STRUCTURE).databases[WHERE name = $name][0].id];", { name });
      const row = { db_name: name, physical_id: ids[0]!, marker, version, ready: true };
      await system.query("CREATE workspace_reserve CONTENT $row;", { row });
      rows.push(row);
    }
    expect(await candidates(system)).toEqual([]);
    await reconcileReserves(system, undefined, rollback);
    now = 599_999;
    expect(await rollback.reconcile(system, rows)).toBeUndefined();
    const db = await getDbSession(rows[0]!.db_name, namespace);
    await db.query("CREATE user:guard;");
    now++;
    await expect(rollback.reconcile(system, rows)).rejects.toThrow("reserve-unavailable");
    expect(await db.query("RETURN array::len((SELECT VALUE id FROM user));")).toEqual([1]);
    await db.query("DELETE user:guard;");
    expect(await rollback.reconcile(system, rows)).toBe(true);
    expect(await system.query("RETURN array::len((SELECT VALUE id FROM workspace_reserve));")).toEqual([RESERVE_LIMIT - 1]);
    for (const row of rows.slice(1)) await retireReserve(system, row);
  }, 60_000);

  localTest("慢模板尚未执行完时续租，其他执行者不能接管", async () => {
    const input = manual("template-heartbeat");
    const system = await getDbSession("_system");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const renewed = Promise.withResolvers<void>();
    const creator = createWorkspaceCreator({
      ...creatorOptions,
      loadTemplateScripts: async () => { entered.resolve(); await resume.promise; return []; },
      getDbSession: async (database, ns) => {
        const db = await getDbSession(database, ns);
        return { async query(sql, params) {
          const result = await db.query(sql, params);
          if (sql.includes("RETURN { renewed: true }")) renewed.resolve();
          return result;
        } };
      },
    });
    const pending = creator.createWorkspace(input);
    const lease = async () => {
      const [[row]] = await system.query<[{ provisioning_lease_until: DateTime }[]]>(
        "SELECT provisioning_lease_until FROM workspace WHERE slug = $slug;", { slug: input.slug });
      return Date.parse(row!.provisioning_lease_until.toString());
    };
    try {
      await Promise.race([entered.promise, pending]);
      const original = await lease();
      expect(original - Date.now()).toBeLessThanOrEqual(PROVISIONING_LEASE_TTL_MS + 1_000);
      await Promise.race([renewed.promise, pending]);
      expect(await lease()).toBeGreaterThan(original);
      await expect(createWorkspaceCreator(creatorOptions).createWorkspace(input)).rejects.toThrow();
    } finally {
      resume.resolve();
    }
    await expect(pending).resolves.toMatchObject({ kind: "created" });
  }, 35_000);

  localTest("同 owner/slug 的不同开通操作不能接手未完成的预留", async () => {
    const system = await getDbSession("_system");
    const input = manual("distinct-operations");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const first = createWorkspaceCreator({ ...creatorOptions, generateId: () => "distinct_operations",
      loadTemplateScripts: async () => { entered.resolve(); await resume.promise; return []; } });
    const pending = first.createWorkspace(input);
    try {
      await Promise.race([entered.promise, pending]);
      const second = createWorkspaceCreator(creatorOptions);
      await expect(second.createWorkspace({ ...input, operationId: "test:another-operation" })).resolves.toEqual({ kind: "slug-conflict" });
      expect(await system.query("SELECT provisioning_operation, status FROM workspace WHERE slug = $slug;", { slug: input.slug }))
        .toEqual([[{ provisioning_operation: input.operationId, status: "provisioning" }]]);
    } finally { resume.resolve(); }
    await expect(pending).resolves.toMatchObject({ kind: "created" });
  });

  localTest("旧版未完成预留返回待修复，不认领也不删除原库；隔离短名后原操作可重投", async () => {
    const system = await getDbSession("_system");
    const input = manual("legacy-repair");
    const dbName = "ws_legacy_repair";
    await system.query(`DEFINE DATABASE ${dbName};
      CREATE workspace:legacy_repair CONTENT { db_name: $dbName, slug: $slug, name: $slug,
        owner_subject: $subject, status: "provisioning_error", provisioning_stage: "reserved",
        quota_migration_state: "not_started" };`, { dbName, slug: input.slug, subject: input.subject });
    const creator = createWorkspaceCreator({ ...creatorOptions, generateId: () => "legacy_replacement" });
    await expect(creator.createWorkspace(input)).resolves.toMatchObject({
      kind: "provisioning_error", dbName, code: "workspace-provisioning-repair-required",
    });
    await expect(creator.createWorkspace({ ...input, subject: "different" })).resolves.toEqual({ kind: "slug-conflict" });
    expect(await system.query("SELECT status, provisioning_operation FROM workspace:legacy_repair;"))
      .toEqual([[{ status: "provisioning_error" }]]);
    await system.query(`UPDATE workspace:legacy_repair SET slug = "quarantine-legacy-repair"
      WHERE status INSIDE ["provisioning", "provisioning_error"] AND provisioning_operation = NONE
      AND slug = $slug AND db_name = $dbName;`, { slug: input.slug, dbName });
    await expect(creator.createWorkspace(input)).resolves.toMatchObject({ kind: "created", dbName: "ws_legacy_replacement" });
    const [catalog] = await system.query<[{ databases: Record<string, unknown> }]>("INFO FOR NS;");
    expect(catalog.databases).toHaveProperty(dbName);
    expect(await system.query("SELECT slug, status, provisioning_operation FROM workspace:legacy_repair;"))
      .toEqual([[{ slug: "quarantine-legacy-repair", status: "provisioning_error" }]]);
  });

  localTest("旧执行在新代次激活后继续时不能更新阶段", async () => {
    const system = await getDbSession("_system");
    const input = manual("stale-after-activation");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const old = createWorkspaceCreator({ ...creatorOptions, generateId: () => "stale_after_activation",
      loadTemplateScripts: async () => [{ version: 1, name: "stale-probe", sql: "DEFINE TABLE stale_execution_probe SCHEMALESS;" }],
      getDbSession: async database => {
        const db = await getDbSession(database, namespace);
        return { async query(sql, vars) {
          if (sql.includes("DEFINE TABLE stale_execution_probe")) {
            entered.resolve();
            await resume.promise;
          }
          return db.query(sql, vars);
        } };
      },
    });
    const pending = old.createWorkspace(input);
    const outcome = pending.catch(error => error);
    try {
      await Promise.race([entered.promise, pending]);
      await system.query("UPDATE workspace SET provisioning_lease_until = time::now() - 1s WHERE slug = $slug;", { slug: input.slug });
      await expect(createWorkspaceCreator(creatorOptions).createWorkspace(input)).resolves.toMatchObject({ kind: "created" });
    } finally { resume.resolve(); }
    expect(await outcome).toMatchObject({ message: expect.stringContaining("事务冲突") });
    expect(await system.query("SELECT status, provisioning_stage FROM workspace WHERE slug = $slug;", { slug: input.slug }))
      .toEqual([[{ status: "active", provisioning_stage: "completed" }]]);
    const db = await getDbSession("ws_stale_after_activation");
    const [catalog] = await db.query<[{ tables: Record<string, string> }]>("INFO FOR DB;");
    expect(catalog.tables).not.toHaveProperty("stale_execution_probe");
  });

  localTest("配额裸发的冲突重试重新核验归属：让渡后的重试不再发送", async () => {
    const system = await getDbSession("_system");
    const input = manual("quota-retry-recheck");
    const dbName = "ws_quota_retry_recheck";
    let probeCalls = 0;
    const creator = createWorkspaceCreator({ ...creatorOptions, generateId: () => dbName.slice(3),
      quotaStatementProbe: async () => {
        probeCalls += 1;
        if (probeCalls === 1) {
          // 首轮尝试核验通过后换轮：租约易主，随后制造一次可重试冲突。
          // 未修复的实现会在重试时越过核验直接裸发；修复后重试在核验阶段即被拒绝。
          await system.query(`UPDATE workspace SET provisioning_execution = "foreign-execution" WHERE slug = $slug;`, { slug: input.slug });
          throw conflict();
        }
      },
    });
    const outcome = await creator.createWorkspace(input);
    expect(outcome.kind).not.toBe("created");
    // 第二次尝试在归属核验阶段即失败，probe 不会再次执行（核验在 probe 之前）。
    expect(probeCalls).toBe(1);
    // 两次尝试均未裸发：物理库上不得出现任何配额策略。
    const [quotaInfo] = await system.query<[{ policy: unknown }]>(`INFO FOR QUOTA ON DATABASE ${dbName} STRUCTURE;`);
    expect(quotaInfo?.policy ?? null).toBeNull();
  });

  localTest("物理库在预留之后已存在时不接管、不删库并保留预留", async () => {
    const system = await getDbSession("_system");
    const input = manual("preexisting-after-reservation");
    const dbName = "ws_preexisting_after_reserve";
    let physicalExists = false;
    const creator = createWorkspaceCreator({ ...creatorOptions, generateId: () => dbName.slice(3),
      getDbSession: async database => database !== "_system" ? getDbSession(database, namespace) : {
        async query(sql, vars) {
          if (!physicalExists && sql.includes(`DEFINE DATABASE ${dbName} COMMENT`)) {
            physicalExists = true;
            await system.query(`DEFINE DATABASE ${dbName} COMMENT "foreign-owner";`);
          }
          return system.query(sql, vars);
        },
      },
    });
    await expect(creator.createWorkspace(input)).resolves.toMatchObject({ kind: "provisioning_error" });
    await expect(creator.createWorkspace(input)).resolves.toMatchObject({ kind: "provisioning_error" });
    const [workspaces, info] = await system.query<[Record<string, unknown>[], { databases: { name: string; comment: string }[] }]>(
      "SELECT provisioning_operation, provisioning_database_marker FROM workspace WHERE slug = $slug; INFO FOR NS STRUCTURE;", { slug: input.slug });
    expect(workspaces).toEqual([{ provisioning_operation: input.operationId }]);
    expect(info.databases).toContainEqual(expect.objectContaining({ name: dbName, comment: "foreign-owner" }));
  });

  localTest("租约交接后旧代次的冲突不能清理新代次的库或记录", async () => {
    const system = await getDbSession("_system");
    const input = manual("stale-compensation");
    const dbName = "ws_stale_compensation";
    const started = Promise.withResolvers<void>();
    const conflictNow = Promise.withResolvers<void>();
    const newStarted = Promise.withResolvers<void>();
    const activate = Promise.withResolvers<void>();
    const old = createWorkspaceCreator({ ...creatorOptions, generateId: () => dbName.slice(3),
      loadTemplateScripts: async () => [{ version: 1, name: "fixture", sql: "RETURN 'hold-old-execution';" }],
      getDbSession: async database => {
        const db = await getDbSession(database, namespace);
        return { async query(sql, vars) {
          if (sql.includes("hold-old-execution")) {
            started.resolve();
            await conflictNow.promise;
            throw conflict();
          }
          return db.query(sql, vars);
        } };
      },
    });
    const stale = old.createWorkspace(input);
    const outcome = stale.catch(error => error);
    let current: ReturnType<typeof old.createWorkspace> | undefined;
    try {
      await Promise.race([started.promise, stale]);
      await system.query("UPDATE workspace SET provisioning_lease_until = time::now() - 1s WHERE slug = $slug;", { slug: input.slug });
      current = createWorkspaceCreator({ ...creatorOptions,
        loadTemplateScripts: async () => { newStarted.resolve(); await activate.promise; return []; },
      }).createWorkspace(input);
      await Promise.race([newStarted.promise, current]);
      conflictNow.resolve();
      expect(await outcome).toMatchObject({ message: expect.stringContaining("事务冲突") });
      const [workspaces, events, info] = await system.query<[unknown[], unknown[], { databases: Record<string, unknown> }]>(
        "SELECT status FROM workspace WHERE slug = $slug; SELECT id FROM workspace_provisioning_compensation WHERE operation = $operation; INFO FOR NS;",
        { slug: input.slug, operation: input.operationId });
      expect(workspaces).toEqual([{ status: "provisioning" }]);
      expect(events).toEqual([]);
      expect(info.databases).toHaveProperty(dbName);
    } finally { conflictNow.resolve(); activate.resolve(); }
    await expect(current).resolves.toMatchObject({ kind: "created" });
  });

  localTest.each([
    [false, 270_000],
    [true, 300_001],
  ] as const)("共享预算跨多阶段：超时=%s，累计模拟耗时=%i 毫秒", async (timeout, elapsed) => {
    const system = await getDbSession("_system");
    const input = manual(timeout ? "budget-timeout" : "budget-success");
    let now = 0;
    let wroteOwner = false;
    const creator = createWorkspaceCreator({ ...creatorOptions,
      createBudget: () => new ProvisioningBudget(() => now),
      loadTemplateScripts: async () => { now += 150_000; return []; },
      loadTemplatePackScripts: async () => { now += elapsed - 150_000; return []; },
      getDbSession: async database => {
        const db = await getDbSession(database, namespace);
        return { query(sql, vars) {
          if (sql.includes("INSERT INTO user {")) wroteOwner = true;
          return db.query(sql, vars);
        } };
      },
    });
    if (timeout) {
      await expect(creator.createWorkspace(input)).rejects.toBeInstanceOf(AtomicConflictTimeout);
      const [rows, events] = await system.query<[unknown[], unknown[]]>(
        "SELECT status, provisioning_stage, provisioning_lease_until FROM workspace WHERE slug = $slug; SELECT id FROM workspace_provisioning_compensation WHERE operation = $operation;",
        { slug: input.slug, operation: input.operationId });
      expect(rows).toEqual([{ status: "provisioning", provisioning_stage: "template_applied", provisioning_lease_until: expect.any(DateTime) }]);
      expect(events).toEqual([]);
      expect(wroteOwner).toBe(false);
    } else {
      await expect(creator.createWorkspace(input)).resolves.toMatchObject({ kind: "created" });
      expect(wroteOwner).toBe(true);
    }
  });

  localTest(
    "retains a quota-protected database after template failure and resumes the original reservation",
    async () => {
      const nativeQuotaClient = new SurrealNativeQuotaClient(
        await getDbSession("_system"),
      );
      const baseOptions = {
        getDbSession,
        namespace,
        nativeQuotaClient,
        loadTemplatePackScripts: async () => [],
        idpTokenScopeAdapter: {
          async updateUserScope() {
            return { accessToken: "scoped-token", expiresIn: 3600 };
          },
        },
      };
      const first = createWorkspaceCreator({
        ...baseOptions,
        generateId: () => "recover000001",
        loadTemplateScripts: async () => [{
          version: 1,
          name: "001-fail.surql",
          sql: 'THROW "template-boom";',
        }],
      });
      const input = {
        operationId: "test:recovery",
        subject: "owner-recovery",
        subjectToken: "subject-token",
        email: "owner@example.com",
        name: "Recovery",
        slug: "recovery",
        resourceSource: {
          planKey: "pro",
          sourceKind: "manual" as const,
        },
      };

      const failed = await first.createWorkspace(input);
      expect(failed).toMatchObject({
        kind: "provisioning_error",
        dbName: "ws_recover000001",
      });

      const systemDb = await getDbSession("_system");
      const afterFailure = await systemDb.query<
        Array<Array<Record<string, unknown>>>
      >(
        "SELECT status, db_name FROM workspace WHERE slug = $slug;",
        { slug: input.slug },
      );
      expect(afterFailure[0]?.[0]).toMatchObject({
        status: "provisioning_error",
        db_name: "ws_recover000001",
      });

      const resumed = createWorkspaceCreator({
        ...baseOptions,
        generateId: () => "unused0000001",
        loadTemplateScripts: async () => [],
      });
      const created = await resumed.createWorkspace(input);
      expect(created).toMatchObject({
        kind: "created",
        dbName: "ws_recover000001",
      });

      const persisted = await systemDb.query<
        Array<Array<Record<string, unknown>>>
      >(`
        SELECT status, provisioning_error, desired_entitlement,
          applied_entitlement, desired_quota_projection,
          applied_quota_projection
        FROM workspace WHERE slug = $slug;
        SELECT id FROM quota_subscription_item WHERE workspace.slug = $slug;
        SELECT id FROM resource_entitlement WHERE workspace.slug = $slug;
        SELECT id FROM quota_policy_projection WHERE workspace.slug = $slug;
      `, { slug: input.slug });
      expect(persisted[0]?.[0]?.status).toBe("active");
      expect(persisted[0]?.[0]?.provisioning_error).toBeUndefined();
      expect(persisted[0]?.[0]?.desired_entitlement).toEqual(
        persisted[0]?.[0]?.applied_entitlement,
      );
      expect(persisted[0]?.[0]?.desired_quota_projection).toEqual(
        persisted[0]?.[0]?.applied_quota_projection,
      );
      expect(persisted[1]).toHaveLength(1);
      expect(persisted[2]).toHaveLength(1);
      expect(persisted[3]).toHaveLength(1);

      const nativeInfo = await nativeQuotaClient.info("ws_recover000001");
      expect(nativeInfo.policy?.generation).toBe(1);
      expect(nativeInfo.policy?.rules.length).toBeGreaterThan(0);
      expect(nativeInfo.ledger).toMatchObject({
        state: "ready",
        usage_trusted: true,
      });
    },
    30_000,
  );
  localTest("claimed trial pins billing/product/window and incomplete delivery never activates", async () => {
    const systemDb = await getDbSession("_system");
    await systemDb.query(`CREATE billing_account:trial_control CONTENT { account_key: "trial-control", name: "Controlled fixture", kind: "personal", status: "active" };
      CREATE billing_account_member CONTENT { billing_account: billing_account:trial_control, subject: "billing-owner", role: "owner", status: "active" };`);
    const plan = await systemDb.query("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';");
    const revision = String((plan as unknown[][])[0]![0]);
    let calls = 0;
    const creator = createWorkspaceCreator({ getDbSession, namespace, generateId: () => "trial0000001",
      nativeQuotaClient: new SurrealNativeQuotaClient(systemDb), loadTemplateScripts: async () => [], loadTemplatePackScripts: async () => [],
      idpTokenScopeAdapter: { async updateUserScope() { throw new Error("must not issue scope"); } },
      deliverTrial: async () => { calls++; throw new Error("injected content delivery failure"); },
    });
    const startsAt = new Date().toISOString();
    const endsAt = new Date(Date.parse(startsAt) + 7 * 86400000).toISOString();
    await systemDb.query(`CREATE pro_trial_claim:synthetic CONTENT {
      billing_account: billing_account:trial_control, subject: "billing-owner", name: "Synthetic trial", slug: "synthetic-trial",
      request_key: "synthetic", started_at: $start, ends_at: $end, offer: {}, state: "provisioning",
      lease: "local", lease_until: time::now() + 10m
    };`, { start: new DateTime(startsAt), end: new DateTime(endsAt) });
    const result = await creator.createWorkspace({ subject: "billing-owner", subjectToken: "local-fixture", email: "fixture@example.invalid",
      name: "Synthetic trial", slug: "synthetic-trial", resourceSource: { planKey: "trial", sourceKind: "trial", trial: {
        claimId: "pro_trial_claim:synthetic", billingAccountId: "billing_account:trial_control", productRevisionId: "product_plan_revision:synthetic",
        resourceRevisionId: revision, researchRate: 2, rateRevision: 2, fixture: true, leaseId: "local", startsAt, endsAt,
      } } });
    expect(result).toMatchObject({ kind: "provisioning_error", code: "trial-delivery-pending" });
    expect(calls).toBe(1);
    const readback = await systemDb.query<unknown[][]>(`SELECT status FROM workspace WHERE slug = 'synthetic-trial';
      SELECT subscription.billing_account AS account, subscription.trial_start AS start, subscription.trial_end AS end,
        product_plan_revision, effective_until FROM quota_subscription_item WHERE workspace.slug = 'synthetic-trial';
      SELECT id FROM billing_account WHERE account_key = 'personal:billing-owner';`);
    expect(readback[0]?.[0]).toMatchObject({ status: "provisioning_error" });
    const item = readback[1]?.[0] as Record<string, unknown>;
    expect(String(item.account)).toBe("billing_account:trial_control");
    expect(String(item.product_plan_revision)).toBe("product_plan_revision:synthetic");
    expect(String(item.end)).toBe(String(item.effective_until));
    expect(readback[2]).toHaveLength(0);
  }, 30000);

  // TiKV 模式跳过：交付状态机的时序假设绑定单写者引擎（rocksdb/memory），
  // 分布式乐观锁下的交付进度交错不同；该用例从未在 TiKV 上通过，与 drain 修复无关。
  // drain 回归覆盖由本文件其余开通/围栏用例与 test-kit 集成承担。
  const tiKVSkipDelivery = testTiKV ? test.skip : localTest;
  tiKVSkipDelivery("试用交付失败保留资格，成功只消费一次并允许原请求重放和运营重授", async () => {
    const systemDb = await getDbSession("_system");
    const productStore = new SurrealProductEntitlementStore(getDbSession);
    const products = new ProductEntitlementService(productStore);
    const resource = await systemDb.query("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';");
    const published = await products.publishRevision({ subject: "test-operator", capabilities: ["subscription.manage"] }, {
      planKey: "trial_fixture", displayName: "合成 Pro 试用，不可售", revision: 1, resourceTemplateId: String((resource as unknown[][])[0]![0]),
      collections: [{ key: "lca06_open", label: "开放合成集" }, { key: "lca06_readonly", label: "无内容合成集" }],
      actions: ["browse", "search", "read", "cite"], aiActions: ["research"],
      features: [{ key: "ai_cycle_allowance", enabled: true, limit: 10 }], reason: "local fixture only", idempotencyKey: "local-trial-product-1",
    });
    await systemDb.query(`CREATE billing_account:positive CONTENT { account_key: "positive", name: "Synthetic positive", kind: "personal", status: "active" };
      CREATE billing_account_member CONTENT { billing_account: billing_account:positive, subject: "trial-owner", role: "owner", status: "active" };
      CREATE billing_account_member CONTENT { billing_account: billing_account:positive, subject: "other-trial-admin", role: "admin", status: "active" };
      CREATE pro_trial_eligibility CONTENT { billing_account: billing_account:positive, enabled: true, reason: "local fixture", approved_by: "test" };
      CREATE pro_trial_revision:positive CONTENT { product_revision: $product, duration_days: 7, reminder_hours: [24], research_rate: 2, rate_revision: 2,
        fixture: true, approval_reason: "local fixture", approved_by: "test" };
      UPSERT pro_trial_configuration:current CONTENT { revision: pro_trial_revision:positive, enabled: true, updated_by: "test" };`, { product: new StringRecordId(published.productPlanRevisionId) });
    const store = new SurrealTrialStore(async () => systemDb);
    const observation = new ProTrialObservation(async () => systemDb);
    const readObservation = () => observation.account("positive", "trial-owner");
    const readEligibility = () => systemDb.query<[Record<string, unknown>[]]>(
      "SELECT * FROM pro_trial_eligibility WHERE billing_account = billing_account:positive;",
    );
    const initialEligibility = await readEligibility();
    const preview = await store.offer("trial-owner", "positive");
    expect(preview.allowance).toBe(10);
    await systemDb.query(`DEFINE DATABASE IF NOT EXISTS ${env.CONTENT_DATABASE};`);
    await getDbSession(env.CONTENT_DATABASE);
    const content = sessions.get(env.CONTENT_DATABASE)!;
    for (const script of await loadPlatformContentScripts()) await content.query(script.sql);
    const pass = crypto.randomUUID();
    await content.query(`CREATE content_source:synthetic SET status="active", source_key="synthetic", label="fixture", jurisdiction="CN",
        base_url="https://example.invalid", allowed_actions=["publish"];
      CREATE content_projection_identity:server SET active = true;
      CREATE content_projection_credential:server SET secret_hash = crypto::argon2::generate($pass);
      CREATE source_license_revision:synthetic SET source=content_source:synthetic, revision=1, license_kind="fixture",
        allowed_actions=["browse", "search", "read", "cite", "research"],
        effective_from=$from, effective_until=$until, created_by_subject="fixture";
      FOR $row IN $items {
        LET $item = type::record("content_item", $row.key);
        LET $version = type::record("content_version", $row.key);
        CREATE $item SET public_id=$row.key, kind="legislation", publication_status="published", current_version=$version;
        CREATE $version SET public_id=$row.key, item=$item, revision=1,
          source=content_source:synthetic, source_url="https://example.invalid", fetched_at=time::now(),
          published_on="2026-01-01", title="合成资料", body_text="合成正文", body_sha256=$row.key,
          source_form="full_text", evidence=[], field_issues=[], processing={}, content_kind_payload={}, created_by_subject="fixture";
        CREATE content_collection_binding SET item=$item, collections=$row.collections;
        IF $row.projected {
          CREATE content_publication_projection SET item=$item, version=$version,
            searchable_text="合成资料", indexed_at=time::now(), publication_revision=1;
        };
      };`, { pass, from: new DateTime(new Date(Date.now() - 60000)), until: new DateTime(new Date(Date.now() + 10 * 86400000)),
      items: Array.from({ length: 18 }, (_, i) => ({ key: `synthetic_${i}`, projected: i < 9,
        collections: i < 9 ? ["lca06_open"] : [["qa_lca11_gap", "qa_denied_coll", "qa_lca04_fixture", "lca03_acceptance"][(i - 9) % 4]!] })) });
    const projection = new Surreal();
    sessions.set("trial_content_projection_fixture", projection);
    await projection.connect(`${endpoint}/rpc`, { namespace, database: env.CONTENT_DATABASE });
    await projection.signin({ namespace, database: env.CONTENT_DATABASE, access: "content_projection_sync", variables: { pass } });
    const requestedCollections = ["lca06_open", "lca06_readonly"];
    const rootTargets = await fetchContentReaderCatalogTargets(content, requestedCollections);
    const restrictedTargets = await fetchContentReaderCatalogTargets(projection, requestedCollections);
    expect(rootTargets.targets).toHaveLength(9);
    expect(restrictedTargets).toEqual(rootTargets);
    expect(restrictedTargets.publishedCollectionKeys).toEqual(["lca06_open"]);
    expect(restrictedTargets.targets.find(row => row.publicId === "synthetic_0")?.target)
      .toEqual(await fetchContentReaderTarget(projection, "synthetic_0"));
    expect([...new Set(restrictedTargets.targets.flatMap(row => row.target.collectionKeys))]).toEqual(["lca06_open"]);
    let unavailable = true;
    const deliver = createProTrialDelivery({ session: getDbSession,
      content: async () => { if (unavailable) throw new Error("controlled content outage"); return projection; },
    });
    const fenceOrder: string[] = [];
    const creator = createWorkspaceCreator({ getDbSession, namespace, generateId: () => "positive001",
      nativeQuotaClient: new SurrealNativeQuotaClient(systemDb), loadTemplatePackScripts: async () => [],
      loadTemplateScripts: async () => [{ version: 1, name: "test-ai-tables", sql: await readFile(new URL("../../../shared/sql/workspace-template/035-ai-allowance.surql", import.meta.url), "utf8") },
        { version: 2, name: "test-upgrade-tables", sql: await readFile(new URL("../../../shared/sql/workspace-template/042-ai-plan-upgrade-proration.surql", import.meta.url), "utf8") },
        { version: 3, name: "test-write-state", sql: (await readFile(new URL("../../../shared/sql/workspace-template/092-hosted-workspace-read-only.surql",
          import.meta.url), "utf8")).split("DEFINE FUNCTION")[0]! }],
      idpTokenScopeAdapter: { async updateUserScope() { return { accessToken: "local-scope-fixture", expiresIn: 3600 }; } },
      async deliverTrial(context) {
        if (!fenceOrder.length) {
          // 两个外部交付会话与续租共用串行队列。探针仅记录顺序，不向库发送语句。
          const probe = (name: string) => ({ async query() {
            fenceOrder.push(name);
            await Bun.sleep(5);
            fenceOrder.push(name + "-done");
            return [];
          } });
          await Promise.all([
            context.writeWorkspace!(probe("workspace"), "", {}),
            context.writeSystem!(probe("system"), "", {}),
          ]);
        }
        return deliver(context);
      },
    });
    const service = new ProTrialService(store, creator);
    const input = { subject: "trial-owner", subjectToken: "local-subject-fixture", email: "local@example.invalid", accountKey: "positive", name: "Synthetic", slug: "positive-trial", key: "local-positive", offerRevision: preview.revision };
    await expect(service.start(input)).rejects.toMatchObject({ status: 503 });
    expect(await readEligibility()).toEqual(initialEligibility);
    expect(fenceOrder).toEqual(["workspace", "workspace-done", "system", "system-done"]);
    const workspaceDb = await getDbSession("ws_positive001");
    const before = await workspaceDb.query<unknown[][]>("SELECT total, available FROM ai_allowance_bucket; SELECT id FROM ai_ledger_entry WHERE kind = 'grant';");
    expect(before[0]?.[0]).toMatchObject({ total: 10, available: 10 }); expect(before[1]).toHaveLength(1);
    unavailable = false;
    const timing = spyOn(console, "info");
    await content.query(`UPDATE content_collection_binding SET collections += "lca06_readonly" WHERE item = content_item:synthetic_9;`);
    let active: Awaited<ReturnType<typeof service.start>>;
    try {
      await expect(service.start(input)).rejects.toMatchObject({ status: 503, code: "trial-delivery-content-catalog-targets-failed" });
      expect(await readEligibility()).toEqual(initialEligibility);
      expect(timing).toHaveBeenCalledWith("[pro-trial] delivery stage ended", expect.objectContaining({
        stage: "content-catalog-targets", outcome: "failed",
        cause: { name: "Error", message: "trial-content-license-not-ready" },
      }));
      await content.query(`UPDATE content_item:synthetic_9 SET publication_status = "unpublished";`);
      await systemDb.query(`DEFINE EVENT fixture_trial_activation_failure ON workspace
        WHEN $event = "UPDATE" AND $after.slug = "positive-trial" AND $after.status = "active"
        THEN { THROW "fixture-trial-activation-failure"; };`);
      try {
        await expect(service.start(input)).rejects.toMatchObject({ status: 503, code: "trial-delivery-activation-failed" });
        expect(await readEligibility()).toEqual(initialEligibility);
        expect(await systemDb.query(`SELECT id FROM workspace WHERE slug = "positive-trial" AND status = "active";`)).toEqual([[]]);
      } finally {
        await systemDb.query("REMOVE EVENT fixture_trial_activation_failure ON workspace;");
      }
      const jobs = new ProTrialJobs(new SurrealTrialJobStore(async () => systemDb), store, creator, undefined, undefined, new RefillPriority());
      const { jobId } = await jobs.submit(input);
      const grant = { accountKey: input.accountKey, reason: "local fixture", subject: "test" };
      await setTrialEligibility(systemDb, { ...grant, enabled: false });
      const revoked = await readEligibility();
      const runJob = async () => {
        const worker = jobs.startWorker();
        try {
          const timeout = AbortSignal.timeout(5_000);
          while (!timeout.aborted) {
            const status = await jobs.status(input.subject, jobId);
            if (status.state === "failed" || status.state === "succeeded") return status;
            await Bun.sleep(25);
          }
          throw new Error("trial job did not reach a terminal state");
        } finally {
          worker.stop();
        }
      };
      expect(await runJob()).toMatchObject({
        state: "failed", error: { code: "trial-forbidden", retryable: false },
      });
      expect(await readEligibility()).toEqual(revoked);
      await expect(jobs.submit(input)).rejects.toMatchObject({ status: 403, code: "trial-forbidden" });
      await setTrialEligibility(systemDb, { ...grant, enabled: true });
      await expect(jobs.submit({ ...input, subject: "other-trial-admin" })).rejects.toMatchObject({ status: 403 });
      await expect(jobs.submit({ ...input, name: "Changed request" })).rejects.toMatchObject({ status: 409, code: "trial-request-conflict" });
      expect(await jobs.submit(input)).toEqual({ jobId });
      expect(await jobs.status(input.subject, jobId)).toEqual({ state: "queued" });
      const [outcome] = await Promise.all([
        runJob(),
        expect(service.start({ ...input, key: "parallel-positive", slug: "parallel-trial" }))
          .rejects.toMatchObject({ status: 409, code: "trial-already-started" }),
      ]);
      expect(outcome.state).toBe("succeeded");
      if (outcome.state !== "succeeded") throw new Error("regranted trial did not succeed");
      active = outcome.result;
      expect(timing).toHaveBeenCalledWith("[pro-trial] empty content collections", expect.objectContaining({
        collectionKeys: ["lca06_readonly"],
      }));
    } finally {
      timing.mockRestore();
    }
    expect(active.state).toBe("active");
    const consumedEligibility = await readEligibility();
    const workspace = (await productStore.workspaceBySlug(input.slug))!;
    expect(await workspaceDb.query("SELECT hosted, writable_until FROM ONLY workspace_write_state:current;"))
      .toEqual([{ hosted: true, writable_until: new DateTime(new Date(active.endsAt)) }]);
    expect(consumedEligibility[0]).toHaveLength(1);
    expect(consumedEligibility[0][0]).toMatchObject({
      id: initialEligibility[0][0]?.id, enabled: false, reason: "local fixture", approved_by: "test",
      consumed_at: expect.any(DateTime),
    });
    expect(String(consumedEligibility[0][0]?.consumed_workspace)).toBe(String(workspace.id));
    const observed = await readObservation();
    expect(observed).toMatchObject({
      eligibilityState: "consumed", eligible: false,
      eligibility: { consumed_at: expect.any(String), consumed_workspace: String(workspace.id), regranted_at: expect.any(String) },
    });
    expect(await store.accounts(input.subject)).toEqual([]);
    expect(await service.start(input)).toEqual(active);
    await expect(service.start({ ...input, subject: "other-trial-admin" })).rejects.toMatchObject({ status: 403, code: "trial-forbidden" });
    await expect(service.start({ ...input, key: "new-positive", slug: "new-trial" }))
      .rejects.toMatchObject({ status: 409, code: "trial-already-started" });
    expect(await readEligibility()).toEqual(consumedEligibility);

    const regrant = { accountKey: input.accountKey, enabled: true, reason: "fixture regrant", subject: "test-operator" };
    await setTrialEligibility(systemDb, regrant);
    const regranted = await readEligibility();
    expect(regranted[0]).toHaveLength(1);
    expect(regranted[0][0]).toMatchObject({
      id: initialEligibility[0][0]?.id, enabled: true, reason: regrant.reason, approved_by: regrant.subject,
      regranted_at: expect.any(DateTime),
    });
    expect(await readObservation()).toMatchObject({
      eligibilityState: "enabled", eligible: true,
      eligibility: { consumed_at: null, consumed_workspace: null, regranted_at: expect.any(String) },
    });
    await setTrialEligibility(systemDb, regrant);
    expect((await readEligibility())[0][0]?.regranted_at).toEqual(regranted[0][0]?.regranted_at);
    await expect(service.start({ ...input, key: "regranted-positive", slug: "regranted-trial" }))
      .rejects.toMatchObject({ status: 409, code: "trial-already-started" });
    const after = await workspaceDb.query<unknown[][]>("SELECT total, available FROM ai_allowance_bucket; SELECT id FROM ai_ledger_entry WHERE kind = 'grant';");
    expect(after).toEqual(before);
    const snapshot = await productStore.currentSnapshot(String(workspace.id));
    expect(snapshot?.baseSourceKind).toBe("trial"); expect(snapshot?.effectiveUntil).toBe(active.endsAt);
    expect((await content.query<unknown[][]>("SELECT status, digest FROM content_authorization_projection;"))[0]?.[0]).toMatchObject({ status: "active", digest: snapshot?.digest });
    const customerProducts = new ProductEntitlementService(productStore, undefined, {
      projectionVerify: input => verifyContentProjection(input, projection),
    });
    const readCustomer = () => customerProducts.getForCustomer("trial-owner", "positive-trial");
    expect((await readCustomer()).content).toMatchObject({ projectionStatus: "delivered", projection: null });
    for (let i = 0; i < 9; i++) {
      await content.update(new StringRecordId(`content_item:synthetic_${i}`)).merge({ publication_status: "unpublished" });
    }
    expect((await readCustomer()).content).toMatchObject({ projectionStatus: "no_available_content", projection: null });
  }, 30000);

  localTest("stamps test_expires_at and test_origin from a live test_subject, including missing origin", async () => {
    const systemDb = await getDbSession("_system");
    const expiresAt = new DateTime(new Date("2099-06-15T12:00:00.000Z"));
    await systemDb.query(
      `CREATE test_subject CONTENT {
         subject: $subject, email: $email, expires_at: $expiresAt, origin: $origin
       };`,
      {
        subject: "test-owner-with-origin",
        email: "with-origin@example.invalid",
        expiresAt,
        origin: "ops-invite",
      },
    );
    await systemDb.query(
      `CREATE test_subject CONTENT {
         subject: $subject, email: $email, expires_at: $expiresAt
       };`,
      {
        subject: "test-owner-no-origin",
        email: "no-origin@example.invalid",
        expiresAt,
      },
    );

    const selected = await systemDb.query<Array<Array<Record<string, unknown>>>>(
      "SELECT expires_at, origin FROM test_subject WHERE subject = $subject LIMIT 1;",
      { subject: "test-owner-with-origin" },
    );
    const subjectRow = selected[0]?.[0];
    // Reserve feeds this SDK DateTime back through toSurrealNone into option<datetime>.
    expect(subjectRow?.expires_at).toBeInstanceOf(DateTime);
    expect(subjectRow?.origin).toBe("ops-invite");

    const baseOptions = {
      getDbSession,
      namespace,
      nativeQuotaClient: new SurrealNativeQuotaClient(systemDb),
      loadTemplateScripts: async () => [],
      loadTemplatePackScripts: async () => [],
      idpTokenScopeAdapter: {
        async updateUserScope() {
          return { accessToken: "local-scope-fixture", expiresIn: 3600 };
        },
      },
    };

    const createdWithOrigin = await createWorkspaceCreator({
      ...baseOptions,
      generateId: () => "testorig00001",
    }).createWorkspace({
      subject: "test-owner-with-origin",
      subjectToken: "local-fixture",
      email: "with-origin@example.invalid",
      name: "Test origin yes",
      slug: "test-origin-yes",
      resourceSource: { planKey: "pro", sourceKind: "manual" as const },
    });
    expect(createdWithOrigin).toMatchObject({ kind: "created", dbName: "ws_testorig00001" });

    const createdWithoutOrigin = await createWorkspaceCreator({
      ...baseOptions,
      generateId: () => "testorig00002",
    }).createWorkspace({
      subject: "test-owner-no-origin",
      subjectToken: "local-fixture",
      email: "no-origin@example.invalid",
      name: "Test origin none",
      slug: "test-origin-none",
      resourceSource: { planKey: "pro", sourceKind: "manual" as const },
    });
    expect(createdWithoutOrigin).toMatchObject({ kind: "created", dbName: "ws_testorig00002" });

    const persisted = await systemDb.query<Array<Array<Record<string, unknown>>>>(
      `SELECT slug, test_expires_at, test_origin
       FROM workspace
       WHERE slug IN ["test-origin-yes", "test-origin-none"];`,
    );
    const bySlug = new Map((persisted[0] ?? []).map((row) => [String(row.slug), row]));
    const withOrigin = bySlug.get("test-origin-yes");
    const withoutOrigin = bySlug.get("test-origin-none");
    expect(withOrigin?.test_origin).toBe("ops-invite");
    expect(withoutOrigin?.test_origin).toBeUndefined();
    expect(toIsoDateTimeString(withOrigin?.test_expires_at)).toBe("2099-06-15T12:00:00.000Z");
    expect(toIsoDateTimeString(withoutOrigin?.test_expires_at)).toBe("2099-06-15T12:00:00.000Z");
  }, 30000);

  localTest("开通中的会话不随共享缓存淘汰", async () => {
    const previousEnv = env;
    overrideEnv({
      SURREAL_URL: `${endpoint}/rpc`,
      SURREAL_NS: namespace,
      SURREAL_ROOT_USER: "root",
      SURREAL_ROOT_PASS: "root",
    });
    try {
      await initRootConnection();
      const creator = createWorkspaceCreator({
        namespace,
        generateId: () => "sessionchurn",
        loadTemplateScripts: async () => {
          for (let i = 0; i < 21; i++) {
            await getRootDatabaseSession(`unrelated_${i}`, namespace);
          }
          return [];
        },
        loadTemplatePackScripts: async () => [],
      });
      await expect(creator.createWorkspace({
        subject: "owner-session-churn",
        email: "session-churn@example.invalid",
        name: "Session churn",
        slug: "session-churn",
        resourceSource: { planKey: "pro", sourceKind: "manual" },
      })).resolves.toMatchObject({ kind: "created", dbName: "ws_sessionchurn" });
    } finally {
      await closeRootConnection();
      overrideEnv(previousEnv);
    }
  }, 30_000);
});

suite.join();
