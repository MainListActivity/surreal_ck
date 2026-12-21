import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { DateTime, RecordId, Surreal, Table, type SurrealSession } from "surrealdb";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { ensureSystemSchema } from "../db/system-schema";
import { authorizeSandboxSubscriptionChange } from "./paddle-subscription-change-scope";
import { createSandboxSubscriptionChanges } from "./paddle-subscription-change";
import { createPaddleEventInbox } from "./paddle-store";
import { PaddleEventWorker } from "./paddle-event-worker";
import { createPaddleWebhookRoutes, PADDLE_WEBHOOK_PATH } from "../routes/paddle-webhook";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const namespace = `sandbox_change_auth_${crypto.randomUUID().replaceAll("-", "")}`;
const db = new Surreal();
const now = new Date();
const ends = new Date(now.getTime() + 28 * 86400_000).toISOString();
const expires = new DateTime(new Date(now.getTime() + 86400_000));
const old = new DateTime(new Date(now.getTime() - 3600_000));
const subject = crypto.randomUUID();
const email = "qa-change-proto@qa.maplayer.top";
const user = { subject, email, raw: { email_verified: true }, rawToken: "fixture" };
const workspace = new RecordId("workspace", "qa_plan_change");
const subscriptionId = `sub_${"c".repeat(26)}`;
const customerId = `ctm_${"c".repeat(26)}`;
const teamPrice = `pri_${"c".repeat(26)}`;
const businessPrice = `pri_${"d".repeat(26)}`;
const billingId = new RecordId("billing_subscription", ["sandbox", subscriptionId]);
const quotaId = new RecordId("quota_subscription", ["paddle", "sandbox", subscriptionId]);
const account = new RecordId("billing_account", "fixture");
const origin = "test-kit:fixture-test-agent";
const sessions = new Map<string, SurrealSession>();

async function getDb(database: string) {
  const existing = sessions.get(database);
  if (existing) return existing;
  const session = await db.forkSession();
  await session.use({ namespace, database });
  sessions.set(database, session);
  return session;
}

beforeAll(async () => {
  if (!enabled) return;
  await db.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
    authentication: { username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root", password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root" },
  });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect();
  await db.use({ namespace });
  await ensureSystemSchema(db, { namespace });
  const system = await getDb("_system");
  await seedQuotaPlans({ namespace, getDbSession: async () => ({
    query: <T = unknown>(sql: string, vars?: Record<string, unknown>) => system.query(sql, vars).collect() as Promise<T>,
  }) });
  await system.insert(new Table("workspace"), {
    id: workspace, slug: "qa-plan-change", db_name: "ws_qaplan", owner_subject: subject, name: "Synthetic", status: "active",
    test_origin: origin, test_expires_at: expires,
  });
  await system.insert(new Table("user_workspace_index"), { workspace, subject, role: "admin", db_name: "ws_qaplan" });
  await (await getDb("ws_qaplan")).insert(new Table("user"), { subject, kind: "human", is_admin: true });
  await system.insert(new Table("test_subject"), { id: new RecordId("test_subject", subject), subject, email, origin, expires_at: expires });
  await system.insert(new Table("billing_account"), { id: account, account_key: "fixture", name: "fixture", kind: "personal", status: "active" });
  await system.insert(new Table("billing_subscription"), {
    id: billingId, environment: "sandbox", subscription_id: subscriptionId, customer_id: customerId, status: "active",
    occurred_at: old, hosted_price_code: "team_usd_monthly", hosted_price_id: teamPrice, seat_quantity: 3, latest_event_id: "evt_fixture",
    quota_claim: { workspace, billing_account: account, customer_id: customerId, claimed_by_subject: subject, claimed_at: old },
  });
  await system.insert(new Table("quota_subscription"), {
    id: quotaId, billing_account: account, source: "provider", status: "active", revision: 1, correlation_id: "fixture",
    provider: "paddle:sandbox", provider_customer_id: customerId, provider_subscription_id: subscriptionId,
  });
  await system.insert(new Table("quota_subscription_item"), {
    subscription: quotaId, workspace, plan_revision: new RecordId("quota_plan_revision", "max_v4"),
    revision: 1, status: "active", effective_from: old, effective_until: expires, correlation_id: "fixture", seat_quantity: 3,
    product_plan_revision: new RecordId("product_plan_revision", "hosted_team_v1"),
  });
  await system.insert(new Table("paddle_hosted_product_price"), [
    { id: new RecordId("paddle_hosted_product_price", ["sandbox", teamPrice]),
      price_code: "team_usd_monthly", product_revision: new RecordId("product_plan_revision", "hosted_team_v1") },
    { id: new RecordId("paddle_hosted_product_price", ["sandbox", businessPrice]),
      price_code: "business_usd_monthly", product_revision: new RecordId("product_plan_revision", "hosted_business_v1") },
  ]);
}, 30_000);

