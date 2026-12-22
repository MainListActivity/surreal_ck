import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { DateTime, RecordId, type Surreal } from "surrealdb";
import { applySystemFixtureSchema, startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { createPaddleCheckoutRoutes } from "../routes/paddle-checkout";
import { createPaddleWebhookRoutes } from "../routes/paddle-webhook";
import { createPaddleCheckoutService, paddleCheckoutClaimId } from "./paddle-checkout";
import { createPaddleEventStore } from "./paddle-store";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const local = test.skipIf(!enabled);
const namespace = `paddle_direct_${crypto.randomUUID().replaceAll("-", "")}`;
const scope = { namespace, database: "_system" };
const checkoutSecret = "sample-direct-checkout-webhook";
const fixtureCustomer = "ctm_0123456789abcdefghijklmnop";
const fixtureEmail = "paddle-single-checkout@example.test";
const fixturePlan = "team_usd_monthly" as const;
const fixturePrice = "pri_0123456789abcdefghijklmnop";
const selected = { planCode: fixturePlan, seats: 3 };
let fixture: ReturnType<typeof startMemorySurrealFork>;
let primary: Surreal;
let secondary: Surreal;

beforeAll(async () => {
  if (!enabled) return;
  const binary = process.env.SURREAL_BINARY;
  if (!binary) throw new Error("single checkout requires the pinned company SurrealDB binary");
  fixture = startMemorySurrealFork(binary, { allowAll: true });
  await fixture.ready();
  // Namespace/database are unique and pre-created before individual test connections use them.
  const root = await fixture.connect({ namespace, database: "_system" });
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS _system;`).collect();
  await applySystemFixtureSchema(root);
  await seedQuotaPlans({ namespace, getDbSession: async () => ({
    query: (query, params) => root.query(query, params).collect(),
  }) });
  await root.query(`
    CREATE ONLY type::record("paddle_hosted_product_price", ["sandbox", $price]) SET
      price_code = $plan, product_revision = product_plan_revision:hosted_team_v1;
    CREATE ONLY type::record("paddle_hosted_product_price", ["production", $price]) SET
      price_code = $plan, product_revision = product_plan_revision:hosted_team_v1;
  `, { plan: fixturePlan, price: fixturePrice }).collect();
  primary = await fixture.connect(scope);
  secondary = await fixture.connect(scope);
}, 30_000);

afterAll(async () => { if (enabled) await fixture?.close(); });

async function workspaceCase(key: string, expiredTrial = false) {
  const workspace = new RecordId("workspace", key);
  const account = new RecordId("billing_account", key);
  const subject = `fixture-owner:${key}`;
  const database = `ws_${key}`;
  await primary.query(`
    CREATE ONLY $workspace CONTENT { db_name: $database, owner_subject: $subject, slug: $key, name: $key, status: "active" };
    CREATE ONLY $account CONTENT { account_key: "personal:" + $subject, name: $key, kind: "personal", status: "active" };
    CREATE billing_account_member SET billing_account = $account, subject = $subject, role = "owner", status = "active";
    CREATE user_workspace_index SET workspace = $workspace, subject = $subject, email = $email, db_name = $database, role = "admin";
    IF $expiredTrial {
      LET $trial = CREATE ONLY quota_subscription SET
        billing_account = $account, source = "manual", status = "expired", revision = 1,
        trial_start = time::now() - 8d, trial_end = time::now() - 1d, correlation_id = "fixture";
      CREATE quota_subscription_item SET subscription = $trial.id, workspace = $workspace, status = "ended",
        plan_revision = quota_plan_revision:trial_v4, effective_from = time::now() - 8d, effective_until = time::now() - 1d,
        revision = 1, correlation_id = "fixture";
    };
  `, { key, workspace, account, subject, database, email: fixtureEmail, expiredTrial }).collect();
  return { key, workspace, account, subject };
}
type Target = Awaited<ReturnType<typeof workspaceCase>>;

type FakeCheckout = {
  id: string;
  origin: "api";
  status: "draft" | "ready" | "paid" | "completed" | "canceled";
  customer_id: string;
  custom_data: { workspace_checkout_intent: string };
  items: { price: { id: string }; quantity: number }[];
  checkout: { url: string };
  subscription_id: string | null;
  payments: { status: string }[];
};
function fakePaddle() {
  const records = new Map<string, FakeCheckout>();
  const calls: { operation: string; id: string }[] = [];
  const scenarios = { loseCreateResponse: false, hideReadback: false };
  const provider = {
    async create(input: { intent: string; customer: string; price: string; seats: number }) {
      const id = "txn_" + String(records.size + 1).padStart(26, "0");
      calls.push({ operation: "create", id });
      const row: FakeCheckout = {
        id, origin: "api", status: "draft", customer_id: input.customer,
        custom_data: { workspace_checkout_intent: input.intent },
        items: [{ price: { id: input.price }, quantity: input.seats }],
        checkout: { url: `https://www.maplayer.top/pricing/?_ptxn=${id}` },
        subscription_id: null, payments: [],
      };
      records.set(id, row);
      if (scenarios.loseCreateResponse) throw new Error("fixture provider did not deliver the response");
      return row;
    },
    async get(id: string) { calls.push({ operation: "get", id }); return records.get(id); },
    async find(input: { intent: string; customer: string }) {
      calls.push({ operation: "find", id: input.intent });
      return scenarios.hideReadback ? [] : [...records.values()].filter(row =>
        row.customer_id === input.customer && row.custom_data.workspace_checkout_intent === input.intent);
    },
    async cancel(id: string) {
      calls.push({ operation: "cancel", id });
      const old = records.get(id);
      if (!old || (old.status !== "draft" && old.status !== "ready")) throw new Error("fixture transaction cannot be canceled");
      old.status = "canceled";
      return old;
    },
  };
  return { provider, calls, records, scenarios };
}

