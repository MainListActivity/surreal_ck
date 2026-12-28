import { afterEach, describe, expect, test } from "bun:test";
import { jsonify, Surreal } from "surrealdb";
import { ensureSystemSchema } from "./system-schema";
import { withStartupMigrationLease } from "./startup-migration-lease";
import { createWorkspaceCreator } from "../workspaces/create-workspace";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { env } from "../env";
import { assertQuotaPlansReady, seedQuotaPlans, type QuotaPlanSeedClient } from "./quota-plan-seed";
import {
  MAX_V2_LIMITS,
  MAX_V3_LIMITS,
  SEEDED_PLAN_LIMITS,
  TRIAL_V2_LIMITS,
  TRIAL_V3_LIMITS,
} from "./quota-plan-rules";

/**
 * CV02：seedQuotaPlans 在公司 fork 真机上的幂等验证。
 * quota_plan / quota_plan_revision 是 _system 控制面表；测试实例里用
 * SCHEMALESS 占位（真实字段约束由 shared/sql/system 迁移链保证，seed 只依赖
 * 记录读写）。两次执行后：v1 / v2 / v3 / v4 修订各一行、
 * quota_plan:max.active_revision 指向 max_v4，quota_plan:trial 仍指向 trial_v1。
 */

const localSurrealTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

const SURREAL_URL = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const SURREAL_NS = process.env.LOCAL_SURREAL_NS ?? "main";
const AUTH = {
  username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
  password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
};