afterAll(async () => {
  if (enabled) {
    try { if (db.isConnected) await db.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`).collect(); }
    finally { await db.close(); }
  }
});

const base = { environment: "sandbox" as const, user, slug: "qa-plan-change", getDb, now };
test.skipIf(!enabled)("只有未过期、非夹具、当前管理员的 test-kit Owner，可取得本库本沙盒的已认领订阅", async () => {
  expect(await authorizeSandboxSubscriptionChange(base)).toMatchObject({ workspace, subId: subscriptionId, customerId, latestEventId: "evt_fixture", seats: 3 });
  for (const partial of [
    { environment: "production" as const },
    { user: { ...user, raw: { email_verified: false } } },
    { user: { ...user, email: "other@qa.maplayer.top" } },
    { protectedEmails: [email] },
    { now: expires.toDate() },
    { slug: "missing-fixture" },
  ]) await expect(authorizeSandboxSubscriptionChange({ ...base, ...partial })).rejects.toBeDefined();

  const system = await getDb("_system");
  const ws = await getDb("ws_qaplan");
  await ws.query("UPDATE user SET is_admin=false WHERE subject=$subject;", { subject }).collect();
  await expect(authorizeSandboxSubscriptionChange(base)).rejects.toMatchObject({ code: "workspace-billing-forbidden" });
  await ws.query("UPDATE user SET is_admin=true WHERE subject=$subject;", { subject }).collect();

  await system.update(workspace).merge({ test_origin: "test-kit:other-fixture" });
  await expect(authorizeSandboxSubscriptionChange(base)).rejects.toMatchObject({ code: "paddle-change-forbidden" });
  await system.update(workspace).merge({ test_origin: origin });
  await system.update(quotaId).merge({ status: "canceled" });
  await expect(authorizeSandboxSubscriptionChange(base)).rejects.toMatchObject({ code: "paddle-change-forbidden" });
  await system.update(quotaId).merge({ status: "active" });
});


const makePrice = (id: string) => ({
  id, status: "active", type: "standard", tax_mode: "external",
  unit_price: { currency_code: "USD", amount: id === teamPrice ? "4900" : "9900" },
  custom_data: { plan_code: id === teamPrice ? "team_usd_monthly" : "business_usd_monthly" },
  quantity: { minimum: 3, maximum: 100 }, billing_cycle: { interval: "month", frequency: 1 },
});
const makeSubscription = (id = teamPrice, seats = 3) => ({
  id: subscriptionId, customer_id: customerId, status: "active", collection_mode: "automatic", currency_code: "USD",
  updated_at: old.toDate().toISOString(), next_billed_at: ends, scheduled_change: null,
  current_billing_period: { starts_at: old.toDate().toISOString(), ends_at: ends },
  items: [{ quantity: seats, recurring: true, price: makePrice(id) }],
});

const seatIncrease = { kind: "seats", seats: 4 } as const;
const priceCapCases = [
  { name: "当前少 1 分可继续", immediate: "75", next: "30000", recurring: "30000", clicks: 1, allowed: true },
  { name: "当前贵 1 分须重新预览", immediate: "77", next: "30000", recurring: "30000", clicks: 1, allowed: false },
  { name: "下期应付变了须重新预览", immediate: "75", next: "30001", recurring: "30000", clicks: 1, allowed: false },
  { name: "固定续费变了须重新预览", immediate: "75", next: "30000", recurring: "30001", clicks: 1, allowed: false },
  { name: "币种变化须重新预览", immediate: "75", next: "30000", recurring: "30000", clicks: 1, allowed: false, contractDrift: "currency" },
  { name: "预览返回不同单价须重新预览", immediate: "75", next: "30000", recurring: "30000", clicks: 1, allowed: false, contractDrift: "unit" },
  { name: "同价目 ID 的目录单价变化须重新预览", immediate: "75", next: "30000", recurring: "30000", clicks: 1, allowed: false, contractDrift: "catalogUnit" },
  { name: "席位变化须重新预览", immediate: "75", next: "30000", recurring: "30000", clicks: 1, allowed: false, contractDrift: "seats" },
  { name: "套餐变化须重新预览", immediate: "75", next: "30000", recurring: "30000", clicks: 1, allowed: false, contractDrift: "plan" },
  { name: "8 次并发确认也只发一次扣款请求", immediate: "76", next: "30000", recurring: "30000", clicks: 8, allowed: true },
];

for (const scenario of priceCapCases) {
  test.skipIf(!enabled)(`加席报价：${scenario.name}`, async () => {
    const system = await getDb("_system");
    const attempt = new RecordId("paddle_sandbox_change_attempt", subscriptionId);
    const signal = new AbortController().signal;
    let confirming = false;
    let providerWrites = 0;
    // Simulate only the published Paddle contract; no network or real/sandbox charge.
    // This stub cannot prove a provider-side price ceiling for the eventual PATCH.
    const fakeGateway = async (url: URL, init: RequestInit) => {
      expect(url.origin).toBe("https://sandbox-api.paddle.com");
      if (init.method === "GET") {
        if (url.pathname === "/customers/" + customerId) return Response.json({ data: { id: customerId, email, status: "active" } });
        if (url.pathname === "/prices/" + teamPrice) {
          const price = makePrice(teamPrice);
          if (confirming && scenario.contractDrift === "catalogUnit") price.unit_price.amount = "4901";
          return Response.json({ data: price });
        }
        expect(url.pathname).toBe("/subscriptions/" + subscriptionId);
        return Response.json({ data: makeSubscription(teamPrice, providerWrites ? 4 : 3) });
      }
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(String(init.body))).toEqual({
        items: [{ price_id: teamPrice, quantity: 4 }], proration_billing_mode: "prorated_immediately",
        on_payment_failure: "prevent_change",
      });
      if (url.pathname === "/subscriptions/" + subscriptionId + "/preview") {
        const drift = confirming ? scenario.contractDrift : undefined;
        const subscription = makeSubscription(drift === "plan" ? businessPrice : teamPrice, drift === "seats" ? 5 : 4);
        if (drift === "currency") subscription.currency_code = "EUR";
        if (drift === "unit") subscription.items[0]!.price.unit_price.amount = "4901";
        return Response.json({ data: {
          ...subscription, id: undefined,
          immediate_transaction: { details: { totals: {
            currency_code: "USD", grand_total: confirming ? scenario.immediate : "76", credit_to_balance: "0",
          } } },
          next_transaction: { details: { totals: {
            currency_code: "USD", grand_total: confirming ? scenario.next : "30000", credit_to_balance: "0",
          } } },
          recurring_transaction_details: { totals: { currency_code: "USD", total: confirming ? scenario.recurring : "30000" } },
        } });
      }
      expect(url.pathname).toBe("/subscriptions/" + subscriptionId);
      providerWrites++;
      await Bun.sleep(15);
      return Response.json({ data: makeSubscription(teamPrice, 4) });
    };

    const svc = createSandboxSubscriptionChanges({
      config: {
        PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
        PADDLE_SANDBOX_CHANGE_QA_SCOPE: subject + ":" + base.slug, TEST_KIT_PROTECTED_EMAILS: [],
      },
      getDb, fetcher: fakeGateway, alert: async () => undefined,
    });
    try {
      const quote = await svc.preview(base.slug, user, seatIncrease, signal);
      expect(quote).toMatchObject({
        currency: "USD", dueNowMinor: "76", nextDueMinor: "30000", recurringMinor: "30000",
        planCode: "team_usd_monthly", seats: 4,
      });
      expect(providerWrites).toBe(0);
      confirming = true;
      const confirm = () => svc.confirm(base.slug, user, quote.quoteId, signal);
      if (!scenario.allowed) {
        await expect(confirm()).rejects.toMatchObject({ status: 409, code: "paddle-change-refresh-required" });
        expect(providerWrites).toBe(0);
      } else if (scenario.clicks === 1) {
        expect(await confirm()).toMatchObject({ state: "accepted" });
        expect(providerWrites).toBe(1);
      } else {
        const replies = await Promise.allSettled(Array.from({ length: scenario.clicks }, confirm));
        expect(replies.some((reply) => reply.status === "fulfilled" && reply.value.state === "accepted")).toBe(true);
        expect(await confirm()).toMatchObject({ state: "accepted" });
        expect(providerWrites).toBe(1);
      }
    } finally {
      // Only this isolated CI namespace; no webhook or provider state is shared across cases.
      await system.query("DELETE $attempt RETURN NONE;", { attempt }).collect();
    }
  });
}

test.skipIf(!enabled)("真实 fork：授权、重新报价、并发确认只发一次；实际签名回调才确认权益", async () => {
  const config = {
    PADDLE_ENVIRONMENT: "sandbox" as const, PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
    PADDLE_SANDBOX_CHANGE_QA_SCOPE: subject + ":" + base.slug, TEST_KIT_PROTECTED_EMAILS: [],
  };
  const system = () => getDb("_system");
  const abort = new AbortController();
  const signal = abort.signal;
  let applied = false;
  let providerWrites = 0;
  let providerReads = 0;
  let rejected = false;
  let unknown = false;
  let immediate = "76";
  const fakeGateway = async (url: URL, init: RequestInit) => {
    if (init.method === "GET") {
      providerReads++;
      if (url.pathname.startsWith("/customers/")) return Response.json({ data: { id: customerId, email, status: "active" } });
      if (url.pathname.startsWith("/prices/")) return Response.json({ data: makePrice(url.pathname.split("/").at(-1)!) });
      return Response.json({ data: makeSubscription(applied ? businessPrice : teamPrice) });
    }
    const input = JSON.parse(String(init.body));
    expect(input.proration_billing_mode).toBe("prorated_immediately");
    expect(input.on_payment_failure).toBe("prevent_change");
    const item = input.items[0];
    if (url.pathname.endsWith("/preview")) return Response.json({ data: {
      ...makeSubscription(item.price_id, item.quantity),
      // The provider preview contract omits the subscription id; GET and apply keep it.
      id: undefined,
      immediate_transaction: { details: { totals: { currency_code: "USD", grand_total: immediate, credit_to_balance: "0" } } },
      next_transaction: { details: { totals: { currency_code: "USD", grand_total: "30000", credit_to_balance: "0" } } },
      recurring_transaction_details: { totals: { currency_code: "USD", total: "30000" } },
    } });
    providerWrites++;
    await Bun.sleep(15);
    if (unknown) throw new Error("receipt unavailable");
    if (rejected) return Response.json({ error: { type: "request_error", code: "subscription_payment_declined" } }, { status: 400 });
    applied = true;
    return Response.json({ data: makeSubscription(item.price_id, item.quantity) });
  };
  const alerts: unknown[] = [];
  const svc = createSandboxSubscriptionChanges({
    config, getDb, fetcher: fakeGateway, alert: async (d) => { alerts.push(d); },
  });
  const change = { kind: "plan", tier: "business" } as const;
  const normal = createSandboxSubscriptionChanges({ config: { ...config, PADDLE_SANDBOX_CHANGE_QA_SCOPE: "off" }, getDb, fetcher: fakeGateway });
  await expect(normal.preview(base.slug, user, change, signal)).rejects.toMatchObject({ status: 404 });
  await expect(svc.preview("qa-another-workspace", user, change, signal)).rejects.toMatchObject({ status: 404 });
  expect(providerReads).toBe(0);
  await expect(svc.preview(base.slug, user, { kind: "seats", seats: 2 }, signal)).rejects.toMatchObject({ code: "paddle-change-period-end-unavailable" });
  expect(providerReads).toBe(0);

  const stale = await svc.preview(base.slug, user, change, signal);
  expect(stale).toMatchObject({ dueNowMinor: "76", seats: 3, effective: "immediately" });
  immediate = "77";
  await expect(svc.confirm(base.slug, user, stale.quoteId, signal)).rejects.toMatchObject({ code: "paddle-change-refresh-required" });
  expect(providerWrites).toBe(0);

  rejected = true;
  const failed = await svc.preview(base.slug, user, change, signal);
  expect(await svc.confirm(base.slug, user, failed.quoteId, signal)).toEqual({ state: "payment_declined" });
  expect(await svc.state(base.slug, user, signal)).toMatchObject({ state: "payment_declined", activePlan: "team_usd_monthly", seats: 3 });
  expect(await svc.confirm(base.slug, user, failed.quoteId, signal)).toEqual({ state: "payment_declined" });
  expect(providerWrites).toBe(1);
  expect(alerts).toHaveLength(0);

  rejected = false;
  unknown = true;
  const accepted = await svc.preview(base.slug, user, change, signal);
  const replies = await Promise.allSettled(Array.from({ length: 8 }, () => svc.confirm(base.slug, user, accepted.quoteId, signal)));
  expect(replies.some((item) => item.status === "fulfilled" && item.value.state === "unknown")).toBe(true);
  expect(providerWrites).toBe(2);
  expect(alerts).toHaveLength(1);
  expect(await svc.state(base.slug, user, signal)).toMatchObject({ state: "unknown", activePlan: "team_usd_monthly", seats: 3 });
  await expect(svc.preview(base.slug, user, change, signal)).rejects.toMatchObject({ code: "paddle-change-pending" });
  expect(await svc.confirm(base.slug, user, accepted.quoteId, signal)).toEqual({ state: "unknown" });
  expect(providerWrites).toBe(2);

  // The provider may have accepted after sending the transport error; only an ordinary isolated webhook resolves it.
  const beforeHook = await svc.state(base.slug, user, signal);
  expect(beforeHook.state).toBe("unknown");
  applied = true;
  unknown = false;
  const secret = "sandbox-fixture-only-not-production";
  const inbox = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist: createPaddleEventInbox(system) });
  const worker = new PaddleEventWorker({ getDb: system });
  const eventId = "evt_charge_proof";
  const body = JSON.stringify({ event_id: eventId, notification_id: "ntf_fixture", event_type: "subscription.updated",
    occurred_at: new Date().toISOString(), data: makeSubscription(businessPrice) });
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac("sha256", secret).update(ts + ":" + body).digest("hex");
  expect((await inbox.request(PADDLE_WEBHOOK_PATH, {
    method: "POST", body, headers: { "Paddle-Signature": "ts=" + ts + ";h1=" + mac, "Content-Type": "application/json" },
  })).status).toBe(200);
  expect((await svc.state(base.slug, user, signal)).state).toBe("unknown");
  expect(await worker.runOnce()).toBe("processed");
  expect(await svc.state(base.slug, user, signal)).toMatchObject({ state: "applied", activePlan: "business_usd_monthly", seats: 3 });
  await expect(svc.preview(base.slug, user, { kind: "plan", tier: "team" }, signal)).rejects.toMatchObject({ code: "paddle-change-period-end-unavailable" });
  const add = await svc.preview(base.slug, user, { kind: "seats", seats: 4 }, signal);
  expect(add).toMatchObject({ seats: 4, planCode: "business_usd_monthly" });
  expect(await svc.confirm(base.slug, user, add.quoteId, signal)).toEqual({ state: "accepted" });
  expect(providerWrites).toBe(3);

  const canceled = JSON.stringify({ event_id: "evt_terminal_test_cancel", notification_id: "ntf_cancel_fixture",
    event_type: "subscription.canceled", occurred_at: new Date(Date.now() + 1_000).toISOString(),
    data: { ...makeSubscription(businessPrice, 4), status: "canceled", items: [], current_billing_period: null },
  });
  const cancelMac = createHmac("sha256", secret).update(ts + ":" + canceled).digest("hex");
  expect((await inbox.request(PADDLE_WEBHOOK_PATH, {
    method: "POST", body: canceled, headers: { "Paddle-Signature": "ts=" + ts + ";h1=" + cancelMac, "Content-Type": "application/json" },
  })).status).toBe(200);
  expect(await worker.runOnce()).toBe("processed");
  const [left, event] = await (await system()).query<unknown[]>(`
    SELECT * FROM ONLY $attempt;
    SELECT state FROM ONLY $eventId;
  `, { attempt: new RecordId("paddle_sandbox_change_attempt", subscriptionId),
    eventId: new RecordId("billing_event_state", ["sandbox", "evt_terminal_test_cancel"]) }).collect();
  expect(left).toBeUndefined();
  expect(event).toMatchObject({ state: "processed" });
  expect(providerWrites).toBe(3);
});
