import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:net";
import { NotFoundError, StringRecordId, Surreal } from "surrealdb";
import type { GrantContentCollection, SessionUser } from "@surreal-ck/shared";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { ensureSystemSchema } from "../db/system-schema";
import { closeRootConnection, getRootSessionPrototype, getRootDatabaseSession, initRootConnection } from "../db/root-connection";
import { createContentReaderExchangeHandler } from "../content/reader-handler";
import { ensurePlatformContentSchema } from "../content/schema";
import { env, overrideEnv } from "../env";
import { ProductEntitlementService } from "./service";
import { SurrealProductEntitlementStore } from "./store";

import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { PlatformOperatorCapability } from "@surreal-ck/shared/native-quota";
import type { AppBindings } from "../hono-types";
import { createProductEntitlementRoutes } from "../routes/product-entitlement";
import { handleError } from "../middleware/error";
import { HttpError } from "../http-error";

const enabled = process.env.RUN_LOCAL_SURREALDB_PRODUCT_ENTITLEMENT_TESTS === "1";
const localTest = test.skipIf(!enabled);
const testTiKV = process.env.SURREAL_PRODUCT_PUBLICATION_TIKV === "1";
let endpoint = "";
let processHandle: ReturnType<typeof Bun.spawn> | null = null;
const sessions: Surreal[] = [];

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("port unavailable"));
      server.close(() => resolve(address.port));
    });
  });
}

async function session(): Promise<Surreal> {
  const db = new Surreal();
  await db.connect(`${endpoint}/rpc`);
  await db.signin({ username: "root", password: "root" });
  await db.use({ namespace: "main", database: "_system" });
  sessions.push(db);
  return db;
}

beforeAll(async () => {
  if (!enabled) return;
  if (testTiKV) {
    // 与仓库 CI 排水夹具共用本机隔离入口，严禁把测试连接指向生产。
    const http = new URL(process.env.SURREAL_PROVISIONING_TIKV_HTTP ?? "http://127.0.0.1:18099");
    if (http.protocol !== "http:" || http.hostname !== "127.0.0.1") throw new Error("Expected local TiKV fixture");
    const capability = await fetch(new URL("/capabilities", http), { redirect: "error" });
    if (!capability.ok) throw new Error("Local TiKV fixture is unavailable");
    const { storage } = await capability.json() as { storage?: { backend?: string; ready?: boolean } };
    if (storage?.backend !== "tikv" || storage.ready !== true) throw new Error("Expected ready TiKV fixture");
    endpoint = http.origin.replace(/^http/, "ws");
  } else {
    const port = await freePort();
    endpoint = `ws://127.0.0.1:${port}`;
    processHandle = Bun.spawn([
      process.env.SURREAL_BINARY ?? "surreal", "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`,
      "--user", "root", "--pass", "root", "memory",
    ], { stdout: "ignore", stderr: "ignore" });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const ready = Bun.spawn([process.env.SURREAL_BINARY ?? "surreal", "is-ready", "--endpoint", endpoint], { stdout: "ignore", stderr: "ignore" });
      if (await ready.exited === 0) break;
      await Bun.sleep(100);
    }
  }
  const root = await session();
  await ensureSystemSchema(root, { namespace: "main" });
  await ensurePlatformContentSchema(root, { namespace: "main" });
  await root.use({ database: "_system" });
  await root.query(`
    CREATE platform_operator:ops SET subject = "ops", kind = "human", status = "active";
    CREATE platform_operator_capability:ops_read SET operator = platform_operator:ops, capability = "quota.read", status = "active", granted_by_subject = "ops";
    CREATE platform_operator_capability:ops_manage SET operator = platform_operator:ops, capability = "subscription.manage", status = "active", granted_by_subject = "ops";
    CREATE billing_account:acct SET account_key = "acct-a", name = "夹具账户", kind = "team", status = "active";
    CREATE workspace:team SET db_name = "ws_team", owner_subject = "lawyer", slug = "team", name = "夹具团队", status = "active";
    CREATE user_workspace_index:lawyer SET subject = "lawyer", workspace = workspace:team, db_name = "ws_team", role = "admin";
    CREATE quota_plan:fixture SET plan_key = "plus", display_name = "Plus 资源", visibility = "internal", status = "active";
    CREATE quota_plan_revision:fixture SET plan = quota_plan:fixture, revision = 1, template_kind = "commercial", rules = [],
      created_by_subject = "ops", published_at = time::now(), correlation_id = "fixture-resource";
    CREATE quota_subscription:team SET billing_account = billing_account:acct, source = "manual", status = "active", revision = 1, correlation_id = "fixture-sub";
    CREATE quota_subscription_item:team SET subscription = quota_subscription:team, workspace = workspace:team, plan_revision = quota_plan_revision:fixture,
      revision = 1, status = "active", effective_from = <datetime>"2026-09-01T00:00:00.000Z", effective_until = <datetime>"2026-10-01T00:00:00.000Z", correlation_id = "fixture-item";
  `).collect();
}, testTiKV ? 120_000 : 60_000);

afterAll(async () => {
  await Promise.all(sessions.map((db) => db.close()));
  processHandle?.kill();
  if (processHandle) await processHandle.exited;
});