function checkout(target: Target, remote: ReturnType<typeof fakePaddle>, db = primary) {
  const user = (): MiddlewareHandler<AppBindings> => async (c, next) => {
    c.set("user", { subject: target.subject, email: fixtureEmail, rawToken: "fixture", raw: { email_verified: true } });
    await next();
  };
  // The legacy service ignores provider. A fixture fake ensures the new path will never call real Paddle.
  const deps = { environment: "sandbox" as const, enabled: true, getDb: async () => db,
    resolveCustomer: async () => fixtureCustomer, provider: remote.provider };
  const route = createPaddleCheckoutRoutes(createPaddleCheckoutService(deps), user).onError(handleError);
  const path = `/api/workspaces/${target.key}/billing/checkout`;
  return { get: () => route.request(path), open: (selection = selected) => route.request(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(selection),
  }) };
}

async function legacyClaim(target: Target, issued: number, expires: number) {
  const token = randomBytes(32).toString("base64url");
  await primary.query(`
    CREATE ONLY $id SET workspace = $workspace, billing_account = $account, subject = $subject,
      customer_id = $customer, environment = "sandbox", issued_at = $issued, expires_at = $expires;
  `, { id: paddleCheckoutClaimId(token), ...target, customer: fixtureCustomer,
    issued: new DateTime(new Date(issued).toISOString()), expires: new DateTime(new Date(expires).toISOString()),
  }).collect();
  return token;
}

function billingFixture() {
  const alerts: OpsAlert[] = [];
  const capture = async (alert: OpsAlert) => { alerts.push(alert); };
  const route = createPaddleWebhookRoutes({ environment: "sandbox", secret: checkoutSecret,
    persist: createPaddleEventStore(async () => primary, {
      alert: capture, alertPendingClaim: capture, alertAdjustment: async () => {}, alertChargeback: async () => {},
    }),
  }).onError(handleError);
  const deliver = async (event_id: string, event_type: string, milliseconds: number, data: Record<string, unknown>) => {
    const body = JSON.stringify({ event_id, event_type, occurred_at: new Date(milliseconds).toISOString(), notification_id: `ntf_${event_id}`, data });
    const unix = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", checkoutSecret).update(`${unix}:${body}`).digest("hex");
    const response = await route.request("/api/billing/paddle/webhook", { method: "POST", body,
      headers: { "Paddle-Signature": `ts=${unix};h1=${digest}`, "Content-Type": "application/json" } });
    expect(response.status).toBe(200);
  };
  const subscription = (id: string, status: string, when: number, token?: string) => ({
    id, status, customer_id: fixtureCustomer, currency_code: "USD",
    current_billing_period: { starts_at: new Date(when - 60_000).toISOString(), ends_at: new Date(when + 30 * 86_400_000).toISOString() },
    items: [{ quantity: 3, recurring: true, price: { id: fixturePrice, type: "standard", custom_data: { plan_code: fixturePlan },
      billing_cycle: { interval: "month", frequency: 1 } } }],
    custom_data: { plan_code: fixturePlan, workspace_claim_token: token },
  });
  const pay = async (key: string, token: string, when: number, reverseOrder = false) => {
    const one = { ...subscription(`sub_${key}`, "active", when, token), transaction_id: `txn_${key}` };
    const transaction = { id: one.transaction_id, status: "completed", origin: "web", customer_id: fixtureCustomer,
      subscription_id: one.id, currency_code: "USD", items: one.items, custom_data: one.custom_data,
      details: { totals: { total: "16005", grand_total: "16005" } } };
    const part1 = () => deliver(`evt_sub_${key}`, "subscription.created", when, one);
    const part2 = () => deliver(`evt_tx_${key}`, "transaction.completed", when + 1, transaction);
    if (reverseOrder) { await part2(); await part1(); } else { await part1(); await part2(); }
    return one.id;
  };
  return { alerts, deliver, subscription, pay };
}

