import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { MiddlewareHandler } from "hono";
import { DateTime, RecordId, type Surreal } from "surrealdb";
import { applySystemFixtureSchema, startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { ensureSystemSchema } from "../db/system-schema";
import type { AppBindings } from "../hono-types";
import { createPaddleWebhookRoutes } from "../routes/paddle-webhook";
import type { PaddleEnvironment } from "./paddle-api";
import { createPaddleEventStore } from "./paddle-store";

const legacyRoot = process.env.PADDLE_LEGACY_CHECKOUT_BASE_DIR;
const local = test.skipIf(!legacyRoot);
const namespace = `paddle_legacy_rollback_${crypto.randomUUID().replaceAll("-", "")}`;
const customer = "ctm_0123456789abcdefghijklmnop";
const price = "pri_0123456789abcdefghijklmnop";
const plan = "team_usd_monthly";
const email = "paddle-checkout-rollback@example.test";
const secret = "fixture-legacy-rollback-signature";
const noAlert = async () => {};
const caughtByNewVersion = createPaddleWebhookRoutes({
  environment: "sandbox", secret,
  persist: createPaddleEventStore(async () => db, {
    alert: noAlert, alertPendingClaim: noAlert, alertDuplicate: noAlert, alertAdjustment: noAlert, alertChargeback: noAlert,
  }),
  requestBillingCountry: () => {},
});
let fork: ReturnType<typeof startMemorySurrealFork> | undefined;
let db: Surreal;
let installedVersion: number;
let legacySchema: typeof ensureSystemSchema;
let legacyOrder: typeof import("./paddle-checkout");
let legacyRoutes: typeof import("../routes/paddle-checkout");
let legacyWebhook: typeof import("../routes/paddle-webhook");
let legacyStore: typeof import("./paddle-store");

const migrationSession = {
  use: (scope: { namespace: string; database: string }) => db.use(scope),
  query: (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect(),
};
const systemVersion = async () => (await db.query<[{ version: number }[]]>(
  "SELECT version FROM _system_schema_version:current;",
).collect())[0][0]?.version;

beforeAll(async () => {
  if (!legacyRoot) return;
  const binary = process.env.SURREAL_BINARY;
  if (!binary) throw new Error("rollback fixture requires the pinned company SurrealDB binary");
  const load = (file: string) => import(pathToFileURL(resolve(legacyRoot, "server/src", file)).href);
  legacySchema = (await load("db/system-schema.ts")).ensureSystemSchema;
  legacyOrder = await load("billing/paddle-checkout.ts");
  legacyRoutes = await load("routes/paddle-checkout.ts");
  legacyWebhook = await load("routes/paddle-webhook.ts");
  legacyStore = await load("billing/paddle-store.ts");

  fork = startMemorySurrealFork(binary, { allowAll: true });
  await fork.ready();
  db = await fork.connect({ namespace, database: "_system" });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect();
  expect(await legacySchema(migrationSession, { namespace })).toMatchObject({ fromVersion: 0, toVersion: 101 });
  expect(await systemVersion()).toBe(101);
  await seedQuotaPlans({ namespace, getDbSession: async () => migrationSession });
  await db.query(`
    FOR $environment IN ["sandbox", "production"] {
      CREATE ONLY type::record("paddle_hosted_product_price", [$environment, $price])
        SET price_code = $plan, product_revision = product_plan_revision:hosted_team_v1;
    };
  `, { price, plan }).collect();
  const upgrade = await ensureSystemSchema(migrationSession, { namespace });
  expect(upgrade.fromVersion).toBe(101);
  expect(upgrade.appliedVersions[0]).toBe(102);
  expect(upgrade.toVersion).toBeGreaterThanOrEqual(102);
  installedVersion = upgrade.toVersion;
  expect(await systemVersion()).toBe(installedVersion);
}, 30_000);

afterAll(async () => { await fork?.close(); });

async function workspaceCase(slug: string) {
  const workspace = new RecordId("workspace", slug);
  const account = new RecordId("billing_account", slug);
  const subject = `rollback-owner:${slug}`;
  const database = `ws_${slug}`;
  await db.query(`
    CREATE ONLY $workspace SET db_name = $database, owner_subject = $subject, slug = $slug, name = $slug, status = "active";
    CREATE ONLY $account SET account_key = $slug, name = $slug, kind = "team", status = "active";
    CREATE billing_account_member SET billing_account = $account, subject = $subject, role = "owner", status = "active";
    CREATE user_workspace_index SET workspace = $workspace, subject = $subject, email = $email, db_name = $database, role = "admin";
  `, { slug, workspace, account, subject, database, email }).collect();
  return { slug, workspace, account, subject };
}

type Target = Awaited<ReturnType<typeof workspaceCase>>;

function oldCheckout(target: Target, environment: PaddleEnvironment) {
  const requireUser = (): MiddlewareHandler<AppBindings> => async (c, next) => {
    c.set("user", { subject: target.subject, email, rawToken: "synthetic", raw: { email_verified: true } });
    await next();
  };
  const route = legacyRoutes.createPaddleCheckoutRoutes(legacyOrder.createPaddleCheckoutService({
    environment, enabled: true, getDb: async () => db,
    resolveCustomer: async (actual) => { expect(actual).toBe(email); return customer; },
  }), requireUser);
  const path = `/api/workspaces/${target.slug}/billing/checkout`;
  return { status: () => route.request(path), issue: () => route.request(path, { method: "POST" }) };
}

async function issuedToken(route: ReturnType<typeof oldCheckout>) {
  const response = await route.issue();
  expect(response.status).toBe(201);
  const { checkoutUrl } = await response.json() as { checkoutUrl: string };
  const hash = new URLSearchParams(new URL(checkoutUrl).hash.slice(1));
  const token = hash.get("workspace_checkout");
  if (!token) throw new Error("old checkout did not return a workspace claim");
  return token;
}

const at = (milliseconds: number) => new Date(milliseconds).toISOString();

async function sendOldPayment(
  route: ReturnType<typeof createPaddleWebhookRoutes>, slug: string, token: string,
  capture: number, notify = capture, pauseAfterSubscription?: () => Promise<void>,
) {
  const transactionId = "txn_" + createHash("sha256").update(slug).digest("hex").slice(0, 26);
  const subscriptionId = "sub_" + createHash("sha256").update("sub:" + slug).digest("hex").slice(0, 26);
  const items = [{ quantity: 3, recurring: true, price: {
    id: price, type: "standard", custom_data: { plan_code: plan },
    billing_cycle: { interval: "month", frequency: 1 }, unit_price: { amount: "4900", currency_code: "USD" },
    tax_mode: "external",
  } }];
  const custom_data = { plan_code: plan, workspace_claim_token: token };
  const deliver = async (type: string, suffix: string, time: number, data: unknown) => {
    const body = JSON.stringify({ event_id: `evt_rollback_${slug}_${suffix}`, event_type: type,
      occurred_at: at(time), notification_id: `ntf_rollback_${slug}_${suffix}`, data });
    const unix = Math.floor(Date.now() / 1_000);
    const digest = createHmac("sha256", secret).update(`${unix}:${body}`).digest("hex");
    expect((await route.request("/api/billing/paddle/webhook", { method: "POST", body,
      headers: { "Paddle-Signature": `ts=${unix};h1=${digest}`, "Content-Type": "application/json" },
    })).status).toBe(200);
  };
  await deliver("subscription.created", "sub", notify, {
    id: subscriptionId, transaction_id: transactionId, status: "active", customer_id: customer,
    currency_code: "USD", items, custom_data,
    current_billing_period: { starts_at: at(capture), ends_at: at(capture + 30 * 86_400_000) },
  });
  await pauseAfterSubscription?.();
  await deliver("transaction.completed", "txn", notify + 1, {
    id: transactionId, status: "completed", origin: "web", collection_mode: "automatic", customer_id: customer,
    subscription_id: subscriptionId, currency_code: "USD", items, custom_data,
    payments: [{ status: "captured", captured_at: at(capture) }],
    details: { totals: { currency_code: "USD", subtotal: "14700", tax: "1305", total: "16005",
      grand_total: "16005", discount: "0", credit: "0", balance: "0" } },
  });
  return subscriptionId;
}

async function providerSeats(workspace: RecordId<"workspace">) {
  return (await db.query<[unknown[]]>(
    'SELECT seat_quantity FROM quota_subscription_item WHERE active_workspace = $workspace AND subscription.source = "provider";',
    { workspace },
  ).collect())[0];
}

function oldWebhookRoute(environment: PaddleEnvironment) {
  const persist = legacyStore.createPaddleEventStore(async () => db, {
    liveAutoProvision: environment === "production" ? "on" : "off",
    alert: noAlert, alertPendingClaim: noAlert, alertAdjustment: noAlert, alertChargeback: noAlert,
  });
  return legacyWebhook.createPaddleWebhookRoutes({ environment, secret,
    persist,
    requestBillingCountry: () => {},
  });
}

local("回退结构兼容：旧后端就绪与正常启动均不回写 102，两个唯一索引只在新表", async () => {
  for (const readinessOnly of [true, false]) {
    // toVersion 表示这个可执行文件携带的最新迁移；数据库的已部署版本仍是 102。
    expect(await legacySchema(migrationSession, { namespace, readinessOnly })).toEqual({
      fromVersion: installedVersion, toVersion: 101, appliedVersions: [],
    });
    expect(await systemVersion()).toBe(installedVersion);
  }
  const [slot, attempt, subscription] = await db.query<[
    { indexes: Record<string, string> }, { indexes: Record<string, string> }, { fields: Record<string, string> },
  ]>(`
    INFO FOR TABLE paddle_checkout_slot;
    INFO FOR TABLE paddle_checkout_attempt;
    INFO FOR TABLE billing_subscription;
  `).collect();
  expect(slot.indexes.paddle_checkout_slot_workspace).toContain("FIELDS workspace UNIQUE");
  expect(attempt.indexes.paddle_checkout_attempt_transaction).toContain("FIELDS transaction_key UNIQUE");
  expect(subscription.fields.auto_review_reason).not.toContain("duplicate_active_subscription");
  expect(subscription.fields.auto_review_reason).toContain("product_mapping_missing");
});

for (const environment of ["sandbox", "production"] as const) {
  local(`开关未开启的回退：旧后端在 102 正常签发并认领一笔普通订单（${environment} 合成通知）`, async () => {
    const target = await workspaceCase(`rollback_normal_${environment}`);
    // New columns/indexes are real; even an empty historical slot for this workspace does not affect old issuance.
    await db.query(`CREATE ONLY type::record("paddle_checkout_slot", record::id($workspace)) SET workspace = $workspace;`,
      target).collect();
    const checkout = oldCheckout(target, environment);
    expect(await (await checkout.status()).json()).toMatchObject({ available: true });
    const token = await issuedToken(checkout);
    const id = legacyOrder.paddleCheckoutClaimId(token);
    expect((await db.query("SELECT checkout_attempt, consumed_by FROM ONLY $id;", { id }).collect())[0]).toEqual({});
    await Bun.sleep(8);
    const sub = await sendOldPayment(oldWebhookRoute(environment), target.slug, token, Date.now() - 2);
    expect(await providerSeats(target.workspace)).toEqual([{ seat_quantity: 3 }]);
    const [snapshot] = await db.query("SELECT quota_state FROM ONLY $id;", {
      id: new RecordId("billing_subscription", [environment, sub]),
    }).collect();
    expect(snapshot).toEqual({ quota_state: "claimed" });
  }, 15_000);
}

local("旧版结账原语义：重复签发语句保留原期限，归属不符或已消费时拒绝", async () => {
  const target = await workspaceCase("rollback_old_replay");
  const queries = spyOn(db, "query");
  const issued = await (async () => {
    try {
      expect((await oldCheckout(target, "sandbox").issue()).status).toBe(201);
      const entry = queries.mock.calls.find(([query]) => String(query).includes("DELETE paddle_checkout_claim"));
      if (!entry) throw new Error("missing statement from the checked-out legacy issuer");
      return { sql: String(entry[0]), bindings: entry[1] };
    } finally { queries.mockRestore(); }
  })();
  const claims = async () => (await db.query(
    "SELECT id, issued_at, expires_at FROM paddle_checkout_claim WHERE workspace = $workspace;", target,
  ).collect())[0];
  const before = await claims();
  expect(before).toHaveLength(1);
  await db.query(issued.sql, issued.bindings).collect();
  expect(await claims()).toEqual(before);
  await expect(db.query(issued.sql, { ...issued.bindings, customer: "ctm_other" }).collect()).rejects.toThrow("checkout-claim-mismatch");
  await db.query("UPDATE paddle_checkout_claim SET consumed_at = time::now() WHERE workspace = $workspace;", target).collect();
  await expect(db.query(issued.sql, issued.bindings).collect()).rejects.toThrow("checkout-claim-mismatch");
});

local("切换兼容：旧代码签发、逾期才送达；新代码按有效期内的付款时刻认领", async () => {
  const target = await workspaceCase("upgrade_legacy_late");
  const token = await issuedToken(oldCheckout(target, "sandbox"));
  const time = Date.now() - 100;
  await db.query("UPDATE $claim SET issued_at = $issued, expires_at = $expires;", {
    claim: legacyOrder.paddleCheckoutClaimId(token), issued: new DateTime(at(time - 120_000)),
    expires: new DateTime(at(time - 10_000)),
  }).collect();
  const sub = await sendOldPayment(caughtByNewVersion, target.slug, token, time - 30_000, time,
    async () => { expect(await providerSeats(target.workspace)).toEqual([]); });
  expect(await providerSeats(target.workspace)).toEqual([{ seat_quantity: 3 }]);
  expect((await db.query("SELECT quota_state FROM ONLY $id;", {
    id: new RecordId("billing_subscription", ["sandbox", sub]),
  }).collect())[0]).toEqual({ quota_state: "claimed" });
}, 15_000);


local("回退禁区：旧签发仍会删除同工作区已经本地到期的领取，迟到的原付款只能人工核对", async () => {
  const target = await workspaceCase("rollback_legacy_claim_removed");
  const route = oldCheckout(target, "sandbox");
  const firstToken = await issuedToken(route);
  const time = Date.now() - 100;
  const previousClaim = legacyOrder.paddleCheckoutClaimId(firstToken);
  await db.query("UPDATE $claim SET issued_at = $issued, expires_at = $expires;", {
    claim: previousClaim, issued: new DateTime(at(time - 120_000)),
    expires: new DateTime(at(time - 10_000)),
  }).collect();
  // The provider captured the old payment in time, but no payment notice has reached the application.
  // A second legacy issuance alone is enough to delete the first claim; no second payment is simulated.
  const laterToken = await issuedToken(route);
  expect(laterToken === firstToken).toBe(false);
  const [original, remaining] = await db.query<[unknown, RecordId[]]>(`
    SELECT * FROM ONLY $previousClaim;
    SELECT VALUE id FROM paddle_checkout_claim WHERE workspace = $workspace;
  `, { previousClaim, workspace: target.workspace }).collect();
  expect(original).toBeUndefined();
  expect(remaining).toEqual([legacyOrder.paddleCheckoutClaimId(laterToken)]);
  const sub = await sendOldPayment(caughtByNewVersion, target.slug, firstToken, time - 30_000, time);
  expect(await providerSeats(target.workspace)).toEqual([]);
  expect((await db.query("SELECT quota_state FROM ONLY $id;", {
    id: new RecordId("billing_subscription", ["sandbox", sub]),
  }).collect())[0]).toEqual({ quota_state: "pending_claim" });
}, 15_000);


local("102 中途实际断开连接：版本仍为 101，旧投影不切换，重连补完并确认两个唯一索引在线", async () => {
  if (!fork) throw new Error("missing rollback fork");
  const interruptedNamespace = namespace + "_restart";
  await db.query(`DEFINE NAMESPACE ${interruptedNamespace};`).collect();
  const first = await fork.connect({ namespace: interruptedNamespace, database: "_system" });
  await first.query("DEFINE DATABASE IF NOT EXISTS _system;").collect();
  await applySystemFixtureSchema(first, { throughVersion: 101 });
  await first.query("UPSERT _system_schema_version:current CONTENT { version: 101, applied_at: time::now() };").collect();
  const query = async (sql: string, params?: Record<string, unknown>) => {
    if (sql.startsWith("INFO FOR INDEX paddle_checkout_slot_workspace")) {
      await first.close();
      throw new Error("fixture transport closed after the first committed index");
    }
    return first.query(sql, params).collect();
  };
  await expect(ensureSystemSchema({ use: scope => first.use(scope), query }, { namespace: interruptedNamespace }))
    .rejects.toThrow("fixture transport closed");
  const renewed = await fork.connect({ namespace: interruptedNamespace, database: "_system" });
  const adapter = { use: (scope: { namespace: string; database: string }) => renewed.use(scope),
    query: (sql: string, params?: Record<string, unknown>) => renewed.query(sql, params).collect() };
  const [partial] = await renewed.query<[{ functions: Record<string, string> }]>("INFO FOR DB;").collect();
  expect(partial.functions.project_paddle_webhook_quota).not.toContain("redeem_paddle_checkout_claim_v102");
  await expect(ensureSystemSchema(adapter, { namespace: interruptedNamespace, readinessOnly: true }))
    .rejects.toThrow("System schema is not ready (version 101)");
  expect(await ensureSystemSchema(adapter, { namespace: interruptedNamespace })).toEqual({
    fromVersion: 101, toVersion: 111, appliedVersions: [102, 103, 104, 105, 106, 107, 108, 109, 110, 111],
  });
  const [slot, attempt, published] = await renewed.query<[
    { building: { status: string } }, { building: { status: string } }, { functions: Record<string, string> },
  ]>(`
    INFO FOR INDEX paddle_checkout_slot_workspace ON TABLE paddle_checkout_slot;
    INFO FOR INDEX paddle_checkout_attempt_transaction ON TABLE paddle_checkout_attempt;
    INFO FOR DB;
  `).collect();
  expect(slot.building.status).toBe("ready");
  expect(attempt.building.status).toBe("ready");
  expect(published.functions.project_paddle_webhook_quota).toContain("redeem_paddle_checkout_claim_v102");
}, 30_000);