type PublishInput = Parameters<ProductEntitlementService["publishRevision"]>[1];
function body(planKey: string, revision: number, key: string): PublishInput {
  return { planKey, displayName: "合成产品", revision, resourceTemplateId: "quota_plan_revision:fixture",
    collections: [{ key: `${planKey}_core`, label: "合成集合" }], actions: ["browse", "search", "read"],
    aiActions: ["research"], features: [{ key: "audit_export", enabled: revision === 1, limit: null }],
    reason: "本地合成一致性回归", idempotencyKey: key };
}
function appFor(db: Surreal, store = new SurrealProductEntitlementStore(async () => db, "main")) {
  const requireOperator = (capability?: PlatformOperatorCapability): MiddlewareHandler<AppBindings> => async (c, next) => {
    // 使用夹具已登记的真实能力，认证入口由合成身份代替；授权、路由校验及业务写入都走原实现。
    const [capabilities] = await db.query<[PlatformOperatorCapability[]]>(`
       SELECT VALUE capability FROM platform_operator_capability WHERE operator = platform_operator:ops AND status = "active";
    `).collect();
    if (capability && !capabilities.includes(capability)) throw new HttpError(403, "platform-operator-capability", "fixture denied");
    c.set("platformOperator", { subject: "ops", capabilities });
    await next();
  };
  return new Hono<AppBindings>().route("/", createProductEntitlementRoutes({
    service: new ProductEntitlementService(store), requireOperator,
  })).onError(handleError);
}
async function publish(app: ReturnType<typeof appFor>, input: PublishInput) {
  return app.request("/api/ops/product-entitlements/revisions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
}
async function publicationState(db: Surreal, planKey: string, key: string) {
  const [plan, versions, audits] = await db.query<[
    Array<{ id: unknown; active_revision?: unknown; active_number?: number }>,
    Array<{ revision: number; content_template: unknown; ai_template: unknown; feature_template: unknown }>,
    Array<{ product_plan_revision?: unknown }>
  ]>(`
    SELECT id, active_revision, active_revision.revision AS active_number FROM product_plan WHERE plan_key=$planKey;
    SELECT revision, content_template, ai_template, feature_template FROM product_plan_revision WHERE plan.plan_key=$planKey ORDER BY revision;
    SELECT product_plan_revision FROM product_entitlement_audit WHERE actor_subject="ops" AND idempotency_key=$key;
  `, { planKey, key }).collect();
  return { plan, versions, audits };
}
async function templateCount(db: Surreal) {
  const [content, ai, feature] = await db.query<[unknown[], unknown[], unknown[]]>(`
    SELECT VALUE id FROM content_template_revision WHERE created_by_subject="ops";
    SELECT VALUE id FROM ai_template_revision WHERE created_by_subject="ops";
    SELECT VALUE id FROM feature_template_revision WHERE created_by_subject="ops";
  `).collect();
  return [content.length, ai.length, feature.length];
}

localTest("产品版本发布一致性：审计与生效版本同一提交", async () => {
  const db = await session();
  const app = appFor(db);
  const key = "fixture-audit-denial-002";
  const planKey = "fixture_atomic_audit";
  expect((await publish(app, body(planKey, 1, "fixture-audit-seed-001"))).status).toBe(201);
  const before = await publicationState(db, planKey, key);
  const baselineTemplates = await templateCount(db);
  expect(before.plan[0]?.active_number).toBe(1);
  expect(before.versions).toHaveLength(1);
  await db.query(`
    DEFINE EVENT fixture_publication_audit ON TABLE product_entitlement_audit
      WHEN $event="CREATE" AND $after.actor_subject="ops" AND $after.idempotency_key="fixture-audit-denial-002"
      THEN { THROW "synthetic-audit-rejected"; };
  `).collect();
  try {
    const response = await publish(app, body(planKey, 2, key));
    expect(response.status).toBe(500);
    expect(await publicationState(db, planKey, key)).toEqual(before);
    expect(await templateCount(db)).toEqual(baselineTemplates);
  } finally {
    await db.query("REMOVE EVENT fixture_publication_audit ON TABLE product_entitlement_audit;").collect();
  }
  const retry = await publish(app, body(planKey, 2, key));
  expect(retry.status).toBe(201);
  const receipt = await retry.json();
  const committed = await publicationState(db, planKey, key);
  expect(committed.plan[0]?.active_number).toBe(2);
  expect(committed.versions.map(r=>r.revision)).toEqual([1,2]);
  expect(committed.audits).toHaveLength(1);
  expect(String(committed.audits[0]?.product_plan_revision)).toBe(receipt.productPlanRevisionId);
  expect(await templateCount(db)).toEqual(baselineTemplates.map(n=>n+1));
  const replay = await publish(app, body(planKey, 2, key));
  expect(replay.status).toBe(201);
  expect(await replay.json()).toEqual(receipt);
  expect(await publicationState(db, planKey, key)).toEqual(committed);
  expect(await templateCount(db)).toEqual(baselineTemplates.map(n=>n+1));
}, 30_000);

localTest("产品版本发布一致性：模板和版本一起保存", async () => {
  const db = await session();
  const app = appFor(db);
  const planKey = "fixture_atomic_templates";
  const key = "fixture-revision-denial-001";
  const counts = await templateCount(db);
  const initial = await publicationState(db, planKey, key);
  expect(initial.plan).toHaveLength(0);
  await db.query(`
    DEFINE EVENT fixture_publication_revision ON TABLE product_plan_revision
      WHEN $event="CREATE" AND $after.correlation_id="fixture-revision-denial-001" THEN {
        THROW "synthetic-revision-rejected";
      };
  `).collect();
  try {
    const response = await publish(app, body(planKey, 1, key));
    expect(response.status).toBe(500);
    expect(await publicationState(db, planKey, key)).toEqual(initial);
    expect(await templateCount(db)).toEqual(counts);
    const [collections] = await db.query<[unknown[]]>(
      "SELECT VALUE id FROM content_collection WHERE collection_key=$key;", { key: `${planKey}_core` },
    ).collect();
    expect(collections).toHaveLength(0);
  } finally {
    await db.query("REMOVE EVENT fixture_publication_revision ON TABLE product_plan_revision;").collect();
  }
  expect((await publish(app, body(planKey, 1, key))).status).toBe(201);
  const final = await publicationState(db, planKey, key);
  expect(final.plan[0]?.active_number).toBe(1);
  expect(final.versions).toHaveLength(1);
  expect(final.audits).toHaveLength(1);
  expect(await templateCount(db)).toEqual(counts.map(n=>n+1));
}, 30_000);

async function assertRootPublicationContract(db: Surreal) {
  const planKey = "fixture_atomic_root_session";
  const key = "fixture-root-publication-001";
  const input = body(planKey, 1, key);
  const counts = await templateCount(db);
  const initial = await publicationState(db, planKey, key);
  expect(initial.plan).toHaveLength(0);
  // app.ts 的生产 wiring 同样不传入 session factory，使用真实 root manager 的独立作用域。
  const app = appFor(db, new SurrealProductEntitlementStore());
  await db.query(`
    DEFINE EVENT fixture_root_publication ON TABLE product_entitlement_audit
      WHEN $event="CREATE" AND $after.idempotency_key="fixture-root-publication-001" THEN {
        THROW "synthetic-root-publication-rejected";
      };
  `).collect();
  try {
    expect((await publish(app, input)).status).toBe(500);
    expect(await publicationState(db, planKey, key)).toEqual(initial);
    expect(await templateCount(db)).toEqual(counts);
  } finally {
    await db.query("REMOVE EVENT fixture_root_publication ON TABLE product_entitlement_audit;").collect();
  }
  const result = await publish(app, input);
  expect(result.status).toBe(201);
  const receipt = await result.json();
  const committed = await publicationState(db, planKey, key);
  expect(committed.plan[0]?.active_number).toBe(1);
  expect(committed.versions).toHaveLength(1);
  expect(committed.audits).toHaveLength(1);
  expect(String(committed.audits[0]?.product_plan_revision)).toBe(receipt.productPlanRevisionId);
  expect(await templateCount(db)).toEqual(counts.map(n=>n+1));
  const replay = await publish(app, input);
  expect(replay.status).toBe(201);
  expect(await replay.json()).toEqual(receipt);
  expect(await publicationState(db, planKey, key)).toEqual(committed);
}

async function concurrentlyPublish(dbA: Surreal, dbB: Surreal, inputA: PublishInput, inputB: PublishInput) {
  let participants = 0;
  let release!: () => void;
  const bothRead = new Promise<void>(resolve => { release = resolve; });
  function coordinatedStore(db: Surreal) {
    let observed = false;
    return new SurrealProductEntitlementStore(async () => ({
      query: async (sql, params) => db.query(sql, params).collect(),
      async beginTransaction() {
        const tx = await db.beginTransaction();
        return {
          async query(sql, params) {
            const actual = await tx.query(sql, params).collect();
            if (!observed && sql.includes("FROM product_entitlement_audit") && params?.idempotencyKey === inputA.idempotencyKey) {
              observed = true;
              expect(actual).toEqual([[]]);
              if (++participants === 2) release();
              await bothRead;
            }
            return actual;
          },
          commit: () => tx.commit(),
          cancel: () => tx.cancel(),
        };
      },
    }), "main");
  }
  const responses = await Promise.all([
    publish(appFor(dbA, coordinatedStore(dbA)), inputA),
    publish(appFor(dbB, coordinatedStore(dbB)), inputB),
  ]);
  expect(participants).toBe(2);
  return responses;
}

localTest("产品版本发布一致性：同请求键并发内容不同", async () => {
  const db = await session();
  const a = await session();
  const b = await session();
  const key = "fixture-same-key-concurrent-001";
  const planA = "fixture_atomic_concurrent_a";
  const planB = "fixture_atomic_concurrent_b";
  const counts = await templateCount(db);
  const results = await concurrentlyPublish(a,b,body(planA,1,key),body(planB,1,key));
  expect(results.map(r=>r.status).sort((x,y)=>x-y)).toEqual([201,409]);
  const afterA = await publicationState(db,planA,key);
  const afterB = await publicationState(db,planB,key);
  const winner = results[0]?.status === 201 ? afterA : afterB;
  const loser = results[0]?.status === 201 ? afterB : afterA;
  expect(winner.plan[0]?.active_number).toBe(1);
  expect(winner.versions).toHaveLength(1);
  expect(winner.audits).toHaveLength(1);
  expect(String(winner.plan[0]?.active_revision)).toBe(String(winner.audits[0]?.product_plan_revision));
  expect(loser.plan).toHaveLength(0);
  expect(loser.versions).toHaveLength(0);
  expect(await templateCount(db)).toEqual(counts.map(n=>n+1));
  const loserPlan = results[0]?.status === 201 ? planB : planA;
  const [collections] = await db.query<[unknown[]]>(
    "SELECT VALUE id FROM content_collection WHERE collection_key=$key;",{key:`${loserPlan}_core`},
  ).collect();
  expect(collections).toHaveLength(0);
}, 30_000);

localTest("产品版本发布一致性：同请求键并发内容相同", async () => {
  const db = await session();
  const a = await session();
  const b = await session();
  const key = "fixture-same-key-identical-001";
  const planKey = "fixture_atomic_identical";
  const counts = await templateCount(db);
  const input = body(planKey,1,key);
  const results = await concurrentlyPublish(a,b,input,input);
  expect(results.map(r=>r.status)).toEqual([201,201]);
  const [first,second] = await Promise.all(results.map(r=>r.json()));
  expect(first).toEqual(second);
  const final = await publicationState(db,planKey,key);
  expect(final.plan).toHaveLength(1);
  expect(final.versions).toHaveLength(1);
  expect(final.audits).toHaveLength(1);
  expect(String(final.plan[0]?.active_revision)).toBe(first.productPlanRevisionId);
  expect(await templateCount(db)).toEqual(counts.map(n=>n+1));
}, 30_000);

localTest("产品版本发布一致性：真实数据库提交冲突后的完整重试", async () => {
  const db = await session();
  const competitor = await session();
  const planKey = "fixture_atomic_commit";
  const key = "fixture-real-commit-conflict-002";
  expect((await publish(appFor(db),body(planKey,1,"fixture-real-commit-seed-001"))).status).toBe(201);
  const initial = await publicationState(db,planKey,key);
  const counts = await templateCount(db);
  let attempts = 0;
  let actualConflicts = 0;
  const store = new SurrealProductEntitlementStore(async () => ({
    query: async (sql,params) => db.query(sql,params).collect(),
    async beginTransaction() {
      const tx = await db.beginTransaction();
      return {
        query: async (sql,params) => tx.query(sql,params).collect(),
        async commit() {
          if (++attempts !== 1) return tx.commit();
          // 在同一计划的独立连接真实提交后，首次提交必须由引擎判定冲突。
          await competitor.query("UPDATE $plan SET display_name = '夹具竞争更新';", {plan:initial.plan[0]!.id}).collect();
          const error = await tx.commit().then(()=>undefined,(cause: unknown)=>cause);
          expect(isAtomicConflict(error)).toBe(true);
          actualConflicts++;
          expect(await publicationState(competitor,planKey,key)).toEqual(initial);
          expect(await templateCount(competitor)).toEqual(counts);
          throw error;
        },
        cancel: () => tx.cancel(),
      };
    },
  }),"main");
  expect((await publish(appFor(db,store),body(planKey,2,key))).status).toBe(201);
  expect(attempts).toBe(2);
  expect(actualConflicts).toBe(1);
  const final = await publicationState(db,planKey,key);
  expect(final.plan[0]?.active_number).toBe(2);
  expect(final.versions).toHaveLength(2);
  expect(final.audits).toHaveLength(1);
  expect(await templateCount(db)).toEqual(counts.map(n=>n+1));
}, 30_000);

localTest("产品版本发布一致性：提交响应未知时凭同键读回", async () => {
  const db = await session();
  const planKey = "fixture_atomic_reply";
  const key = "fixture-unknown-publish-reply-001";
  const counts = await templateCount(db);
  let attempts = 0;
  const store = new SurrealProductEntitlementStore(async () => ({
    query: async (sql,params) => db.query(sql,params).collect(),
    async beginTransaction() {
      const tx = await db.beginTransaction();
      return {
        query: async (sql,params) => tx.query(sql,params).collect(),
        async commit() {
          attempts++;
          await tx.commit();
          // 仅丢弃真实成功提交的驱动回执，不伪造存储结果。
          throw new Error("synthetic publication reply unavailable");
        },
        cancel: () => tx.cancel(),
      };
    },
  }),"main");
  const original = await publish(appFor(db,store),body(planKey,1,key));
  expect(original.status).toBe(500);
  expect(attempts).toBe(1);
  const committed = await publicationState(db,planKey,key);
  expect(committed.plan[0]?.active_number).toBe(1);
  expect(committed.audits).toHaveLength(1);
  const replay = await publish(appFor(db),body(planKey,1,key));
  expect(replay.status).toBe(201);
  expect(await replay.json()).toEqual({productPlanRevisionId:String(committed.plan[0]?.active_revision)});
  expect(await publicationState(db,planKey,key)).toEqual(committed);
  expect(await templateCount(db)).toEqual(counts.map(n=>n+1));
}, 30_000);

describe("product entitlement surreal store", () => {
  localTest("订阅重算仅在权益指针变动时写审计", async () => {
    const db = await session();
    await db.query(`CREATE workspace:lifecycle_audit SET db_name = "ws_lifecycle_audit",
      owner_subject = "lawyer", slug = "lifecycle-audit", name = "审计夹具", status = "active";`).collect();
    const store = new SurrealProductEntitlementStore(async () => db, "main");
    const service = new ProductEntitlementService(store);
    const workspaceId = "workspace:lifecycle_audit";
    const ctx = { correlationId: "fixture-lifecycle", reason: "夹具订阅终止" };
    expect((await service.refreshSubscriptionDriven(workspaceId, ctx)).changed).toBe(true);
    expect((await service.refreshSubscriptionDriven(workspaceId, ctx)).changed).toBe(false);
    const current = await store.currentSnapshot(workspaceId);
    expect(current?.correlationId).toBe("lifecycle:fixture-lifecycle");
    const [audit] = await db.query<[Array<{ action: string; reason: string; snapshot: unknown }>]>(`SELECT action, reason, entitlement AS snapshot
      FROM product_entitlement_audit WHERE workspace = workspace:lifecycle_audit
        AND string::starts_with(idempotency_key, "lifecycle:fixture-lifecycle:");`).collect();
    // 编号以数字开头时，SQL 与 SDK 转成文字的写法不同，统一用 SDK 的写法比较。
    expect(audit.map(row => ({ ...row, snapshot: String(row.snapshot) }))).toEqual([{ action: "repair", reason: ctx.reason, snapshot: current!.id }]);
  });

  localTest("权益指针在事务冲突和会话失效后完整重试", async () => {
    const workspaceId = "workspace:session_fixture";
    const snapshotId = "workspace_product_entitlement:session_fixture";
    const fixture = await session();
    const workspace = new StringRecordId(workspaceId);
    await fixture.create(workspace).content({
      db_name: "ws_session_fixture", owner_subject: "lawyer", slug: "session-fixture",
      name: "会话夹具", status: "active",
    });
    await fixture.create(new StringRecordId(snapshotId)).content({
      workspace, revision: 1,
      digest: "session-fixture", summary: "会话夹具", resolver_version: "fixture", base_source_kind: "none",
      content_collections: [], content_actions: [], content_sources: [], ai_actions: [], features: [],
      correlation_id: "fixture-session-retry",
    });
    const fixtureStore = new SurrealProductEntitlementStore(async () => fixture);
    expect(await fixtureStore.currentSnapshot(workspaceId)).toBeNull();
    const previousEnv = env;
    overrideEnv({
      SURREAL_URL: `${endpoint}/rpc`,
      SURREAL_NS: "main",
      SURREAL_ROOT_USER: "root",
      SURREAL_ROOT_PASS: "root",
    });
    try {
      await initRootConnection();
      const root = getRootSessionPrototype();
      const fork = root.forkSession.bind(root);
      let rolledBack = false;
      let missingSession = false;
      const forkClosedOnQuery = async () => {
        const db = await fork();
        const query = db.query.bind(db);
        const close = db.closeSession.bind(db);
        return Object.assign(db, {
          async query(sql: string, params?: Record<string, unknown>) {
            expect(await fixtureStore.currentSnapshot(workspaceId)).toBeNull();
            await close();
            try {
              return await query(sql, params);
            } catch (error) {
              missingSession = error instanceof NotFoundError && error.details?.kind === "Session";
              throw error;
            }
          },
        });
      };
      const patchedFork = spyOn(root, "forkSession").mockImplementationOnce(async () => {
        const db = await fork();
        return Object.assign(db, {
          async query(sql: string, params?: Record<string, unknown>) {
            for (let i = 0; i < 21; i++) {
              await getRootDatabaseSession(`entitlement_pool_${i}`, "main");
            }
            patchedFork.mockImplementationOnce(forkClosedOnQuery);
            // 等并发写入实际完成后再提交，不靠固定时延制造冲突。
            const batch = sql.replace("BEGIN TRANSACTION;", "").replace("COMMIT TRANSACTION;", "");
            expect(sql.length - batch.length).toBe("BEGIN TRANSACTION;COMMIT TRANSACTION;".length);
            const transaction = await db.beginTransaction();
            await transaction.query(batch, params);
            await fixture.update(workspace).merge({ name: "并发更新" });
            const error = await transaction.commit().then(() => undefined, (cause: unknown) => cause);
            rolledBack = isAtomicConflict(error);
            expect(isAtomicConflict(error)).toBe(true);
            throw error;
          },
        });
      });
      try {
        const store = new SurrealProductEntitlementStore();
        await store.pointWorkspace(workspaceId, snapshotId);
        expect(rolledBack).toBe(true);
        expect(missingSession).toBe(true);
        expect(await fixture.select(workspace)).toMatchObject({ name: "并发更新" });
        expect((await fixtureStore.currentSnapshot(workspaceId))?.id).toBe(snapshotId);
      } finally {
        patchedFork.mockRestore();
      }
      // 使用刚刚恢复的真实作用域会话；与本用例共用一次根连接生命周期。
      await assertRootPublicationContract(fixture);
    } finally {
      await closeRootConnection();
      overrideEnv(previousEnv);
    }
  }, 30_000);

  localTest("夹具版本可分配，旧资源套餐名不会变成内容授权", async () => {
    const store = new SurrealProductEntitlementStore(async () => await session(), "main");
    const service = new ProductEntitlementService(store, () => new Date("2026-09-24T00:00:00.000Z"));
    const operator = { subject: "ops", capabilities: ["subscription.manage", "quota.read"] };
    const before = await service.getForCustomer("lawyer", "team");
    expect(before.content.projectionStatus).toBe("none");
    expect(before.resource.status).toBe("unknown");
    const published = await service.publishRevision(operator, {
      planKey: "fixture_plus", displayName: "夹具律师 Plus", revision: 1, resourceTemplateId: "quota_plan_revision:fixture",
      collections: [{ key: "fixture_core", label: "夹具核心" }], actions: ["browse", "search", "read"], aiActions: ["research"],
      features: [{ key: "audit_export", enabled: true, limit: null }], reason: "发布夹具版本", idempotencyKey: "publish-fixture-001",
    });
    await expect(service.assign(operator, {
      workspaceSlug: "team", billingAccountKey: "acct-b", productPlanRevisionId: published.productPlanRevisionId,
      reason: "错误账户", idempotencyKey: "assign-cross-001",
    })).rejects.toMatchObject({ code: "cross_account" });
    const assigned = await service.assign(operator, {
      workspaceSlug: "team", billingAccountKey: "acct-a", productPlanRevisionId: published.productPlanRevisionId,
      reason: "为夹具工作区开通", idempotencyKey: "assign-fixture-001",
    });
    expect(assigned.content.collections.map((item) => item.key)).toEqual(["fixture_core"]);
    expect(assigned.content.projectionStatus).toBe("pending_delivery");
    expect(assigned.ai.consumableAllowance).toBeNull();
    expect(assigned.baseSource.planKey).toBe("fixture_plus");
    expect(assigned.features).toEqual([{ key: "audit_export", enabled: true, limit: null }]);
    expect(await store.auditByKey(operator.subject, "assign-fixture-001")).toMatchObject({
      assignmentItemId: "quota_subscription_item:team",
      entitlementId: expect.any(String),
    });
    const repeated = await service.assign(operator, {
      workspaceSlug: "team", billingAccountKey: "acct-a", productPlanRevisionId: published.productPlanRevisionId,
      reason: "为夹具工作区开通", idempotencyKey: "assign-fixture-001",
    });
    expect(repeated.revision).toBe(assigned.revision);
    await service.publishRevision(operator, {
      planKey: "fixture_plus", displayName: "夹具律师 Plus", revision: 2, resourceTemplateId: "quota_plan_revision:fixture",
      collections: [{ key: "fixture_expanded", label: "夹具扩展" }], actions: ["browse"], aiActions: [],
      features: [], reason: "发布下一夹具版本", idempotencyKey: "publish-fixture-002",
    });
    expect((await service.getForOperator(operator, "team")).content.collections.map((item) => item.key)).toEqual(["fixture_core"]);
    const db = await session();
    await db.query(`UPDATE quota_subscription_item:team SET effective_until = <datetime>"2026-09-02T00:00:00.000Z";`).collect();
    const expired = await service.getForCustomer("lawyer", "team");
    expect(expired.content.projectionStatus).toBe("none");
    expect(expired.baseSource.kind).toBe("none");
    expect(expired.baseSource.planKey).toBeNull();
    expect(expired.content.collections).toEqual([]);
    expect(expired.revision).toBeGreaterThan(assigned.revision);
    const again = await service.getForCustomer("lawyer", "team");
    expect(again.revision).toBe(expired.revision);
    const history = await db.query(`SELECT id, revision, summary, base_source_kind, product_plan_key, features FROM workspace_product_entitlement WHERE workspace = workspace:team ORDER BY revision;`).collect();
    const snapshots = history[0] as Array<Record<string, unknown>>;
    expect(snapshots.length).toBeGreaterThan(1);
    expect(String(snapshots[0]?.summary)).toContain("待交付");
    expect(snapshots.at(-1)?.base_source_kind).toBe("none");
    expect(snapshots.at(-1)?.product_plan_key ?? null).toBeNull();
    const firstFeatures = snapshots[0]?.features as Array<{ limit_value?: number | null }>;
    expect(firstFeatures[0]?.limit_value ?? null).toBeNull();
    const olderId = typeof snapshots[0]?.id === "string" ? snapshots[0].id : String(snapshots[0]?.id);
    await store.pointWorkspace("workspace:team", olderId);
    const pointer = await db.query(`SELECT VALUE current_product_entitlement.revision FROM ONLY workspace:team;`).collect();
    expect(pointer[0]).toBe(expired.revision);

    let attempts = 0;
    const racingStore = new SurrealProductEntitlementStore(async () => ({
      async query(sql, params) {
        if (++attempts === 1) {
          await db.query(`UPDATE quota_subscription_item:team SET status = "ended";`).collect();
          throw { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
        }
        return await db.query(sql, params);
      },
    }), "main");
    const currentBinding = `SELECT status, revision, product_plan_revision FROM ONLY quota_subscription_item:team;`;
    const [beforeEnd] = await db.query(currentBinding).collect();
    expect(await racingStore.bindProductRevision("quota_subscription_item:team", published.productPlanRevisionId)).toBe(false);
    expect(attempts).toBe(2);
    const [afterEnd] = await db.query(currentBinding).collect();
    expect(afterEnd).toEqual({ ...(beforeEnd as object), status: "ended" });
  }, 30000);

  localTest("指派到低配产品再恢复同 digest 产品时指针回指旧快照", async () => {
    const db = await session();
    await db.query(`
      CREATE workspace:rollback SET db_name = "ws_rollback", owner_subject = "lawyer", slug = "rollback", name = "回滚夹具", status = "active";
      CREATE user_workspace_index:rollback_lawyer SET subject = "lawyer", workspace = workspace:rollback, db_name = "ws_rollback", role = "admin";
      CREATE quota_subscription:rollback SET billing_account = billing_account:acct, source = "manual", status = "active", revision = 1, correlation_id = "fixture-sub-rollback";
      CREATE quota_subscription_item:rollback SET subscription = quota_subscription:rollback, workspace = workspace:rollback, plan_revision = quota_plan_revision:fixture,
        revision = 1, status = "active", effective_from = <datetime>"2026-09-01T00:00:00.000Z", effective_until = NONE, correlation_id = "fixture-item-rollback";
    `).collect();
    const store = new SurrealProductEntitlementStore(async () => await session(), "main");
    const service = new ProductEntitlementService(store, () => new Date("2026-09-24T00:00:00.000Z"));
    const operator = { subject: "ops", capabilities: ["subscription.manage", "quota.read"] };
    const publish = (planKey: string, displayName: string, actions: string[], idempotencyKey: string) =>
      service.publishRevision(operator, {
        planKey, displayName, revision: 1, resourceTemplateId: "quota_plan_revision:fixture",
        collections: [{ key: "fixture_core", label: "夹具核心" }], actions, aiActions: [],
        features: [], reason: "发布夹具版本", idempotencyKey,
      });
    const assign = (productPlanRevisionId: string, idempotencyKey: string) =>
      service.assign(operator, {
        workspaceSlug: "rollback", billingAccountKey: "acct-a", productPlanRevisionId,
        reason: "指派", idempotencyKey,
      });

    const full = await publish("fixture_full", "夹具全量", ["browse", "search", "read"], "publish-full-001");
    const meta = await publish("fixture_meta", "夹具元数据", ["browse"], "publish-meta-001");

    const first = await assign(full.productPlanRevisionId, "assign-rb-001");
    expect(first.content.actions).toEqual(["browse", "read", "search"]);
    const firstGeneration = (await store.contentSnapshot("workspace:rollback"))?.generation;
    expect(firstGeneration).toEqual(expect.any(String));
    const lowered = await assign(meta.productPlanRevisionId, "assign-rb-002");
    expect(lowered.revision).toBeGreaterThan(first.revision);
    expect(lowered.content.actions).toEqual(["browse"]);

    const restored = await assign(full.productPlanRevisionId, "assign-rb-003");
    expect(restored.revision).toBe(first.revision);
    expect(restored.content.actions).toEqual(["browse", "read", "search"]);
    const restoredSnapshot = await store.contentSnapshot("workspace:rollback");
    expect(restoredSnapshot).toMatchObject({ revision: first.revision, generation: expect.any(String) });
    expect(restoredSnapshot?.generation).not.toBe(firstGeneration);
    const pointer = await db.query(`SELECT VALUE current_product_entitlement.revision FROM ONLY workspace:rollback;`).collect();
    expect(pointer[0]).toBe(first.revision);
    const view = await service.getForOperator(operator, "rollback");
    expect(view.revision).toBe(first.revision);
    const projectionWrites: Record<string, unknown>[] = [];
    const nowSeconds = Math.floor(new Date("2026-09-24T00:00:00.000Z").getTime() / 1000);
    const exchange = createContentReaderExchangeHandler({
      nowSeconds: () => nowSeconds,
      database: "platform_content",
      namespace: "main",
      entitlementStore: store,
      getSystemDb: async () => ({
        async query() {
          return [[{ subject: "lawyer", disabled_at: null, workspace: { id: "workspace:rollback", status: "active" } }]];
        },
      }),
      getWorkspaceDb: async () => ({ async query() { return [[{ id: "user:lawyer", disabled_at: null }]]; } }),
      getContentDb: async () => ({
        async query(sql: string, params?: Record<string, unknown>) {
          if (sql.includes("UPSERT")) {
            projectionWrites.push(params ?? {});
            return [null, null];
          }
          return [null, null, null, null, {
            version: "content_version:v", item: "content_item:i", source_status: "active",
            publication_status: "published", license: "source_license_revision:l",
            license_actions: ["browse", "read", "search"],
            license_from: "2026-09-01T00:00:00.000Z", license_until: null,
            collections: ["fixture_core"],
          }];
        },
      }),
      idpContentReader: {
        async exchangeContentReaderScope() { return { accessToken: "content-token", expiresIn: 120 }; },
      },
    });
    const caller: SessionUser = {
      subject: "lawyer", raw: { db: "ws_rollback", ac: "participant", exp: nowSeconds + 5000 }, rawToken: "workspace-token",
    };
    const exchanged = await exchange(caller, { contentPublicId: "fixture-article" });
    expect(exchanged).toMatchObject({ accessToken: "content-token" });
    expect((exchanged as { entitlementRevision?: string }).entitlementRevision)
      .toMatch(new RegExp(`^${String(first.revision)}:[A-Za-z0-9-]+$`));
    expect(projectionWrites[0]).toMatchObject({ revisionNumber: first.revision, gateActions: ["browse", "read", "search"] });
    const count = await db.query(`SELECT count() FROM workspace_product_entitlement WHERE workspace = workspace:rollback GROUP ALL;`).collect();
    expect((count[0] as Array<{ count: number }>)[0]?.count).toBe(2);
  }, 30000);

  localTest("赠送到期回指后再次赠送/撤销：序位从最大已存在快照继续（真实唯一索引回归）", async () => {
    const db = await session();
    await db.query(`
      CREATE workspace:grantcycle SET db_name = "ws_grantcycle", owner_subject = "lawyer", slug = "grantcycle", name = "赠送序位夹具", status = "active";
      CREATE user_workspace_index:grantcycle_lawyer SET subject = "lawyer", workspace = workspace:grantcycle, db_name = "ws_grantcycle", role = "admin";
      CREATE quota_subscription:grantcycle SET billing_account = billing_account:acct, source = "manual", status = "active", revision = 1, correlation_id = "fixture-sub-gc";
      CREATE quota_subscription_item:grantcycle SET subscription = quota_subscription:grantcycle, workspace = workspace:grantcycle, plan_revision = quota_plan_revision:fixture,
        revision = 1, status = "active", effective_from = <datetime>"2026-09-01T00:00:00.000Z", effective_until = NONE, correlation_id = "fixture-item-gc";
    `).collect();
    const store = new SurrealProductEntitlementStore(async () => await session(), "main");
    let now = new Date("2026-09-24T00:00:00.000Z");
    const service = new ProductEntitlementService(store, () => now);
    const operator = { subject: "ops", capabilities: ["subscription.manage", "quota.read", "entitlement.gift", "entitlement.repair"] };

    const published = await service.publishRevision(operator, {
      planKey: "fixture_gc", displayName: "赠送序位夹具", revision: 1, resourceTemplateId: "quota_plan_revision:fixture",
      collections: [{ key: "fixture_core", label: "夹具核心" }], actions: ["browse", "search", "read"], aiActions: [],
      features: [], reason: "发布赠送序位夹具版本", idempotencyKey: "publish-gc-001",
    });
    const assigned = await service.assign(operator, {
      workspaceSlug: "grantcycle", billingAccountKey: "acct-a", productPlanRevisionId: published.productPlanRevisionId,
      reason: "指派", idempotencyKey: "assign-gc-001",
    });
    expect(assigned.revision).toBe(1);

    const grant = (key: string, collections: { key: string; label: string }[], window: { from: string; until: string }): GrantContentCollection => ({
      workspaceSlug: "grantcycle", label: "临时赠送", collections, actions: ["cite"],
      effectiveFrom: window.from, effectiveUntil: window.until,
      reason: "赠送序位回归", idempotencyKey: key,
    });

    // 赠送一（窗口覆盖注入的 now）→ 快照 rev 2，指针指向 rev 2。
    const granted = await service.grant(operator, grant("grant-gc-001", [{ key: "fixture_topic", label: "临时专题" }], { from: "2026-09-01T00:00:00.000Z", until: "2026-10-01T00:00:00.000Z" }));
    expect(granted.revision).toBe(2);

    // 注入时间越过错期窗口：读取回退，digest 命中 rev 1，指针回指（最大已存在序位仍为 2）。
    now = new Date("2026-10-15T00:00:00.000Z");
    const reverted = await service.getForCustomer("lawyer", "grantcycle");
    expect(reverted.revision).toBe(1);
    const readAudits = await db.query(`
      SELECT entitlement.revision AS revision FROM product_entitlement_audit
      WHERE workspace = workspace:grantcycle AND action = "content_revoke" AND reason = "read";
    `).collect();
    expect(readAudits).toEqual([[{ revision: 1 }]]);

    // 再次赠送：真实 (workspace,revision) 唯一索引下，新序位必须从 2+1 继续；
    // 若按指针（1）+1 计算会在 rev 2 上反复冲突，视图/撤销/修复全部 409 死锁。
    const again = await service.grant(operator, grant("grant-gc-002", [{ key: "fixture_topic2", label: "再次专题" }], { from: "2026-10-01T00:00:00.000Z", until: "2026-11-01T00:00:00.000Z" }));
    expect(again.revision).toBe(3);

    // 撤销既有赠送（025 后 action=revoke 可落审计）：同键重放幂等返回同一结果。
    const workspaceRef = await store.workspaceBySlug("grantcycle");
    expect(workspaceRef).toBeDefined();
    const facts = await store.grantFacts(workspaceRef!.id);
    const target = facts.find((row) => row.idempotencyKey === "grant-gc-001");
    expect(target).toBeDefined();
    const revoked = await service.revokeGrant(operator, {
      workspaceSlug: "grantcycle", grantId: target!.id, reason: "回收赠送", idempotencyKey: "revoke-gc-001",
    });
    expect(revoked.after.content.collections.map((item) => item.key)).not.toContain("fixture_topic");
    const replayed = await service.revokeGrant(operator, {
      workspaceSlug: "grantcycle", grantId: target!.id, reason: "回收赠送", idempotencyKey: "revoke-gc-001",
    });
    expect(replayed.after.revision).toBe(revoked.after.revision);
    const audit = await db.query(`SELECT action FROM product_entitlement_audit WHERE actor_subject = "ops" AND idempotency_key = "revoke-gc-001";`).collect();
    const auditRows = audit[0] as Array<{ action: string }>;
    expect(auditRows[0]?.action).toBe("revoke");
  }, 30000);
});
