import { CHECKOUT_LINK_STATUS_PATH } from "@surreal-ck/shared/public-entry";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { MiddlewareHandler } from "hono";
import { DateTime, RecordId, type Surreal } from "surrealdb";
import { applySystemFixtureSchema, startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { listPendingPaddleClaims } from "../ops/legal-billing";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { createPaddleCheckoutRoutes } from "../routes/paddle-checkout";
import { createPaddleWebhookRoutes } from "../routes/paddle-webhook";
import { createWorkspaceBillingRoutes } from "../routes/workspace-billing";
import { createPaddleCheckoutService, paddleCheckoutClaimId } from "./paddle-checkout";
import { readCheckoutPaymentReturn } from "./paddle-checkout-return";
import { checkoutReturnProbeConfig, runCheckoutReturnProbe } from "./paddle-checkout-return-probe";
import { dispatchDuplicateSubscriptionAlerts } from "./paddle-duplicate-subscription-alert";
import { reconcileWorkspaceCheckouts, releaseCheckoutAfterProviderAttestation, reviewLegacyCheckout } from "./paddle-checkout-recovery";
import { PaddleEventWorker } from "./paddle-event-worker";
import { countStalePaidEntitlements, loadRecordedPaddleEventIds, startPaddleReconciliationLoop } from "./paddle-reconciliation";
import { createPaddleEventProcessor, createPaddleEventStore } from "./paddle-store";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const local = test.skipIf(!enabled);
const namespace = `paddle_direct_${crypto.randomUUID().replaceAll("-", "")}`;
const scope = { namespace, database: "_system" };
const checkoutSecret = "sample-direct-checkout-webhook";
const fixtureCustomer = "ctm_0123456789abcdefghijklmnop";
const fixtureEmail = "paddle-single-checkout@example.test";
const fixturePlan = "team_usd_monthly" as const;
const fixturePrice = "pri_0123456789abcdefghijklmnop";
const annualPlan = "team_cny_annual_once" as const;
const annualPrice = "pri_pppppppppppppppppppppppppp";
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
    CREATE ONLY type::record("paddle_hosted_product_price", ["sandbox", "pri_aaaabbbbccccddddeeeeffffgg"]) SET
      price_code = "business_usd_monthly", product_revision = product_plan_revision:hosted_business_v1;
    CREATE ONLY type::record("paddle_hosted_product_price", ["sandbox", $annualPrice]) SET
      price_code = $annualPlan, product_revision = product_plan_revision:hosted_team_v1;
  `, { plan: fixturePlan, price: fixturePrice, annualPlan, annualPrice }).collect();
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
  collection_mode: "automatic";
  status: "draft" | "ready" | "paid" | "completed" | "canceled";
  customer_id: string;
  custom_data: { workspace_checkout_intent: string };
  items: { price: { id: string }; quantity: number }[];
  checkout: { url: string };
  subscription_id: string | null;
  payments: { status: string; captured_at?: string }[];
};
function fakePaddle() {
  const records = new Map<string, FakeCheckout>();
  const calls: { operation: string; id: string }[] = [];
  const scenarios = { loseCreateResponse: false, hideReadback: false, loseCancelWithoutWriting: false, throwReadback: false, duplicateReadback: false };
  const provider = {
    async create(input: { intent: string; customer: string; price: string; seats: number }) {
      const id = "txn_" + crypto.randomUUID().replaceAll("-", "").slice(0, 26);
      calls.push({ operation: "create", id });
      const row: FakeCheckout = {
        id, origin: "api", collection_mode: "automatic", status: "draft", customer_id: input.customer,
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
      if (scenarios.throwReadback) throw new Error("fixture Paddle list failed");
      const match = scenarios.hideReadback ? [] : [...records.values()].filter(row =>
        row.customer_id === input.customer && row.custom_data.workspace_checkout_intent === input.intent);
      return scenarios.duplicateReadback && match[0] ? [...match, match[0]] : match;
    },
    async findLegacy() { return []; },
    async cancel(id: string) {
      calls.push({ operation: "cancel", id });
      if (scenarios.loseCancelWithoutWriting) throw new Error("fixture provider did not deliver cancel");
      const old = records.get(id);
      if (!old || (old.status !== "draft" && old.status !== "ready")) throw new Error("fixture transaction cannot be canceled");
      old.status = "canceled";
      return old;
    },
  };
  return { provider, calls, records, scenarios };
}

function checkout(target: Target, remote: ReturnType<typeof fakePaddle>, db = primary, subject = target.subject) {
  const user = (): MiddlewareHandler<AppBindings> => async (c, next) => {
    c.set("user", { subject, email: fixtureEmail, rawToken: "fixture", raw: { email_verified: true } });
    await next();
  };
  // The legacy service ignores provider. A fixture fake ensures the new path will never call real Paddle.
  const deps = { environment: "sandbox" as const, enabled: true, getDb: async () => db,
    resolveCustomer: async () => fixtureCustomer, provider: remote.provider };
  const route = createPaddleCheckoutRoutes(createPaddleCheckoutService(deps), user).onError(handleError);
  const path = `/api/workspaces/${target.key}/billing/checkout`;
  return { get: () => route.request(path), legacy: () => route.request(path, { method: "POST" }),
    linkStatus: (body: unknown, origin = "https://www.maplayer.top") => route.request(CHECKOUT_LINK_STATUS_PATH, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body),
    }),
    open: (selection: { planCode: string; seats: number } = selected) => route.request(path, {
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

function billingFixture(captureAdjustments = false) {
  const alerts: OpsAlert[] = [];
  const capture = async (alert: OpsAlert) => { alerts.push(alert); };
  const route = createPaddleWebhookRoutes({ environment: "sandbox", secret: checkoutSecret,
    persist: createPaddleEventStore(async () => primary, {
      alert: capture, alertPendingClaim: capture, alertDuplicate: capture, alertAdjustment: captureAdjustments ? capture : async () => {},
      alertChargeback: captureAdjustments ? capture : async () => {},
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
  const pay = async (key: string, token: string, when: number, reverseOrder = false, eventAt = when) => {
    const one = { ...subscription(`sub_${key}`, "active", when, token), transaction_id: `txn_${createHash("sha256").update(key).digest("hex").slice(0, 26)}` };
    const transaction = { id: one.transaction_id, status: "completed", origin: "web", customer_id: fixtureCustomer,
      subscription_id: one.id, currency_code: "USD", items: one.items, custom_data: one.custom_data,
      payments: [{ status: "captured", captured_at: new Date(when).toISOString() }],
      details: { totals: { total: "16005", grand_total: "16005" } } };
    const part1 = () => deliver(`evt_sub_${key}`, "subscription.created", eventAt, one);
    const part2 = () => deliver(`evt_tx_${key}`, "transaction.completed", eventAt + 1, transaction);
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
  // Repeat the same legacy claim as well: a copied legacy URL was reusable at Paddle before fixed transactions.
  const oldB = oldA;
  const billing = billingFixture();
  const first = await billing.pay("single_legacy_a", oldA, now - 20_000);
  const second = await billing.pay("single_legacy_b", oldB, now - 10_000, true);
  await billing.pay("single_legacy_b", oldB, now - 10_000, true);
  expect(await snapshot(first)).toMatchObject({ quota_state: "claimed" });
  expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
  const secondSnapshot = await snapshot(second);
  expect(secondSnapshot).toMatchObject({ quota_state: "review_required" });
  expect(secondSnapshot.auto_review_reason).toBeUndefined();
  const review = await listPendingPaddleClaims(primary, "sandbox", 0);
  expect(review.items).toContainEqual(expect.objectContaining({
    subscriptionId: second, quotaState: "review_required", reviewReason: "duplicate_active_subscription",
  }));
  expect(billing.alerts.filter(alert => alert.key.startsWith("paddle-duplicate-subscription:"))).toHaveLength(1);
  await billing.deliver("evt_primary_legacy_cancel", "subscription.canceled", now - 1_000,
    billing.subscription(first, "canceled", now - 1_000));
  expect((await checkout(target, fakePaddle()).open()).status).toBe(409);
}, 15_000);

local("单工作区直购：原有效期内已经付的旧订单通知迟到仍认领，不按处理时钟过期", async () => {
  const target = await workspaceCase("single_direct_delayed_notice", true);
  const now = Date.now();
  const token = await legacyClaim(target, now - 120_000, now - 10_000);
  const billing = billingFixture();
  const sub = await billing.pay("single_late_notice", token, now - 30_000, true, now);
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

async function issuedOrder(reply: Response) {
  expect(reply.status).toBe(201);
  return await reply.json() as { checkoutUrl: string; transactionId: string };
}

local("单工作区直购：换席位先独立读回旧交易已取消，然后才创建新交易；旧入口无权开第三单", async () => {
  const target = await workspaceCase("singledirectseatschange", true);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  const a = await issuedOrder(await route.open());
  const readProof = (link: string, transactionId: string) => ({
    slug: target.key, reference: new URLSearchParams(new URL(link).hash.slice(1)).get("workspace_checkout_ref"), transactionId,
  });
  const previous = readProof(a.checkoutUrl, a.transactionId);
  expect(await (await route.linkStatus(previous)).json()).toEqual({ replaced: false });
  const b = await issuedOrder(await route.open({ ...selected, seats: 4 }));
  const replaced = await route.linkStatus(previous);
  expect(replaced.headers.get("cache-control")).toBe("no-store");
  expect(await replaced.json()).toEqual({ replaced: true });
  const other = await workspaceCase("singledirectothercheckoutowner", true);
  for (const mismatch of [
    readProof(b.checkoutUrl, b.transactionId),
    { ...previous, slug: other.key },
    { ...previous, reference: "0".repeat(64) },
    { ...previous, transactionId: b.transactionId },
  ]) {
    expect(await (await route.linkStatus(mismatch)).json()).toEqual({ replaced: false });
  }
  expect((await route.linkStatus(previous, "https://untrusted.example")).status).toBe(403);
  expect(a.transactionId).not.toBe(b.transactionId);
  expect(remote.records.get(a.transactionId)?.status).toBe("canceled");
  expect(remote.records.get(b.transactionId)?.items[0]?.quantity).toBe(4);
  expect(remote.calls.findIndex(call => call.operation === "cancel" && call.id === a.transactionId)).toBeLessThan(
    remote.calls.findIndex(call => call.operation === "create" && call.id === b.transactionId),
  );
  expect((await route.legacy()).status).toBe(400);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(2);
}, 15_000);

local("单工作区直购：取消回包不明不能重放；独立读回仍可付款时严禁再开，已取消且无款才重来", async () => {
  const target = await workspaceCase("single_direct_cancel_uncertain", true);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  const a = await issuedOrder(await route.open());
  const old = remote.records.get(a.transactionId)!;
  await primary.query("UPDATE paddle_checkout_attempt SET expires_at = time::now() - 1s WHERE workspace = $workspace;", target).collect();
  remote.scenarios.loseCancelWithoutWriting = true;
  expect((await route.open()).status).toBe(409);
  expect((await route.open()).status).toBe(409);
  expect(old.status).toBe("draft");
  expect(remote.calls.filter(call => call.operation === "cancel")).toHaveLength(1);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
  old.status = "canceled"; // Receiver-origin readback, with no payment/subscription.
  const b = await issuedOrder(await route.open());
  expect(b.transactionId).not.toBe(a.transactionId);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(2);
}, 15_000);

local("单工作区直购：已付但通知迟到时，过期或换席请求都不会打开第二笔交易", async () => {
  const target = await workspaceCase("single_direct_paid_no_callback", true);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  const a = await issuedOrder(await route.open());
  const order = remote.records.get(a.transactionId)!;
  order.status = "completed";
  order.payments = [{ status: "captured", captured_at: new Date().toISOString() }];
  await primary.query("UPDATE paddle_checkout_attempt SET expires_at = time::now() - 1s WHERE workspace = $workspace;", target).collect();
  const b = await route.open({ ...selected, seats: 4 });
  expect(b.status).toBe(409);
  expect(await b.json()).toMatchObject({ error: { code: "paddle-checkout-already-paid" } });
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
  expect(remote.calls.filter(call => call.operation === "cancel")).toHaveLength(0);
}, 15_000);

local("付款返回只认同一工作区、同一个付款人的准确 API 交易；非关联 API、未实扣或错客户不报已收款", async () => {
  const target = await workspaceCase("single_direct_return", true);
  const foreign = await workspaceCase("single_direct_return_foreign", true);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  const payload = await issuedOrder(await route.open());
  const row = remote.records.get(payload.transactionId)!;
  const [claim] = await primary.query<[{ issued_at: DateTime }]>("SELECT issued_at FROM ONLY paddle_checkout_claim WHERE workspace = $workspace LIMIT 1;", target).collect();
  const created = claim.issued_at.toDate().getTime() + 1_000;
  const now = created + 2_000;
  let providerFetches = 0;
  const providerRead = () => {
    providerFetches += 1;
    return Promise.resolve(Response.json({ data: { ...row, created_at: new Date(created).toISOString() } }));
  };
  const input = {
    system: primary, workspace: target.workspace, subject: target.subject, environment: "sandbox" as const,
    apiKey: "fixture-read", reference: new URLSearchParams(new URL(payload.checkoutUrl).hash.slice(1)).get("workspace_checkout_ref")!,
    transaction: row.id, signal: new AbortController().signal,
  };
  const read = (overrides = {}) => readCheckoutPaymentReturn({ ...input, ...overrides }, providerRead, () => now);
  expect(await read({ workspace: foreign.workspace })).toEqual({ kind: "none" });
  expect(await read({ subject: foreign.subject })).toEqual({ kind: "none" });
  expect(await read({ transaction: "txn_aaaabbbbccccddddeeeeffffgg" })).toEqual({ kind: "none" });
  expect(providerFetches).toBe(0);
  row.status = "completed";
  expect(await read()).toEqual({ kind: "checking" });
  row.payments = [{ status: "captured", captured_at: new Date(created + 1_000).toISOString() }];
  expect(await read()).toMatchObject({ kind: "received", orderId: row.id });
  row.customer_id = "ctm_aaaabbbbccccddddeeeeffffgg";
  expect(await read()).toEqual({ kind: "none" });
  row.customer_id = fixtureCustomer;
  row.custom_data.workspace_checkout_intent = crypto.randomUUID();
  expect(await read()).toEqual({ kind: "none" });
  const legacy = await legacyClaim(target, Date.now() - 2_000, Date.now() + 60_000);
  expect(await read({ reference: String(paddleCheckoutClaimId(legacy)?.id) })).toEqual({ kind: "none" });
}, 15_000);

local("单工作区直购：未绑定的 API 付款不得认领；同一服务端交易验签实扣后只开通一次", async () => {
  const target = await workspaceCase("single_direct_verified_fulfillment", true);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  const payload = await issuedOrder(await route.open());
  const row = remote.records.get(payload.transactionId)!;
  const billing = billingFixture();
  const txWhen = Date.now() - 500;
  const [claim] = await primary.query<[{ issued_at: DateTime }]>("SELECT issued_at FROM ONLY paddle_checkout_claim WHERE workspace = $workspace LIMIT 1;", target).collect();
  const when = Math.max(txWhen, claim.issued_at.toDate().getTime() + 100);
  await Bun.sleep(Math.max(0, when - Date.now() + 10));
  const sub = billing.subscription("sub_single_owned_api", "active", when);
  const unknown = { ...sub, id: "sub_single_unowned_api", transaction_id: "txn_aaaabbbbccccddddeeeeffffgg" };
  const owned = { ...sub, transaction_id: row.id };
  const webhookTransaction = (subscriptionId: string, txnId: string, token?: string) => ({
    ...row, id: txnId, status: "completed", subscription_id: subscriptionId,
    currency_code: "USD", items: sub.items,
    custom_data: { ...row.custom_data, plan_code: fixturePlan, workspace_claim_token: token },
    payments: [{ status: "captured", captured_at: new Date(when).toISOString() }],
    details: { totals: { total: "16005", grand_total: "16005" } },
  });
  const legacy = await legacyClaim(target, when - 2_000, when + 60_000);
  await billing.deliver("evt_unknown_api_tx", "transaction.completed", when + 1, webhookTransaction(unknown.id, unknown.transaction_id, legacy));
  await billing.deliver("evt_unknown_api_sub", "subscription.created", when, unknown);
  expect(await snapshot(unknown.id)).toMatchObject({ quota_state: "pending_claim" });
  expect(await paidItems(target)).toHaveLength(0);
  await billing.deliver("evt_owned_api_tx", "transaction.completed", when + 1, webhookTransaction(owned.id, owned.transaction_id));
  await billing.deliver("evt_owned_api_sub", "subscription.created", when, owned);
  await billing.deliver("evt_owned_api_tx", "transaction.completed", when + 1, webhookTransaction(owned.id, owned.transaction_id));
  expect(await snapshot(owned.id)).toMatchObject({ quota_state: "claimed" });
  expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
  expect(billing.alerts.filter(alert => alert.key.startsWith("paddle-duplicate-subscription:"))).toHaveLength(0);
}, 15_000);

const recoveryWebhookUrl = "https://billing-recovery.example.test/api/billing/paddle/webhook";
const providerId = (prefix: string) => prefix + crypto.randomUUID().replaceAll("-", "").slice(0, 26);
const providerPage = (data: unknown[]) => Response.json({ data, meta: { pagination: { has_more: false } } });

local("首购兜底：两条通知都未送达且 Paddle 投递用尽，启动对账后由真实队列自动开通一次", async () => {
  const target = await workspaceCase("single_first_payment_without_webhook", true);
  const provider = fakePaddle();
  const { transactionId } = await issuedOrder(await checkout(target, provider).open());
  const row = provider.records.get(transactionId)!;
  const attempt = await onlyAttempt(target);
  const clock = Date.now();
  const captured = clock - 43 * 60 * 60_000;
  const at = (time: number) => new Date(time).toISOString();
  // Outstanding real DB row: the purchaser paid on time, but the claim expired 42+ hours ago.
  await primary.query(`
    LET $claim = (SELECT VALUE claim FROM ONLY $id);
    UPDATE ONLY $id SET issued_at = $issued, expires_at = $expires RETURN NONE;
    UPDATE ONLY $claim SET issued_at = $issued, expires_at = $expires RETURN NONE;
  `, { id: attempt.id, issued: new DateTime(at(captured - 60_000)), expires: new DateTime(at(captured + 60_000)) }).collect();
  const starting = billingFixture().subscription(providerId("sub_"), "active", captured);
  const sub = { ...starting, collection_mode: "automatic", scheduled_change: null,
    items: starting.items.map(item => ({ ...item, price: { ...item.price, tax_mode: "external",
      unit_price: { amount: "4900", currency_code: "USD" } } })),
  };
  const setting = providerId("ntfset_");
  const notice = (event_type: string, occurred: number, data: object) => {
    const id = providerId("ntf_");
    return { id, type: event_type, status: "failed", origin: "event", notification_setting_id: setting, payload: {
      event_id: providerId("evt_"), event_type, occurred_at: at(occurred), notification_id: id, data,
    } };
  };
  const transaction = { ...row, status: "completed", subscription_id: sub.id, currency_code: "USD", items: sub.items,
    payments: [{ status: "captured", captured_at: at(captured) }], custom_data: { ...row.custom_data, plan_code: fixturePlan },
    details: { totals: { currency_code: "USD", subtotal: "14700", tax: "1305", total: "16005",
      grand_total: "16005", discount: "0", credit: "0", balance: "0" }, adjusted_totals: null },
  };
  const receipts = [
    notice("transaction.completed", captured + 1, transaction),
    notice("subscription.created", captured, { ...sub, transaction_id: transactionId, collection_mode: "automatic" }),
  ];
  const eventIds = receipts.map(row => row.payload.event_id);
  const fetches: string[] = [];
  const alerts: OpsAlert[] = [];
  const capture = async (entry: OpsAlert) => { alerts.push(entry); };
  const fetcher = async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://sandbox-api.paddle.com");
    expect(init.method).toBe("GET");
    fetches.push(url.pathname.split("/").slice(0, 2).join("/"));
    if (url.pathname === "/notification-settings") return providerPage([{
      id: setting, type: "url", active: true, destination: recoveryWebhookUrl, traffic_source: "platform",
    }]);
    if (url.pathname === "/notifications") {
      expect(url.searchParams.get("notification_setting_id")).toBe(setting);
      return providerPage(receipts);
    }
    if (url.pathname === "/transactions/" + transactionId) {
      return Response.json({ data: { ...transaction, adjustments: [] } });
    }
    if (url.pathname === "/subscriptions/" + sub.id) return Response.json({ data: sub });
    throw new Error("unexpected recovery GET");
  };
  const getDb = async () => primary;
  const inboxState = async () => (await primary.query<[unknown[]]>(
    "SELECT VALUE state FROM billing_event_state WHERE event_id IN $ids;", { ids: eventIds }).collect())[0];
  const worker = new PaddleEventWorker({ getDb, processEvent: createPaddleEventProcessor(getDb, {
    alert: capture, alertPendingClaim: capture, alertDuplicate: capture,
  }), alert: capture });
  expect(await inboxState()).toEqual([]);
  expect(await paidItems(target)).toEqual([]);
  const start = performance.now();
  const config = { environment: "sandbox" as const, apiKey: "fixture-read", webhookSecret: "fixture-webhook",
    recoveryWebhookUrl };
  const deps = { fetcher, now: () => clock,
    loadRecorded: (mode: "sandbox" | "production", ids: readonly string[], signal: AbortSignal) =>
      loadRecordedPaddleEventIds(mode, ids, signal, getDb),
    countStaleEntitlements: (signal: AbortSignal) => countStalePaidEntitlements(signal, getDb),
    alert: capture, failureAlert: capture, onMissing: () => {}, getDb,
  };
  const loop = startPaddleReconciliationLoop(config, deps);
  try {
    const stopAt = performance.now() + 3_000;
    while ((await paidItems(target)).length === 0 && performance.now() < stopAt) {
      await worker.runOnce();
      await Bun.sleep(25);
    }
    console.info("[paddle-first-payment-no-webhook]", {
      elapsedMs: Math.round(performance.now() - start), fetches, seen: await inboxState(),
      entitlementCount: (await paidItems(target)).length, alerts: alerts.map(entry => entry.key),
    });
    expect(fetches).toContain("/notifications");
    expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
    expect(await inboxState()).toEqual(["processed", "processed"]);
    expect(await snapshot(sub.id)).toMatchObject({ quota_state: "claimed" });
  } finally {
    loop?.stop();
  }
}, 15_000);

local("首购快补录：认证返回只为本人固定订单登记；双执行端一分钟只查一次，原通知未送达仍自动开通", async () => {
  const target = await workspaceCase("single_first_payment_return_probe", true);
  const provider = fakePaddle();
  const order = await issuedOrder(await checkout(target, provider).open());
  const row = provider.records.get(order.transactionId)!;
  const attempt = await onlyAttempt(target);
  const captured = Date.now() - 60_000;
  const at = (time: number) => new Date(time).toISOString();
  const issued = captured - 30_000;
  const namespace = scope.namespace;
  const workspaceDbName = "ws_" + target.key;
  await primary.query(`
    LET $claim = SELECT VALUE claim FROM ONLY $id;
    UPDATE ONLY $id SET issued_at = $issued, expires_at = $expires RETURN NONE;
    UPDATE ONLY $claim SET issued_at = $issued, expires_at = $expires RETURN NONE;
  `, { id: attempt.id, issued: new DateTime(at(issued)), expires: new DateTime(at(captured + 1_800_000)) }).collect();
  await primary.query("DEFINE DATABASE " + workspaceDbName + ";").collect();
  const workspaceDb = await fixture.connect({ namespace, database: workspaceDbName });
  await workspaceDb.query("CREATE user:owner SET subject = $subject, is_admin = true, kind = 'human';",
    { subject: target.subject }).collect();

  const subscription = billingFixture().subscription(providerId("sub_"), "active", captured);
  const sub = { ...subscription, collection_mode: "automatic", scheduled_change: null, items: subscription.items.map(item => ({
    ...item, price: { ...item.price, tax_mode: "external", unit_price: { amount: "4900", currency_code: "USD" } },
  })) };
  const payment = { ...row, origin: "api", status: "completed", created_at: at(issued + 100),
    currency_code: "USD", subscription_id: sub.id, items: sub.items,
    custom_data: { ...row.custom_data, plan_code: fixturePlan },
    payments: [{ status: "captured", captured_at: at(captured) }],
    details: { totals: { currency_code: "USD", subtotal: "14700", tax: "1305", total: "16005",
      grand_total: "16005", discount: "0", credit: "0", balance: "0" }, adjusted_totals: null },
  };
  const setting = providerId("ntfset_");
  const notice = (type: string, time: number, data: object) => {
    const id = providerId("ntf_");
    return { id, origin: "event", type, status: "needs_retry", notification_setting_id: setting,
      payload: { event_id: providerId("evt_"), event_type: type, occurred_at: at(time), notification_id: id, data } };
  };
  const originals = [
    notice("transaction.completed", captured + 1, payment),
    notice("subscription.created", captured, { ...sub, transaction_id: order.transactionId }),
  ];
  const options = { PADDLE_ENVIRONMENT: "sandbox" as const, PADDLE_API_KEY: "fixture-read", PADDLE_WEBHOOK_SECRET: "fixture-webhook",
    PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL: recoveryWebhookUrl, PADDLE_FIRST_PAYMENT_RECOVERY_NOTIFICATION_SETTING_ID: setting };
  const caller: () => MiddlewareHandler<AppBindings> = () => async (c, next) => {
    c.set("user", { subject: c.req.header("fixture-payer") ?? target.subject, email: fixtureEmail, rawToken: "fixture", raw: {} });
    await next();
  };
  const probes = { returned: 0, sent: 0, visible: false, actualCapture: false };
  const returnRoute = createWorkspaceBillingRoutes({ config: options, requireUser: caller,
    getDb: async database => database === "_system" ? primary : workspaceDb,
    fetcher: async (url, init) => {
      expect(init?.method).toBe("GET");
      expect(String(url)).toBe("https://sandbox-api.paddle.com/transactions/" + order.transactionId);
      probes.returned++;
      return Response.json({ data: probes.actualCapture ? payment : { ...payment, status: "ready", payments: [] } });
    },
  }).onError(handleError);
  const reference = new URLSearchParams(new URL(order.checkoutUrl).hash.slice(1)).get("workspace_checkout_ref")!;
  const check = (transaction = order.transactionId, subject = target.subject) => {
    const query = new URLSearchParams({ reference, transaction });
    return returnRoute.request("/api/workspaces/" + target.key + "/billing/checkout-return?" + query.toString(),
      { headers: { "fixture-payer": subject } });
  };
  const probeId = new RecordId("paddle_checkout_return_probe", attempt.id.id);
  const job = async () => (await primary.query<[{ next_at: DateTime; tries: number; state: string } | undefined]>(
    "SELECT * FROM ONLY $id;", { id: probeId }).collect())[0];
  expect((await check(order.transactionId, "another-fixture-user")).status).toBe(403);
  expect(await (await check(providerId("txn_"))).json()).toEqual({ kind: "none" });
  expect(probes.returned).toBe(0);
  expect(await (await check()).json()).toEqual({ kind: "checking" });
  expect(await job()).toBeUndefined();
  probes.actualCapture = true;
  for (const response of await Promise.all([check(), check()])) {
    expect(await response.json()).toMatchObject({ kind: "received", orderId: order.transactionId });
  }
  const requested = await job();
  expect(requested).toMatchObject({ state: "watching", tries: 0 });
  expect(requested?.next_at.toDate().getTime()).toBe(captured + 120_000);

  const fetcher = async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://sandbox-api.paddle.com");
    expect(init.method).toBe("GET");
    if (url.pathname === "/notification-settings/" + setting) return Response.json({ data: {
      id: setting, type: "url", active: true, destination: recoveryWebhookUrl, traffic_source: "platform",
    } });
    if (url.pathname === "/notifications") {
      expect(url.searchParams.get("filter")).toBe(order.transactionId);
      expect(url.searchParams.get("notification_setting_id")).toBe(setting);
      probes.sent++;
      return providerPage(probes.visible ? originals : []);
    }
    if (url.pathname === "/transactions/" + order.transactionId) return Response.json({ data: payment });
    if (url.pathname === "/subscriptions/" + sub.id) return Response.json({ data: sub });
    throw new Error("single-order recovery must not scan all Paddle data");
  };
  const config = checkoutReturnProbeConfig(options)!;
  const alerts: OpsAlert[] = [];
  const capture = async (entry: OpsAlert) => { alerts.push(entry); };
  const due = () => primary.query("UPDATE ONLY $id SET next_at = time::now() - 1s;", { id: probeId }).collect();
  expect(await runCheckoutReturnProbe(primary, config, fetcher, capture)).toBe("idle");
  await due(); // Advance only the durable scheduling mark; real fork, real worker and provider validation run below.
  expect((await Promise.all([
    runCheckoutReturnProbe(primary, config, fetcher, capture), runCheckoutReturnProbe(secondary, config, fetcher, capture),
  ])).sort()).toEqual(["idle", "processed"]);
  expect(await job()).toMatchObject({ state: "watching", tries: 1 });
  expect(await runCheckoutReturnProbe(secondary, config, fetcher, capture)).toBe("idle");
  expect(probes.sent).toBe(1);
  expect(await paidItems(target)).toEqual([]);

  probes.visible = true;
  await due();
  const start = performance.now();
  expect(await runCheckoutReturnProbe(secondary, config, fetcher, capture)).toBe("processed");
  const worker = new PaddleEventWorker({ getDb: async () => primary, alert: capture });
  expect(await worker.runOnce()).toBe("processed");
  expect(await worker.runOnce()).toBe("processed");
  expect(await worker.runOnce()).toBe("idle");
  const elapsed = Math.round(performance.now() - start);
  expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
  expect(await job()).toMatchObject({ state: "done", tries: 2 });
  expect(probes.sent).toBe(2);
  expect(alerts).toEqual([]);
  console.info("[paddle-first-payment-fast-fixture]", { elapsedMs: elapsed, targetedReads: probes.sent, entitlements: 1,
    graceMs: 120_000, graceOrRetryElapsedSimulated: true });
}, 15_000);

local("重复订阅出站记录投递失败会保留重试，重试沿用同一公司单键并标记完成", async () => {
  const target = await workspaceCase("single_direct_outbox", true);
  const rowId = new RecordId("paddle_duplicate_subscription_alert", ["sandbox", "sub_fixture_outbox"]);
  await primary.query(`
    CREATE ONLY $id SET workspace = $workspace, environment = "sandbox",
      subscription = <record<billing_subscription>>"billing_subscription:fixture_outbox",
      subscription_id = "sub_fixture_outbox", existing_subscription_id = "sub_fixture_existing";
  `, { id: rowId, ...target }).collect();
  const keys: string[] = [];
  const scope = { environment: "sandbox" as const, subscriptionId: "sub_fixture_outbox" };
  await dispatchDuplicateSubscriptionAlerts(primary, async ({ key }) => { keys.push(key); throw new Error("fixture company timeout"); }, scope);
  const [first] = await primary.query<[{ delivered_at?: DateTime }]>("SELECT delivered_at FROM ONLY $id;", { id: rowId }).collect();
  expect(first.delivered_at).toBeUndefined();
  await primary.query("UPDATE $id SET next_attempt_at = time::now() - 1s;", { id: rowId }).collect();
  const deliver = async ({ key }: OpsAlert) => { keys.push(key); };
  await Promise.all([
    dispatchDuplicateSubscriptionAlerts(primary, deliver, scope),
    dispatchDuplicateSubscriptionAlerts(secondary, deliver, scope),
  ]);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  const [last] = await primary.query<[{ delivered_at?: DateTime }]>("SELECT delivered_at FROM ONLY $id;", { id: rowId }).collect();
  expect(last.delivered_at).toBeDefined();
}, 15_000);

async function onlyAttempt(target: Target) {
  const [row] = await primary.query<[{
    id: RecordId<"paddle_checkout_attempt">; state: string; transaction_id?: string;
    dispatch_started_at?: DateTime; ops_release_receipt?: string; ops_release_actor?: string;
  }]>("SELECT * FROM ONLY paddle_checkout_attempt WHERE workspace = $workspace LIMIT 1;", target).collect();
  return row;
}

local("切换闸门：已迁移的新版处理器在关闭状态不分配固定交易，旧签名付款照常归属", async () => {
  const target = await workspaceCase("single_direct_disabled", true);
  const remote = fakePaddle();
  const service = createPaddleCheckoutService({ environment: "sandbox", enabled: false, getDb: async () => primary,
    provider: remote.provider, resolveCustomer: async () => fixtureCustomer });
  const actor = { subject: target.subject, email: fixtureEmail, rawToken: "fixture", raw: { email_verified: true } };
  expect(await service.status(target.key, actor)).toMatchObject({ available: false });
  await expect(service.issue(target.key, actor, selected)).rejects.toMatchObject({ status: 503 });
  expect(remote.calls).toHaveLength(0);
  const now = Date.now();
  const old = await legacyClaim(target, now - 90_000, now - 20_000);
  const sub = await billingFixture().pay("single_cutover_legacy", old, now - 40_000, true, now);
  expect(await snapshot(sub)).toMatchObject({ quota_state: "claimed" });
}, 15_000);

local("进程在占位后、请求 Paddle 前中断：既有未发位点由另一连接接续，不产生第二条付款尝试", async () => {
  const target = await workspaceCase("single_direct_restart_reserved", true);
  const remote = fakePaddle();
  await primary.query(`
    DEFINE EVENT fixture_stop_before_provider ON TABLE paddle_checkout_attempt
      WHEN $before.workspace = workspace:single_direct_restart_reserved AND $before.state = "reserved" AND $after.state = "creating"
      THEN { THROW "fixture process ended before provider dispatch"; };
  `, target).collect();
  try {
    expect((await checkout(target, remote).open()).status).toBe(500);
    expect((await onlyAttempt(target)).state).toBe("reserved");
    expect(remote.calls).toHaveLength(0);
  } finally {
    await primary.query("REMOVE EVENT fixture_stop_before_provider ON TABLE paddle_checkout_attempt;").collect();
  }
  const a = await issuedOrder(await checkout(target, remote, secondary).open());
  expect((await onlyAttempt(target)).transaction_id).toBe(a.transactionId);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
}, 15_000);

local("Paddle 已创建但进程中断未保存交易号：分钟复核靠匹配 nonce 找回原单，不重发 POST", async () => {
  const target = await workspaceCase("single_direct_restart_after_dispatch", true);
  const remote = fakePaddle();
  remote.scenarios.loseCreateResponse = true;
  remote.scenarios.hideReadback = true;
  expect((await checkout(target, remote).open()).status).toBe(409);
  const attempt = await onlyAttempt(target);
  expect(attempt.state).toBe("creating");
  expect(attempt.transaction_id).toBeUndefined();
  expect(attempt.dispatch_started_at).toBeDefined();
  await primary.query("UPDATE $id SET next_check_at = time::now() - 1s;", { id: attempt.id }).collect();
  remote.scenarios.hideReadback = false;
  await reconcileWorkspaceCheckouts(secondary, "sandbox", remote.provider, async () => {});
  const reopened = await issuedOrder(await checkout(target, remote, secondary).open());
  expect(reopened.transactionId).toBe([...remote.records.keys()][0]);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
}, 15_000);

local("长期未确认：五分钟后只开一个支持单；读回多笔/报错不释放，正式工单须两位运营复核并留审计", async () => {
  const target = await workspaceCase("single_direct_expired_unknown", true);
  const remote = fakePaddle();
  remote.scenarios.loseCreateResponse = true;
  remote.scenarios.hideReadback = true;
  const route = checkout(target, remote);
  const reply = await route.open();
  expect(await reply.json()).toMatchObject({ error: { code: "paddle-checkout-verification-pending" } });
  const attempt = await onlyAttempt(target);
  const due = async () => primary.query("UPDATE $id SET next_check_at = time::now() - 1s, dispatch_started_at = time::now() - 6m;",
    { id: attempt.id }).collect();
  await due();
  const notices: OpsAlert[] = [];
  const alert = async (notice: OpsAlert) => { notices.push(notice); };
  await reconcileWorkspaceCheckouts(secondary, "sandbox", remote.provider, alert);
  await due();
  await reconcileWorkspaceCheckouts(primary, "sandbox", remote.provider, alert);
  expect(notices.filter(notice => notice.key.includes(String(attempt.id.id)))).toHaveLength(1);
  expect((await onlyAttempt(target)).state).toBe("creating");
  const input = { attemptId: attempt.id, environment: "sandbox" as const, supportCase: "case_fixture_100", requestedBy: "billing-a", reviewedBy: "billing-b" };
  expect(await releaseCheckoutAfterProviderAttestation(secondary, remote.provider, { ...input, reviewedBy: input.requestedBy })).toBe("held");
  remote.scenarios.hideReadback = false;
  remote.scenarios.duplicateReadback = true;
  expect(await releaseCheckoutAfterProviderAttestation(secondary, remote.provider, input)).toBe("held");
  remote.scenarios.duplicateReadback = false;
  remote.scenarios.throwReadback = true;
  expect(await releaseCheckoutAfterProviderAttestation(secondary, remote.provider, input)).toBe("held");
  remote.scenarios.throwReadback = false;
  // The fake provider confirms the dispatch did not create anything. The independent empty readback is only a veto.
  remote.records.clear();
  expect(await releaseCheckoutAfterProviderAttestation(secondary, remote.provider, input)).toBe("released");
  expect(await onlyAttempt(target)).toMatchObject({ state: "canceled", ops_release_receipt: input.supportCase, ops_release_actor: "billing-a / billing-b" });
  remote.scenarios.loseCreateResponse = false;
  await issuedOrder(await route.open());
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(2);
}, 15_000);

async function addCheckoutAdmin(target: Target, other: string) {
  await primary.query(`
    CREATE user_workspace_index SET workspace = $workspace, subject = $other, email = $email,
      db_name = $workspace.db_name, role = "admin";
    CREATE billing_account_member SET billing_account = $account, subject = $other, role = "admin", status = "active";
  `, { ...target, other, email: "another@example.test" }).collect();
}

async function readCheckoutSlot(target: Target) {
  const [row] = await primary.query<[{ state: string; claim: RecordId; consumed?: RecordId }]>(`
    SELECT attempt.state AS state, attempt.claim AS claim, attempt.claim.consumed_by AS consumed
      FROM ONLY type::record("paddle_checkout_slot", record::id($workspace));
  `, target).collect();
  return row;
}

local("不同管理员并发选择不同套餐：只有一位拿到工作区固定交易，另一位得到明确占用提示", async () => {
  const target = await workspaceCase("single_direct_two_admins", true);
  const other = "fixture-owner:second-checkout";
  await addCheckoutAdmin(target, other);
  const remote = fakePaddle();
  const results = await Promise.all([
    checkout(target, remote, primary).open(),
    checkout(target, remote, secondary, other).open({ planCode: "business_usd_monthly", seats: 4 }),
  ]);
  expect(results.map(reply => reply.status).sort()).toEqual([201, 409]);
  const losing = results.find(reply => reply.status === 409);
  expect(await losing?.json()).toMatchObject({ error: { code: "paddle-checkout-other-admin" } });
  expect(remote.records.size).toBe(1);
}, 15_000);

for (const anotherAdmin of [false, true]) {
  const role = anotherAdmin ? "另一位管理员" : "原付款管理员";
  local(`订阅取消后重购：${role}查询解锁且可以开新单，活动订阅仍拦截`, async () => {
    const key = anotherAdmin ? "rebuy_after_cancel_other" : "rebuy_after_cancel_owner";
    const target = await workspaceCase(key, true);
    const remote = fakePaddle();
    const original = checkout(target, remote);
    const repurchaser = anotherAdmin ? `${target.subject}:other` : target.subject;
    if (anotherAdmin) await addCheckoutAdmin(target, repurchaser);
    const route = checkout(target, remote, secondary, repurchaser);
    const issued = await issuedOrder(await original.open());
    const row = remote.records.get(issued.transactionId)!;
    const billing = billingFixture();
    const now = Date.now() + 20;
    await Bun.sleep(30);
    const sub = { ...billing.subscription(`sub_${key}`, "active", now), transaction_id: row.id };
    await billing.deliver(`evt_${key}_sub`, "subscription.created", now, sub);
    await billing.deliver(`evt_${key}_tx`, "transaction.completed", now + 1, {
      ...row, status: "completed", subscription_id: sub.id, currency_code: "USD", items: sub.items,
      custom_data: { ...row.custom_data, plan_code: fixturePlan },
      payments: [{ status: "captured", captured_at: new Date(now).toISOString() }],
      details: { totals: { total: "16005", grand_total: "16005" } },
    });
    expect(await snapshot(sub.id)).toMatchObject({ quota_state: "claimed" });
    expect(await readCheckoutSlot(target)).toMatchObject({
      state: "paid", consumed: new RecordId("billing_subscription", ["sandbox", sub.id]),
    });
    expect(await (await route.get()).json()).toMatchObject({ available: false });
    expect((await route.open()).status).toBe(409);

    const when = Date.now() + 1;
    await Bun.sleep(3);
    await billing.deliver(`evt_${key}_end`, "subscription.canceled", when, billing.subscription(sub.id, "canceled", when));
    expect((await snapshot(sub.id)).status).toBe("canceled");
    expect(await paidItems(target)).toHaveLength(0);
    const status = await route.get();
    expect(status.status).toBe(200);
    const body = await status.json();
    expect(body).toMatchObject({ available: true });
    const reissued = await issuedOrder(await route.open());
    expect(reissued.transactionId).not.toBe(row.id);
    expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(2);
    expect(body).not.toHaveProperty("checkoutState");
  }, 15_000);
}

local("一次性年付到期后重购：已消费凭证不再占用，未到期仍拒绝重购", async () => {
  const target = await workspaceCase("rebuy_after_annual_expiry", true);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  const selection = { planCode: annualPlan, seats: 3 };
  const issued = await issuedOrder(await route.open(selection));
  const row = remote.records.get(issued.transactionId)!;
  const billing = billingFixture();
  const paidAt = Date.now() + 20;
  await Bun.sleep(30);
  await billing.deliver("evt_rebuy_annual_paid", "transaction.completed", paidAt, {
    ...row, status: "completed", currency_code: "CNY",
    items: [{ quantity: 3, price: { id: annualPrice, type: "standard",
      custom_data: { plan_code: annualPlan }, unit_price: { currency_code: "CNY" }, billing_cycle: null } }],
    custom_data: { ...row.custom_data, plan_code: annualPlan },
    payments: [{ status: "captured", captured_at: new Date(paidAt).toISOString() }],
    details: { totals: { total: "88200", grand_total: "88200" } },
  });
  const oldTransaction = new RecordId("billing_transaction", ["sandbox", row.id]);
  expect(await readCheckoutSlot(target)).toMatchObject({ state: "paid", consumed: oldTransaction });
  expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
  expect(await (await route.get()).json()).toMatchObject({ available: false });
  expect((await route.open(selection)).status).toBe(409);

  // Represent the same real annual entitlement after a year has elapsed. In particular
  // the paid attempt and consumed claim remain unchanged, as in an aged workspace.
  await primary.query(`
    UPDATE ONLY $billing SET current_period_start = current_period_start - 400d,
      current_period_end = current_period_end - 400d RETURN NONE;
    UPDATE quota_subscription SET current_period_start = current_period_start - 400d,
      current_period_end = current_period_end - 400d, expires_at = expires_at - 400d
      WHERE provider_transaction_id = $transaction RETURN NONE;
    UPDATE quota_subscription_item SET effective_from = effective_from - 400d, effective_until = effective_until - 400d
      WHERE active_workspace = $workspace AND subscription.provider_transaction_id = $transaction RETURN NONE;
  `, { ...target, billing: oldTransaction, transaction: row.id }).collect();
  const status = await route.get();
  expect(status.status).toBe(200);
  const body = await status.json();
  expect(body).toMatchObject({ available: true });
  expect((await issuedOrder(await route.open(selection))).transactionId).not.toBe(row.id);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(2);
  expect(body).not.toHaveProperty("checkoutState");
}, 15_000);

local("已付款未开通或缺失凭证：保留付款限制，不向其他管理员泄露交易信息", async () => {
  const target = await workspaceCase("repay_unconsumed", true);
  const other = `${target.subject}:other`;
  await addCheckoutAdmin(target, other);
  const remote = fakePaddle();
  const route = checkout(target, remote);
  const otherRoute = checkout(target, remote, secondary, other);
  const issued = await issuedOrder(await route.open());
  const row = remote.records.get(issued.transactionId)!;
  row.status = "paid";
  row.payments = [{ status: "captured", captured_at: new Date().toISOString() }];
  const paid = await route.open();
  expect(paid.status).toBe(409);
  expect(await paid.json()).toMatchObject({ error: { code: "paddle-checkout-already-paid" } });
  const controlled = await readCheckoutSlot(target);
  expect(controlled.state).toBe("paid");
  expect(controlled.consumed).toBeUndefined();
  expect(await (await route.get()).json()).toMatchObject({ available: true, checkoutState: "paid" });
  const hidden = await (await otherRoute.get()).json();
  expect(hidden).toMatchObject({ available: true, checkoutState: "other-admin" });
  expect(hidden).not.toHaveProperty("checkoutUrl");
  expect(hidden).not.toHaveProperty("transactionId");
  const otherDenied = await otherRoute.open();
  expect(otherDenied.status).toBe(409);
  expect(await otherDenied.json()).toMatchObject({ error: { code: "paddle-checkout-other-admin" } });
  expect(await paidItems(target)).toHaveLength(0);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);

  // A broken/missing claim cannot be mistaken for a consumed one.
  await primary.query("DELETE ONLY $claim;", { claim: controlled.claim }).collect();
  expect(await (await route.get()).json()).toMatchObject({ available: true, checkoutState: "paid" });
  expect((await route.open()).status).toBe(409);
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
}, 15_000);

local("历史全额退款后同一循环订阅仍有效：补扫应给公司发续费风险告警", async () => {
  const target = await workspaceCase("revoked_renewal_existing", true);
  const remote = fakePaddle();
  const billing = billingFixture(true);
  const order = await issuedOrder(await checkout(target, remote).open());
  const transaction = remote.records.get(order.transactionId)!;
  const capturedAt = Date.now() + 20;
  await Bun.sleep(30);
  const subId = "sub_rrrrrrrrrrrrrrrrrrrrrrrrrr";
  const recurring = billing.subscription(subId, "active", capturedAt);
  const subscription = { ...recurring, collection_mode: "automatic", scheduled_change: null,
    next_billed_at: recurring.current_billing_period.ends_at, transaction_id: transaction.id };
  await billing.deliver("evt_refund_renewal_created", "subscription.created", capturedAt, subscription);
  await billing.deliver("evt_refund_renewal_paid", "transaction.completed", capturedAt + 1, {
    ...transaction, status: "completed", subscription_id: subId, currency_code: "USD", items: subscription.items,
    custom_data: { ...transaction.custom_data, plan_code: fixturePlan },
    payments: [{ status: "captured", captured_at: new Date(capturedAt).toISOString() }],
    details: { totals: { total: "16005", grand_total: "16005" } },
  });
  expect(await paidItems(target)).toEqual([{ seat_quantity: 3 }]);
  await billing.deliver("evt_refund_renewal_revoked", "adjustment.updated", Date.now(), {
    id: "adj_refund_renewal_fixture", action: "refund", type: "full", status: "approved",
    transaction_id: transaction.id, customer_id: fixtureCustomer,
  });
  expect(await paidItems(target)).toEqual([]);
  expect(await snapshot(subId)).toMatchObject({ status: "active", quota_state: "claimed" });

  const run = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const collectAlert = async (alert: OpsAlert) => { billing.alerts.push(alert); };
  // The existing periodic notification and entitlement scans are also active in this test.
  // Both upstream endpoints are fixtures; this must never call a real Paddle account.
  const loop = startPaddleReconciliationLoop({ environment: "sandbox", apiKey: "fixture", webhookSecret: checkoutSecret }, {
    alert: collectAlert,
    failureAlert: collectAlert,
    countStaleEntitlements: async () => {
      try {
        return await countStalePaidEntitlements(AbortSignal.timeout(1_000), async () => primary);
      } finally {
        run.resolve();
      }
    },
    fetcher: async (url, request) => {
      expect(request.method ?? "GET").toBe("GET");
      const settings = { id: "ntfset_" + "r".repeat(26), active: true, type: "url", traffic_source: "platform",
        destination: "https://example.test/api/billing/paddle/webhook" };
      expect(["/notification-settings", "/notifications"]).toContain(url.pathname);
      if (url.pathname === "/notifications") started.resolve();
      return Response.json({ data: url.pathname === "/notification-settings" ? [settings] : [],
        meta: { pagination: { has_more: false, next: null } } });
    },
  });
  try {
    await Promise.all([run.promise, started.promise]);
    expect(billing.alerts.filter(alert => alert.severity === "critical" && alert.key.includes(subId))).toHaveLength(1);
  } finally {
    loop?.stop();
  }
}, 15_000);

local("到期支付认领取 Paddle 实扣时间：实际已超过截止的旧单只待人工，不开自动权益", async () => {
  const target = await workspaceCase("single_direct_paid_after_expiry", true);
  const now = Date.now();
  const token = await legacyClaim(target, now - 120_000, now - 45_000);
  const sub = await billingFixture().pay("single_plugin_after_expiry", token, now - 30_000, true, now);
  expect(await snapshot(sub)).toMatchObject({ quota_state: "pending_claim" });
  expect(await paidItems(target)).toHaveLength(0);
}, 15_000);

local("旧链接过期不等于没付：新单先锁住，Paddle 正式终结证据和独立复核后才放行", async () => {
  const target = await workspaceCase("single_direct_legacy_cutover_hold", true);
  const now = Date.now();
  const token = await legacyClaim(target, now - 120_000, now - 30_000);
  const legacyId = paddleCheckoutClaimId(token)!;
  const remote = fakePaddle();
  const route = checkout(target, remote);
  expect(await (await route.get()).json()).toMatchObject({ available: false, legacyVerificationPending: true });
  expect((await route.open()).status).toBe(409);
  const readPayable = async () => [{
    id: "txn_0123456789abcdefghijklmnop", origin: "web", status: "ready", collection_mode: "automatic",
    customer_id: fixtureCustomer, items: [], payments: [], subscription_id: null, custom_data: null,
  }];
  const input = { claimId: legacyId, environment: "sandbox" as const, supportCase: "case_legacy_1234",
    requestedBy: "operator-a", reviewedBy: "operator-b" };
  expect(await reviewLegacyCheckout(secondary, { ...remote.provider, findLegacy: readPayable }, input)).toBe("held");
  expect(remote.calls).toHaveLength(0);
  const readCanceled = async () => (await readPayable()).map(row => ({ ...row, status: "canceled" }));
  expect(await reviewLegacyCheckout(secondary, { ...remote.provider, findLegacy: readCanceled }, input)).toBe("released");
  const [claim] = await primary.query<[{ legacy_retirement_receipt: string }]>("SELECT legacy_retirement_receipt FROM ONLY $id;", { id: legacyId }).collect();
  expect(claim.legacy_retirement_receipt).toBe(input.supportCase);
  await issuedOrder(await route.open());
  expect(remote.calls.filter(call => call.operation === "create")).toHaveLength(1);
}, 15_000);

local("迁移 102 在含历史多条旧领取的真实 fork 重放且兼容旧写入；新工作区唯一索引与交易号唯一均强制", async () => {
  const migrationScope = { namespace: namespace + "_migration", database: "_system" };
  const root = await fixture.connect(migrationScope);
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${migrationScope.namespace}; USE NS ${migrationScope.namespace};
    DEFINE DATABASE IF NOT EXISTS _system;`).collect();
  const directory = new URL("../../../shared/sql/system/", import.meta.url);
  const names = (await readdir(directory)).filter(name => /^\d{3}-.+\.surql$/u.test(name)).sort();
  const oldScripts = await Promise.all(names.filter(name => name < "102-").map(name => readFile(new URL(name, directory), "utf8")));
  await root.query(oldScripts.join("\n")).collect();
  const old = await fixture.connect(migrationScope);
  const legacyShape = (receipt: string) => `
    CREATE ONLY paddle_checkout_claim:${receipt} SET workspace = workspace:cutover_fixture,
      billing_account = billing_account:cutover_fixture, subject = "legacy-payer", customer_id = "ctm_fixture",
      environment = "sandbox", expires_at = time::now() + 30m;
  `;
  await old.query(legacyShape("legacy_one") + legacyShape("legacy_two")).collect();
  const [before] = await old.query<[unknown[]]>("SELECT id, workspace, issued_at, expires_at FROM paddle_checkout_claim ORDER BY id;").collect();
  const migration = await readFile(new URL("102-paddle-workspace-checkout.surql", directory), "utf8");
  await root.query(migration).collect();
  await old.query(legacyShape("legacy_three")).collect();
  await root.query(migration).collect();
  const [after] = await old.query<[unknown[]]>("SELECT id, workspace, issued_at, expires_at FROM paddle_checkout_claim ORDER BY id;").collect();
  expect(after).toHaveLength(3);
  expect(after).toEqual(expect.arrayContaining(before));
  await root.query("CREATE ONLY paddle_checkout_slot:one SET workspace = workspace:cutover_fixture;").collect();
  await expect(old.query("CREATE ONLY paddle_checkout_slot:two SET workspace = workspace:cutover_fixture;").collect())
    .rejects.toThrow("paddle_checkout_slot_workspace");
  const attempt = (key: string) => `
    CREATE ONLY paddle_checkout_attempt:${key} SET workspace = workspace:cutover_fixture,
      billing_account = billing_account:cutover_fixture, subject = "fixture-payer", environment = "sandbox",
      customer = "ctm_fixture", plan_code = "team_usd_monthly", price = "pri_fixture", seats = 3, claim = paddle_checkout_claim:legacy_one,
      issued_at = time::now(), expires_at = time::now() + 30m, state = "open", transaction_id = "txn_fixture",
      transaction_key = "sandbox:txn_fixture";
  `;
  await root.query(attempt("one")).collect();
  await expect(old.query(attempt("two")).collect()).rejects.toThrow("paddle_checkout_attempt_transaction");
}, 30_000);