async function snapshot(id: string) {
  return (await primary.query<[{ quota_state?: string; auto_review_reason?: string; status: string }]>(
    "SELECT * FROM ONLY $id;", { id: new RecordId("billing_subscription", ["sandbox", id]) },
  ).collect())[0];
}
async function paidItems(target: Target) {
  return (await primary.query<[unknown[]]>(
    'SELECT seat_quantity FROM quota_subscription_item WHERE active_workspace = $workspace AND subscription.source = "provider";', target,
  ).collect())[0];
}

local("单工作区直购：两个真实连接同时请求只产生一笔可付交易，重复返回原单", async () => {
  const target = await workspaceCase("single_direct_parallel", true);
  const remote = fakePaddle();
  const replies = await Promise.all([checkout(target, remote).open(), checkout(target, remote, secondary).open()]);
  const payloads = await Promise.all(replies.map(response => response.json() as Promise<{ checkoutUrl?: string; transactionId?: string }>));
  const [legacyClaims] = await primary.query<[unknown[]]>(
    "SELECT id FROM paddle_checkout_claim WHERE workspace = $workspace AND consumed_by = NONE;", target,
  ).collect();
  const sameLink = new Set(payloads.map(response => response.checkoutUrl)).size === 1;
  console.info("[single-checkout-fixture]", { statuses: replies.map(x => x.status), sameLink, legacyClaims: legacyClaims.length, providerCreates: remote.records.size });
  expect(replies.map(response => response.status)).toEqual([201, 201]);
  expect(sameLink).toBe(true);
  expect(payloads[0].transactionId).toBe(payloads[1].transactionId);
  expect(remote.records.size).toBe(1);
  expect(legacyClaims).toHaveLength(1);
}, 15_000);

local("单工作区直购：两个旧页面都已付时只授予一份权益、记录重复订阅且只告警一次", async () => {
  const target = await workspaceCase("single_direct_legacy_twice", true);
  const now = Date.now();
  const oldA = await legacyClaim(target, now - 300_000, now + 600_000);
  const oldB = await legacyClaim(target, now - 300_000, now + 600_000);
  const billing = billingFixture();
  const first = await billing.pay("single_legacy_a", oldA, now - 20_000);
  const second = await billing.pay("single_legacy_b", oldB, now - 10_000, true);
  await billing.pay("single_legacy_b", oldB, now - 10_000, true);
  expect(await snapshot(first)).toMatchObject({ quota_state: "claimed" });
  expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
  expect(await snapshot(second)).toMatchObject({ quota_state: "review_required", auto_review_reason: "duplicate_active_subscription" });
  expect(billing.alerts.filter(alert => alert.key.startsWith("paddle-duplicate-subscription:"))).toHaveLength(1);
}, 15_000);

local("单工作区直购：原有效期内已经付的旧订单通知迟到仍认领，不按处理时钟过期", async () => {
  const target = await workspaceCase("single_direct_delayed_notice", true);
  const now = Date.now();
  const token = await legacyClaim(target, now - 120_000, now - 10_000);
  const billing = billingFixture();
  const sub = await billing.pay("single_late_notice", token, now - 30_000, true);
  expect(await snapshot(sub)).toMatchObject({ quota_state: "claimed" });
  expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
}, 15_000);

local("单工作区直购：原订阅仍欠款即使本地权益结束也不给第二份结账", async () => {
  const target = await workspaceCase("single_direct_past_due", true);
  const now = Date.now();
  const token = await legacyClaim(target, now - 120_000, now + 120_000);
  const billing = billingFixture();
  const sub = await billing.pay("single_outstanding", token, now - 40_000);
  expect(await snapshot(sub)).toMatchObject({ quota_state: "claimed" });
  await billing.deliver("evt_single_past_due", "subscription.updated", now - 20_000, billing.subscription(sub, "past_due", now - 20_000));
  await primary.query(`
    UPDATE quota_subscription_item SET status = "ended", effective_from = time::now() - 2s, effective_until = time::now() - 1s
    WHERE workspace = $workspace AND subscription.source = "provider";
  `, target).collect();
  expect((await snapshot(sub)).status).toBe("past_due");
  const remote = fakePaddle();
  const route = checkout(target, remote);
  expect(await (await route.get()).json()).toMatchObject({ available: false });
  expect((await route.open()).status).toBe(409);
  expect(remote.records.size).toBe(0);
}, 15_000);

local("单工作区直购：Paddle 创建回包丢失时先按已绑定意图核对，不盲发第二个 POST", async () => {
  const target = await workspaceCase("single_direct_lost_response", true);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  remote.scenarios.loseCreateResponse = true;
  remote.scenarios.hideReadback = true;
  const first = await route.open();
  expect(first.status).not.toBe(201);
  expect((await route.open()).status).not.toBe(201);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
  remote.scenarios.hideReadback = false;
  const recovered = await route.open();
  expect(recovered.status).toBe(201);
  expect(await recovered.json()).toMatchObject({ transactionId: [...remote.records.keys()][0] });
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
}, 15_000);