describe("seedQuotaPlans — Max v2/v3/v4 修订（公司 fork 真机）", () => {
  localSurrealTest("两次 seed 幂等：max_v1/v2/v3/v4 各一行、active_revision 指向 max_v4，trial 保留 v1/v2/v3/v4", async () => {
    const database = `cv02_seed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    const db = new Surreal();
    opened.push(db);
    await db.connect(SURREAL_URL, { authentication: AUTH });
    await db.query(
      `DEFINE NAMESPACE IF NOT EXISTS ${SURREAL_NS}; USE NS ${SURREAL_NS}; DEFINE DATABASE IF NOT EXISTS ${database};`,
    ).collect();
    await db.use({ namespace: SURREAL_NS, database });
    await db.query(`
      DEFINE TABLE quota_plan SCHEMALESS;
      DEFINE TABLE quota_plan_revision SCHEMALESS;
    `).collect();

    const client: QuotaPlanSeedClient = {
      query: async (sql, params) => await db.query(sql, params),
    };
    const runSeed = () => seedQuotaPlans({
      namespace: SURREAL_NS,
      createdBySubject: "system:test",
      getDbSession: async () => client,
    });
    await runSeed();
    await runSeed();

    const revisions = jsonify(
      (await db.query<[unknown[]]>(
        "SELECT id, revision FROM quota_plan_revision WHERE id IN [quota_plan_revision:max_v1, quota_plan_revision:max_v2, quota_plan_revision:max_v3, quota_plan_revision:max_v4];",
      ))[0],
    ) as Array<{ id: string; revision: number }>;
    expect(revisions).toHaveLength(4);
    expect(revisions.map((row) => row.id).sort()).toEqual([
      "quota_plan_revision:max_v1",
      "quota_plan_revision:max_v2",
      "quota_plan_revision:max_v3",
      "quota_plan_revision:max_v4",
    ]);

    const entLimit = (rules: Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>, resource: string) =>
      rules.find((rule) => rule.resource === resource && rule.selector.kind === "regex" && rule.selector.value === "^ent_")
        ?.limit;

    const v2Rules = jsonify(
      (await db.query<[{ rules: unknown[] }]>(
        "SELECT rules FROM ONLY quota_plan_revision:max_v2;",
      ))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(v2Rules, "table")).toEqual({ kind: "finite", value: MAX_V2_LIMITS.tables });
    expect(entLimit(v2Rules, "field")).toEqual({ kind: "finite", value: MAX_V2_LIMITS.fields });
    expect(entLimit(v2Rules, "record")).toEqual({ kind: "finite", value: MAX_V2_LIMITS.records });

    const v3Rules = jsonify(
      (await db.query<[{ rules: unknown[] }]>(
        "SELECT rules FROM ONLY quota_plan_revision:max_v3;",
      ))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(v3Rules, "table")).toEqual({ kind: "finite", value: MAX_V3_LIMITS.tables });
    expect(entLimit(v3Rules, "field")).toEqual({ kind: "finite", value: MAX_V3_LIMITS.fields });
    expect(entLimit(v3Rules, "record")).toEqual({ kind: "finite", value: MAX_V3_LIMITS.records });

    const plan = jsonify(
      (await db.query<[{ active_revision: string }]>(
        "SELECT active_revision FROM ONLY quota_plan:max;",
      ))[0],
    );
    expect(plan?.active_revision).toBe("quota_plan_revision:max_v4");

    // 其他套餐仍指向各自 v1，未受影响。
    for (const key of ["plus", "pro", "trial"] as const) {
      const row = jsonify(
        (await db.query<[{ active_revision: string }]>(
          `SELECT active_revision FROM ONLY quota_plan:${key};`,
        ))[0],
      );
      expect(row?.active_revision).toBe(`quota_plan_revision:${key}_v1`);
      expect(SEEDED_PLAN_LIMITS[key]).toBeDefined();
    }

    // 试用容量匹配：trial_v2（3/11/12）与 trial_v3（8/14/100）只新增不可变行，trial_v1 保留（1/3/2）。
    const trialRevisions = jsonify(
      (await db.query<[unknown[]]>(
        "SELECT id, revision, template_kind FROM quota_plan_revision WHERE id IN [quota_plan_revision:trial_v1, quota_plan_revision:trial_v2, quota_plan_revision:trial_v3, quota_plan_revision:trial_v4];",
      ))[0],
    ) as Array<{ id: string; revision: number; template_kind: string }>;
    expect(trialRevisions.map((row) => row.id).sort()).toEqual([
      "quota_plan_revision:trial_v1",
      "quota_plan_revision:trial_v2",
      "quota_plan_revision:trial_v3",
      "quota_plan_revision:trial_v4",
    ]);
    expect(trialRevisions.find((row) => row.id.endsWith("trial_v2"))).toMatchObject({ revision: 2, template_kind: "trial" });
    expect(trialRevisions.find((row) => row.id.endsWith("trial_v3"))).toMatchObject({ revision: 3, template_kind: "trial" });
    const trialV2 = jsonify(
      (await db.query<[{ rules: unknown[] }]>("SELECT rules FROM ONLY quota_plan_revision:trial_v2;"))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(trialV2, "table")).toEqual({ kind: "finite", value: TRIAL_V2_LIMITS.tables });
    expect(entLimit(trialV2, "field")).toEqual({ kind: "finite", value: TRIAL_V2_LIMITS.fields });
    expect(entLimit(trialV2, "record")).toEqual({ kind: "finite", value: TRIAL_V2_LIMITS.records });

    const trialV3 = jsonify(
      (await db.query<[{ rules: unknown[] }]>("SELECT rules FROM ONLY quota_plan_revision:trial_v3;"))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(trialV3, "table")).toEqual({ kind: "finite", value: TRIAL_V3_LIMITS.tables });
    expect(entLimit(trialV3, "field")).toEqual({ kind: "finite", value: TRIAL_V3_LIMITS.fields });
    expect(entLimit(trialV3, "record")).toEqual({ kind: "finite", value: TRIAL_V3_LIMITS.records });
    for (const revision of ["max_v4", "trial_v4"]) {
      const [record] = await db.query<[{ revision: number; rules: unknown[] }]>(
        "SELECT revision, rules FROM ONLY type::record('quota_plan_revision', $revision);", { revision },
      );
      expect(record.revision).toBe(4);
      const rules = jsonify(record.rules) as Parameters<typeof entLimit>[0];
      expect(["table", "field", "record"].map((resource) => entLimit(rules, resource)?.value)).toEqual([20, 24, 5000]);
    }
  }, 30_000);
});

const seedClient = (db: Surreal): QuotaPlanSeedClient => ({ query: (sql, params) => db.query(sql, params).collect() });
async function withCatalogFixture(run: (fixture: {
  namespace: string; root: Surreal; writer: Surreal; reader: Surreal; get: (database: string) => Promise<Surreal>;
}) => Promise<void>) {
  const namespace = `catalog_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
  const clients: Surreal[] = [];
  const sessions = new Map<string, Surreal>();
  async function connect(database: string) {
    const db = new Surreal(); clients.push(db);
    await db.connect(SURREAL_URL, { authentication: AUTH, namespace, database });
    return db;
  }
  const root = await connect("_system");
  try {
    await ensureSystemSchema(root, { namespace });
    const writer = await connect("_system"), reader = await connect("_system");
    await run({ namespace, root, writer, reader, async get(database) {
      let db = sessions.get(database);
      if (!db) { db = await connect(database); sessions.set(database, db); }
      return db;
    } });
  } finally {
    await Promise.allSettled(clients.filter(db => db !== root).map(db => db.close()));
    try { await root.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`).collect(); } finally { await root.close(); }
  }
}
async function readCatalog(db: Surreal) {
  const catalog = await db.query<[Array<Record<string, unknown>>, Array<Record<string, unknown>>]>(
    "SELECT * FROM quota_plan ORDER BY plan_key; SELECT * FROM quota_plan_revision ORDER BY id;",
  ).collect();
  return jsonify(catalog) as [Array<Record<string, unknown>>, Array<Record<string, unknown>>];
}
async function readActiveMax(db: Surreal) {
  const [row] = await db.query<[{ active_revision: unknown }]>("SELECT active_revision FROM ONLY quota_plan:max;").collect();
  const [revision] = await db.query<[{ id: unknown; rules: Array<{ resource: string; selector: { value: string }; limit: { value?: number } }> }]>(
    "SELECT id,rules FROM ONLY $revision;", { revision: row.active_revision },
  ).collect();
  return { revision: String(revision.id), limits: ["table", "field", "record"].map(resource =>
    revision.rules.find(rule => rule.resource === resource && rule.selector.value === "^ent_")?.limit.value) };
}
function rejectPointerValue(sql: string) {
  const changed = sql.replace("active_revision = $active;", "active_revision = 17;");
  expect(changed).not.toBe(sql);
  return changed;
}

localSurrealTest("套餐目录初始化事务与等待就绪核对一致", async () => withCatalogFixture(async ({ namespace, root, writer, reader }) => {
  const entered = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  let rejection = "", attempted = 0, readyChecks = 0, waitingSeeds = 0;
  const rejectionClient: QuotaPlanSeedClient = { async query(sql, params) {
    attempted++; entered.resolve(); await waiting.promise;
    try { return await writer.query(rejectPointerValue(sql), params).collect(); }
    catch (error) { rejection = String(error); throw error; }
  } };
  const owner = withStartupMigrationLease(seedClient(writer), async () => {
    await seedQuotaPlans({ namespace, getDbSession: async () => rejectionClient });
  }, async () => { throw new Error("fixture owner unexpectedly waited"); });
  await entered.promise;
  const waiter = withStartupMigrationLease({ async query(sql, params) {
    try { return await reader.query(sql, params).collect(); }
    catch (error) {
      if (sql.includes("CREATE ONLY _system_startup_lease:current")) waiting.resolve();
      throw error;
    }
  } }, async () => { waitingSeeds++; }, async () => {
    readyChecks++;
    await ensureSystemSchema(reader, { namespace, readinessOnly: true });
    await assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) });
  });
  const outcomes = await Promise.allSettled([owner, waiter]);
  expect(attempted).toBeGreaterThanOrEqual(1);
  expect(rejection).toContain("active_revision");
  expect(outcomes.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(readyChecks).toBe(1); expect(waitingSeeds).toBe(0);
  expect(await readCatalog(root)).toEqual([[], []]);
  await expect(assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) })).rejects.toThrow("quota plan catalog");
  await seedQuotaPlans({ namespace, getDbSession: async () => seedClient(writer) });
  const completed = await readCatalog(root);
  expect(completed[0]).toHaveLength(5); expect(completed[1]).toHaveLength(11);
  await expect(assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) })).resolves.toBeUndefined();
  await seedQuotaPlans({ namespace, getDbSession: async () => seedClient(writer) });
  expect(await readCatalog(root)).toEqual(completed);
}), 120_000);

localSurrealTest("套餐目录更新期间普通开通与显式修订保持一致", async () => withCatalogFixture(async ({ namespace, root, writer, reader, get }) => {
  const options = { namespace, getDbSession: async () => seedClient(writer) };
  await seedQuotaPlans(options);
  const original = await readCatalog(root);
  expect(original[0]).toHaveLength(5); expect(original[1]).toHaveLength(11);
  const expected = { revision: "quota_plan_revision:max_v4", limits: [20, 24, 5000] };
  expect(await readActiveMax(reader)).toEqual(expected);
  const entered = Promise.withResolvers<void>();
  let finished = false;
  const reseed = seedQuotaPlans({ namespace, getDbSession: async () => ({ async query(sql, params) {
    const execution = writer.query(sql.replace(/COMMIT TRANSACTION;\s*$/, "SLEEP 250ms;\nCOMMIT TRANSACTION;"), params).collect();
    entered.resolve(); return execution;
  } }) }).finally(() => { finished = true; });
  await entered.promise;
  const visible = await readActiveMax(reader);
  console.info("[quota-catalog-read]", JSON.stringify({ beforeCompletion: !finished, revision: visible.revision }));
  expect(visible).toEqual(expected);
  let scopeCalls = 0;
  const creator = createWorkspaceCreator({ namespace, getDbSession: get,
    loadTemplateScripts: () => loadTemplateScripts({ oidcJwksUrl: "http://127.0.0.1:9/jwks" }), loadTemplatePackScripts: async () => [],
    idpTokenScopeAdapter: { async updateUserScope() { scopeCalls++; throw new Error("fixture cannot call external scope"); } },
  });
  const input = (slug: string) => ({ subject: `synthetic-${slug}`, email: `${slug}@example.invalid`, name: slug, slug,
    operationId: `fixture:${slug}`, resourceSource: { planKey: "max", sourceKind: "manual" as const } });
  const ordinary = await creator.createWorkspace(input("catalog-current"));
  expect(ordinary).toMatchObject({ kind: "created", accessToken: null });
  await reseed;
  const explicit = input("catalog-explicit");
  const prior = await creator.createWorkspace({ ...explicit, resourceSource: { ...explicit.resourceSource, revisionId: "quota_plan_revision:max_v1" } });
  expect(prior).toMatchObject({ kind: "created", accessToken: null });
  expect(scopeCalls).toBe(0);
  const bindings = async () => {
    const [rows] = await reader.query<[unknown[]]>(`SELECT workspace.slug AS slug, plan_revision, status FROM quota_subscription_item
      WHERE workspace.slug IN ["catalog-current", "catalog-explicit"] ORDER BY slug;`).collect();
    return jsonify(rows);
  };
  const expectedBindings = [
    { slug: "catalog-current", plan_revision: "quota_plan_revision:max_v4", status: "active" },
    { slug: "catalog-explicit", plan_revision: "quota_plan_revision:max_v1", status: "active" },
  ];
  expect(await bindings()).toEqual(expectedBindings);
  // A historical catalog pointer can be restored without rewriting an existing
  // immutable revision or a workspace's explicitly selected resource source.
  await root.query("UPDATE quota_plan:max SET active_revision = quota_plan_revision:max_v3;").collect();
  const previous = await readCatalog(root);
  await expect(assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) })).rejects.toThrow("quota plan catalog pointer is not ready");
  await expect(seedQuotaPlans({ namespace, getDbSession: async () => ({ query: (sql, params) => writer.query(rejectPointerValue(sql), params).collect() }) })).rejects.toThrow();
  expect(await readCatalog(root)).toEqual(previous);
  await seedQuotaPlans(options);
  expect(await readActiveMax(reader)).toEqual(expected);
  const final = await readCatalog(root);
  expect(final[1]).toEqual(original[1]);
  expect(await bindings()).toEqual(expectedBindings);
  await expect(assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) })).resolves.toBeUndefined();
}), 180_000);

localSurrealTest("独立套餐目录初始化与重复执行一致", async () => withCatalogFixture(async ({ namespace, root, writer, reader }) => {
  const both = Promise.withResolvers<void>();
  const reached = new Set<string>();
  const errors: string[] = [];
  const initial = (db: Surreal, name: string) => seedQuotaPlans({ namespace, getDbSession: async () => ({ async query(sql, params) {
    if (!reached.has(name)) { reached.add(name); if (reached.size === 2) both.resolve(); await both.promise; }
    try { return await db.query(sql.replace(/COMMIT TRANSACTION;\s*$/, "SLEEP 100ms;\nCOMMIT TRANSACTION;"), params).collect(); }
    catch (error) { errors.push(String(error)); throw error; }
  } }) });
  const result = await Promise.allSettled([initial(writer, "first"), initial(reader, "second")]);
  console.info("[quota-catalog-concurrency]", JSON.stringify({ outcomes: result.map(outcome => outcome.status), errors }));
  expect(reached.size).toBe(2);
  expect(result.map(outcome => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
  const completed = await readCatalog(root);
  expect(completed[0]).toHaveLength(5); expect(completed[1]).toHaveLength(11);
  for (let round = 0; round < 3; round++) await Promise.all([writer, reader].map(db => seedQuotaPlans({ namespace, getDbSession: async () => seedClient(db) })));
  expect(await readCatalog(root)).toEqual(completed);
  await expect(assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) })).resolves.toBeUndefined();
}), 120_000);

localSurrealTest("自部署套餐目录单修订可重复初始化", async () => withCatalogFixture(async ({ namespace, root, writer, reader }) => {
  const mode = env.DEPLOYMENT_MODE;
  try {
    env.DEPLOYMENT_MODE = "self-host";
    const options = { namespace, getDbSession: async () => seedClient(writer) };
    await expect(assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) })).rejects.toThrow();
    await expect(seedQuotaPlans(options)).resolves.toEqual({ planKeys: ["self_host"] });
    const completed = await readCatalog(root);
    expect(completed[0]).toHaveLength(1); expect(completed[1]).toHaveLength(1);
    expect(completed[0][0]).toMatchObject({ plan_key: "self_host", active_revision: "quota_plan_revision:self_host_v1", status: "active" });
    expect(completed[1][0]).toMatchObject({ id: "quota_plan_revision:self_host_v1", revision: 1, template_kind: "commercial" });
    await expect(assertQuotaPlansReady({ namespace, getDbSession: async () => seedClient(reader) })).resolves.toBeUndefined();
    await seedQuotaPlans(options);
    expect(await readCatalog(root)).toEqual(completed);
  } finally { env.DEPLOYMENT_MODE = mode; }
}), 120_000);
