import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { DateTime, RecordId, Surreal, Table, type SurrealSession } from "surrealdb";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { ensureSystemSchema } from "../db/system-schema";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { STREAM_SAMPLE_RATE } from "../meeting/transcribe-providers";
import { createHostedTranscriptionUsageRoutes } from "../routes/hosted-transcription-usage";
import { createPaddleWebhookRoutes, PADDLE_WEBHOOK_PATH } from "../routes/paddle-webhook";
import { createWorkspaceBillingRoutes } from "../routes/workspace-billing";
import { createPaddleCheckoutService, paddleCheckoutClaimId } from "./paddle-checkout";
import { PaddleEventWorker } from "./paddle-event-worker";
import { createPaddleEventInbox, createPaddleEventStore, parsePaddleEvent, type PaddleEnvironment } from "./paddle-store";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const localTest = enabled ? test : test.skip;
const root = new Surreal();
const namespace = `workspace_billing_${randomUUID().replaceAll("-", "")}`;
const sessions = new Map<string, SurrealSession>();
const periodStart = "2026-11-28T00:00:00Z";
const periodEnd = "2026-12-28T00:00:00Z";
const latest = "2026-12-01T00:00:00.000002Z";
const customerId = `ctm_${"a".repeat(26)}`;
const subscriptionId = `sub_${"a".repeat(26)}`;
const apiKey = "fixture";
const upstreamCalls: { url: URL; init: RequestInit }[] = [];
let upstreamFailure = false;

async function getDb(database: string): Promise<SurrealSession> {
  const existing = sessions.get(database);
  if (existing) return existing;
  const session = await root.forkSession();
  await session.use({ namespace, database });
  sessions.set(database, session);
  return session;
}

const routes = createWorkspaceBillingRoutes({
  getDb,
  config: { PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: apiKey },
  requireUser: () => async (c, next) => {
    const subject = c.req.header("X-Fixture-Subject") ?? "owner";
    // 模拟所有人都持有尚未更新的 admin token。权限应以数据库中的当前角色为准。
    c.set("user", { subject, raw: { sub: subject, db: "ws_paid", ac: "admin", RL: ["Owner"] }, rawToken: "fixture" });
    await next();
  },
  fetcher: async (url, init) => {
    upstreamCalls.push({ url, init });
    if (upstreamFailure) return new Response("fixture upstream error", { status: 403 });
    return Response.json({
      data: {
        customer_id: customerId,
        urls: { general: { overview: `https://sandbox-customer-portal.paddle.com/cpl_fixture?token=fixture-${upstreamCalls.length}` } },
      },
    }, { status: 201 });
  },
});
const app = new Hono<AppBindings>().onError(handleError).route("/", routes);
const store = createPaddleEventStore(() => getDb("_system"));
const request = (slug: string, subject: string, portal = false) =>
  app.request(`/api/workspaces/${slug}/billing${portal ? "/portal-session" : ""}`, {
    method: portal ? "POST" : "GET",
    headers: { "X-Fixture-Subject": subject },
  });

async function addWorkspace(slug: string) {
  const system = await getDb("_system");
  const workspace = new RecordId("workspace", slug);
  const database = `ws_${slug}`;
  await system.insert(new Table("workspace"), {
    id: workspace, db_name: database, owner_subject: "owner", slug, name: slug, status: "active",
  });
  const target = await getDb(database);
  const subjects = [
    { subject: "owner", role: "admin", admin: true },
    { subject: "admin", role: "admin", admin: true },
    { subject: "member", role: "participant", admin: false },
    { subject: "demoted", role: "admin", admin: false },
    { subject: "disabled", role: "admin", admin: true, disabled: DateTime.now() },
    { subject: "stale_index", role: "admin", admin: true, indexDisabled: DateTime.now() },
  ] as const;
  await system.insert(new Table("user_workspace_index"), subjects.map(({ subject, role, ...member }) => ({
    workspace, db_name: database, subject, role,
    disabled_at: "indexDisabled" in member ? member.indexDisabled : undefined,
  })));
  await target.insert(new Table("user"), subjects.map(({ subject, admin, ...member }) => ({
    subject, kind: "human", is_admin: admin,
    disabled_at: "disabled" in member ? member.disabled : undefined,
  })));
  return workspace;
}

async function deliver(
  eventId: string, type: string, data: Record<string, unknown>,
  occurredAt = latest, environment: PaddleEnvironment = "sandbox",
) {
  const event = parsePaddleEvent({
    event_id: eventId, event_type: type, occurred_at: occurredAt, notification_id: `ntf_${eventId}`, data,
  });
  if (!event) throw new Error("Invalid test fixture");
  await store(environment, event);
}

const subscription = {
  id: subscriptionId, status: "active", customer_id: customerId,
  current_billing_period: { starts_at: periodStart, ends_at: periodEnd },
  next_billed_at: "2026-12-26T08:00:00Z",
  scheduled_change: { action: "cancel", effective_at: periodEnd },
  custom_data: { plan_code: "untrusted_checkout_label" },
  items: [{
    quantity: 7, recurring: true, price: {
      id: "pri_fixture", type: "standard", custom_data: { plan_code: "business_usd_monthly" },
      billing_cycle: { interval: "month", frequency: 1 },
    },
  }],
};

async function bindSubscription(id: string, workspace: RecordId, environment: PaddleEnvironment = "sandbox") {
  const system = await getDb("_system");
  const billingAccount = new RecordId("billing_account", workspace.id);
  await system.update(new RecordId("billing_subscription", [environment, id])).merge({
    quota_claim: {
      workspace, billing_account: billingAccount, customer_id: customerId,
      claimed_by_subject: "operator", claimed_at: DateTime.now(),
    },
  });
}

function transaction(id: string, sub: string | null = subscriptionId, grandTotalTax?: string) {
  return {
    id, status: "completed", customer_id: customerId, subscription_id: sub, currency_code: "USD",
    details: { totals: { grand_total: "2000", grand_total_tax: grandTotalTax, total: "2500", tax: "200", earnings: "fixture" } },
  };
}

beforeAll(async () => {
  if (!enabled) return;
  await root.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
    authentication: {
      username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
      password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
    },
  });
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect();
  await root.use({ namespace });
  await ensureSystemSchema(root, { namespace });
  await seedQuotaPlans({ namespace, getDbSession: async () => {
    const system = await getDb("_system");
    return { query: <T = unknown>(sql: string, params?: Record<string, unknown>) => system.query(sql, params).collect() as Promise<T> };
  } });
  const paid = await addWorkspace("paid");
  const empty = await addWorkspace("empty");
  await deliver("evt_workspace_billing_sub", "subscription.updated", subscription);
  await bindSubscription(subscriptionId, paid);
  const system = await getDb("_system");
  const billingAccount = new RecordId("billing_account", paid.id);
  await system.insert(new Table("billing_account"), {
    id: billingAccount, account_key: "paid_fixture", name: "Paid fixture", kind: "team", status: "active",
  });
  await system.insert(new Table("billing_account_member"), {
    billing_account: billingAccount, subject: "admin", role: "admin", status: "active",
  });
  for (const id of ["txn_draft_first", "txn_draft_retry"]) {
    await deliver(`evt_workspace_billing_${id}`, "transaction.updated", { ...transaction(id, null), status: "draft" });
  }
  await deliver("evt_workspace_billing_tx", "transaction.completed", transaction("txn_paid", subscriptionId, "170"), "2026-12-02T12:00:00Z");
  await deliver("evt_workspace_billing_tx_older", "transaction.paid", transaction("txn_older", null), periodStart);
  await deliver("evt_workspace_billing_tx_completed", "transaction.completed", transaction("txn_older"), "2026-11-29T12:00:00Z");
  await deliver("evt_workspace_billing_live", "subscription.updated", subscription, latest, "production");
  await bindSubscription(subscriptionId, empty, "production");
  await deliver("evt_workspace_billing_live_tx", "transaction.completed", transaction("txn_live"), latest, "production");
  await deliver("evt_workspace_billing_old_sub", "subscription.updated", {
    ...subscription, id: "sub_same_workspace_canceled", status: "canceled",
  }, "2026-12-03T00:00:00Z");
  await bindSubscription("sub_same_workspace_canceled", paid);
}, 30_000);

afterAll(async () => {
  if (!enabled) return;
  try {
    if (root.isConnected) await root.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`).collect();
  } finally {
    await root.close();
  }
});

localTest("转录用量只向有效成员返回当前月池化额度，不改写账本", async () => {
  const system = await getDb("_system");
  const workspace = await addWorkspace("transcription");
  const account = new RecordId("billing_account", "transcription");
  const source = new RecordId("quota_subscription", "transcription");
  const start = new DateTime("2026-01-31T00:00:00Z");
  const end = new DateTime("2027-01-31T00:00:00Z");
  const samplesPerHour = 3600 * STREAM_SAMPLE_RATE;
  const current = new RecordId("hosted_transcription_usage", ["ws_transcription", String(source), "2026-02-28T00:00:00.000Z"]);
  const previous = new RecordId("hosted_transcription_usage", ["ws_transcription", String(source), "2026-01-31T00:00:00.000Z"]);
  await system.insert(new Table("billing_account"), {
    id: account, account_key: "transcription", name: "Transcription", kind: "team", status: "active",
  });
  await system.insert(new Table("quota_subscription"), {
    id: source, billing_account: account, source: "provider", status: "active", revision: 1,
    current_period_start: start, current_period_end: end, correlation_id: "fixture",
  });
  await system.insert(new Table("quota_subscription_item"), {
    subscription: source, workspace, active_workspace: workspace, status: "active", revision: 1,
    effective_from: start, effective_until: end, seat_quantity: 3, correlation_id: "fixture",
    plan_revision: new RecordId("quota_plan_revision", "max_v4"),
    product_plan_revision: new RecordId("product_plan_revision", "hosted_business_v1"),
  });
  await system.insert(new Table("hosted_transcription_usage"), { id: previous, samples: 45 * samplesPerHour });

  const usageApp = new Hono<AppBindings>().onError(handleError).route("/", createHostedTranscriptionUsageRoutes({
    getDb, now: () => new Date("2026-03-01T00:00:00Z"),
    requireUser: () => async (c, next) => {
      c.set("user", { subject: c.req.header("X-Fixture-Subject") ?? "member", raw: {}, rawToken: "fixture" });
      await next();
    },
  }));
  const read = (slug = "transcription", subject = "member") => usageApp.request(
    `/api/workspaces/${slug}/transcription-usage`, { headers: { "X-Fixture-Subject": subject } },
  );

  const zero = await read();
  expect(zero.status).toBe(200);
  expect(zero.headers.get("cache-control")).toContain("no-store");
  expect(await zero.json()).toEqual({ usage: { usedHours: 0, totalHours: 45, exhausted: false } });
  const [newRow] = await system.query("SELECT * FROM ONLY $id;", { id: current }).collect();
  expect(newRow).toBeUndefined();
  await system.insert(new Table("hosted_transcription_usage"), { id: current, samples: 45 * samplesPerHour });
  expect(await (await read()).json()).toEqual({ usage: { usedHours: 45, totalHours: 45, exhausted: true } });
  expect(await (await read("empty")).json()).toEqual({ usage: null });
  for (const subject of ["disabled", "stale_index", "outsider"]) {
    expect((await read("transcription", subject)).status).toBe(404);
  }
});

localTest("只允许仍在任的目标工作区管理员访问两个接口", async () => {
  for (const subject of ["member", "demoted", "disabled", "stale_index", "outsider"]) {
    for (const portal of [false, true]) {
      const response = await request("paid", subject, portal);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  }
  expect(upstreamCalls).toHaveLength(0);
  expect((await request("unknown", "owner")).status).toBe(403);
  const withOidc = new Hono<AppBindings>().onError(handleError).route("/", createWorkspaceBillingRoutes({ getDb }));
  expect((await withOidc.request("/api/workspaces/paid/billing")).status).toBe(401);
});

localTest("返回当前绑定、账期和实际下次扣费，仅包含当前环境与订阅的最新交易", async () => {
  const response = await request("paid", "admin");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({
    canManageSubscription: true,
    subscription: {
      planCode: "business_usd_monthly", seats: 7, status: "active", scheduledCancellation: true,
      currentPeriodStart: "2026-11-28T00:00:00.000Z", currentPeriodEnd: "2026-12-28T00:00:00.000Z",
      nextBilledAt: "2026-12-26T08:00:00.000Z",
      cancellationAt: "2026-12-28T00:00:00.000Z",
    },
    transactions: [
      { id: "txn_paid", amountMinor: "2000", taxMinor: "170", currency: "USD", status: "completed",
        occurredAt: "2026-12-02T12:00:00.000Z", refunds: [] },
      { id: "txn_older", amountMinor: "2000", taxMinor: "200", currency: "USD", status: "completed",
        occurredAt: "2026-11-29T12:00:00.000Z", refunds: [] },
    ],
  });
  expect(await (await request("empty", "owner")).json()).toEqual({ subscription: null, transactions: [], canManageSubscription: false });
  expect((await request("empty", "owner", true)).status).toBe(403);
});

localTest("每次点击都按已绑定客户创建全新的门户会话，且不泄露 Paddle 错误内容", async () => {
  const first = await request("paid", "owner", true);
  const second = await request("paid", "admin", true);
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("private, no-store");
  expect(second.status).toBe(200);
  expect(await first.json()).not.toEqual(await second.json());
  expect(upstreamCalls).toHaveLength(2);
  for (const { url, init } of upstreamCalls) {
    expect(url.href).toBe(`https://sandbox-api.paddle.com/customers/${customerId}/portal-sessions`);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
  }
  upstreamFailure = true;
  try {
    const failure = await request("paid", "admin", true);
    expect(failure.status).toBe(502);
    expect(await failure.json()).toEqual({ error: {
      code: "paddle-portal-permission",
      message: "请检查当前环境的 Paddle API 密钥是否具有 customer_portal_session.write 权限。",
    } });
  } finally {
    upstreamFailure = false;
  }
});

localTest("工作区管理员没有该账单账户权限时只能查看；认领客户不匹配时连所有者也不能开门户", async () => {
  const system = await getDb("_system");
  const account = new RecordId("billing_account", "paid");
  const binding = new RecordId("billing_subscription", ["sandbox", subscriptionId]);
  const callCount = upstreamCalls.length;
  await system.query("UPDATE billing_account_member SET status = 'revoked' WHERE billing_account = $account AND subject = 'admin';", { account }).collect();
  try {
    expect(await (await request("paid", "admin")).json()).toMatchObject({ canManageSubscription: false });
    expect((await request("paid", "admin", true)).status).toBe(403);
    expect(await (await request("paid", "owner")).json()).toMatchObject({ canManageSubscription: true });

    await system.query("UPDATE $binding SET quota_claim.customer_id = 'ctm_other';", { binding }).collect();
    expect(await (await request("paid", "owner")).json()).toMatchObject({ canManageSubscription: false });
    expect((await request("paid", "owner", true)).status).toBe(403);
    expect(upstreamCalls).toHaveLength(callCount);
  } finally {
    await system.query(`
      UPDATE $binding SET quota_claim.customer_id = $customerId;
      UPDATE billing_account_member SET status = 'active' WHERE billing_account = $account AND subject = 'admin';
    `, { binding, customerId, account }).collect();
  }
});

localTest("历史旧结账回执仍可证明待付款归属；未知或冲突不发门户会话", async () => {
  const workspace = await addWorkspace("portalretry");
  await addWorkspace("portalretryother");
  const fixtureCustomer = `ctm_${"b".repeat(26)}`;
  const fixtureSub = `sub_${"b".repeat(26)}`;
  const getSystem = () => getDb("_system");
  const user = { subject: "owner", email: "owner@example.test", raw: { email_verified: true }, rawToken: "fixture" };
  const system = await getSystem();
  async function legacyReceipt(slug: string, subject = user.subject) {
    const token = randomBytes(32).toString("base64url");
    await system.query(`
      LET $workspace = SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1;
      LET $account = SELECT VALUE id FROM ONLY billing_account WHERE account_key = "personal:" + $subject LIMIT 1;
      CREATE ONLY $id SET workspace = $workspace, billing_account = $account, subject = $subject,
        customer_id = $customer, environment = "sandbox", issued_at = time::now(), expires_at = time::now() + 30m;
    `, { id: paddleCheckoutClaimId(token), slug, subject, customer: fixtureCustomer }).collect();
    return token;
  }
  await system.query(`
    FOR $subject IN ["owner", "admin"] {
      LET $account = (INSERT INTO billing_account {
        account_key: "personal:" + $subject, name: $subject, kind: "personal", status: "active",
      } ON DUPLICATE KEY UPDATE account_key = account_key RETURN AFTER)[0];
      INSERT INTO billing_account_member { billing_account: $account.id, subject: $subject, role: "owner", status: "active" }
        ON DUPLICATE KEY UPDATE role = role RETURN NONE;
    };
  `).collect();
  const legitimate = await legacyReceipt("portalretry");
  const other = await legacyReceipt("portalretryother");
  const otherAccount = await legacyReceipt("portalretry", "admin");
  const secret = "fixture-portal-scope";
  const intake = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist: createPaddleEventInbox(getSystem) });
  const worker = new PaddleEventWorker({ getDb: getSystem });
  const db = await getSystem();
  const [account] = await db.query<[RecordId]>(
    "SELECT VALUE id FROM ONLY billing_account WHERE account_key = 'personal:owner' LIMIT 1;",
  ).collect();
  await deliver("evt_portalretry_subscription", "subscription.updated", { ...subscription, id: fixtureSub, customer_id: fixtureCustomer });
  await db.update(new RecordId("billing_subscription", ["sandbox", fixtureSub])).merge({
    quota_claim: { workspace, billing_account: account, customer_id: fixtureCustomer, claimed_by_subject: user.subject, claimed_at: DateTime.now() },
  });
  let portalCalls = 0;
  const fixtureRoutes = createWorkspaceBillingRoutes({
    getDb,
    config: { PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: apiKey },
    requireUser: () => async (c, next) => {
      c.set("user", user);
      await next();
    },
    fetcher: async () => {
      portalCalls++;
      return Response.json({
        data: { customer_id: fixtureCustomer, urls: {
          general: { overview: "https://sandbox-customer-portal.paddle.com/cpl_fixture?token=test" },
        } },
      }, { status: 201 });
    },
  });
  const fixtureApp = new Hono<AppBindings>().onError(handleError).route("/", fixtureRoutes);
  const billing = () => fixtureApp.request("/api/workspaces/portalretry/billing");
  const portal = () => fixtureApp.request("/api/workspaces/portalretry/billing/portal-session", { method: "POST" });

  async function notify(name: string, claim?: string, overrides: Record<string, unknown> = {}, type = "transaction.ready",
    occurredAt = new Date().toISOString()) {
    const eventId = `evt_portalretry_${name}_${randomUUID()}`;
    const data = {
      ...transaction("txn_" + name, null), customer_id: fixtureCustomer, status: "ready",
      origin: "web", collection_mode: "automatic",
      ...(claim ? { custom_data: { workspace_claim_token: claim } } : {}),
      ...overrides,
    };
    const body = JSON.stringify({ event_id: eventId, notification_id: "ntf_" + eventId, event_type: type, occurred_at: occurredAt, data });
    const ts = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
    const result = await intake.request(PADDLE_WEBHOOK_PATH, {
      method: "POST", body, headers: { "Paddle-Signature": `ts=${ts};h1=${digest}`, "Content-Type": "application/json" },
    });
    expect(result.status).toBe(200);
    expect(await worker.runOnce()).toBe("processed");
    return { occurredAt, record: new RecordId("billing_transaction", ["sandbox", data.id]) };
  }

  await notify("portal_own", undefined, { status: "draft" }, "transaction.created");
  const own = await notify("portal_own", legitimate, {}, "transaction.updated");
  await notify("portal_own", legitimate, {}, "transaction.ready", own.occurredAt);
  expect(await (await billing()).json()).toMatchObject({ canManageSubscription: true, transactions: [] });
  expect((await portal()).status).toBe(200);
  expect(portalCalls).toBe(1);

  for (const [name, claim, overrides, at] of [
    ["portal_unknown", undefined, {}, undefined],
    ["portal_other", other, {}, undefined],
    ["portal_other_account", otherAccount, {}, undefined],
    ["portal_paid_without_sub", legitimate, { status: "paid" }, undefined],
    ["portal_invoice", legitimate, { collection_mode: "manual", origin: "api" }, undefined],
    ["portal_before_claim", legitimate, {}, "2026-11-01T00:00:00.000Z"],
    ["portal_expired_claim", legitimate, {}, new Date(Date.now() + 3_600_000).toISOString()],
    ["portal_canceled_unknown", undefined, { status: "canceled" }, undefined],
  ] as const) {
    const { record } = await notify(name, claim, overrides, "transaction.updated", at);
    expect(await (await billing()).json()).toMatchObject({ canManageSubscription: false, transactions: [] });
    expect((await portal()).status).toBe(403);
    expect(portalCalls).toBe(1);
    await db.delete(record);
  }

  const first = await notify("portal_conflict", legitimate);
  await notify("portal_conflict", other, { subscription_id: "sub_other_fixture" }, "transaction.updated", first.occurredAt);
  expect(await (await billing()).json()).toMatchObject({ canManageSubscription: false, transactions: [] });
  expect((await portal()).status).toBe(403);
  expect(portalCalls).toBe(1);
});

localTest("门户只接受同工作区准确绑定的固定交易证据；已独立取消的原交易不会误挡", async () => {
  const db = await getDb("_system");
  const workspace = await addWorkspace("portal_fixed");
  await addWorkspace("portal_fixed_elsewhere");
  const customer = "ctm_" + "d".repeat(26);
  const price = "pri_" + "d".repeat(26);
  const providerTransactions = new Map<string, string>();
  const checkout = createPaddleCheckoutService({
    environment: "sandbox", enabled: true, getDb: () => getDb("_system"), resolveCustomer: async () => customer,
    provider: {
      create: async ({ intent, customer, price, seats }) => {
        const id = "txn_" + randomUUID().replaceAll("-", "").slice(0, 26);
        providerTransactions.set(id, intent);
        return { id, origin: "api", status: "draft", collection_mode: "automatic", customer_id: customer,
          custom_data: { workspace_checkout_intent: intent }, items: [{ price: { id: price }, quantity: seats }],
          subscription_id: null, payments: [] };
      },
      find: async () => [], get: async () => undefined, cancel: async () => { throw new Error("unexpected fixture call"); },
    },
  });
  await db.query(`
    CREATE ONLY type::record("paddle_hosted_product_price", ["sandbox", $price]) SET
      price_code = "team_usd_annual", product_revision = product_plan_revision:hosted_team_v1;
  `, { price }).collect();
  const user = { subject: "owner", email: "owner@example.test", raw: { email_verified: true }, rawToken: "fixture" };
  const selected = { planCode: "team_usd_annual", seats: 3 };
  const { transactionId: owned } = await checkout.issue("portal_fixed", user, selected);
  const { transactionId: foreign } = await checkout.issue("portal_fixed_elsewhere", user, selected);
  const fixtureSub = "sub_" + "d".repeat(26);
  await deliver("evt_portal_fixed_sub", "subscription.updated", { ...subscription, id: fixtureSub, customer_id: customer });
  const [account] = await db.query<[RecordId]>(
    "SELECT VALUE id FROM ONLY billing_account WHERE account_key = 'personal:owner' LIMIT 1;",
  ).collect();
  await db.update(new RecordId("billing_subscription", ["sandbox", fixtureSub])).merge({
    quota_claim: { workspace, billing_account: account, customer_id: customer, claimed_by_subject: "owner", claimed_at: DateTime.now() },
  });
  const secret = "fixture-fixed-portal-auth";
  const getSystem = () => getDb("_system");
  const intake = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist: createPaddleEventInbox(getSystem) });
  const worker = new PaddleEventWorker({ getDb: getSystem });
  const notify = async (id: string, status: "ready" | "canceled", intent = providerTransactions.get(id)) => {
    const event = { event_id: `evt_portal_fixed_${randomUUID()}`, event_type: "transaction.updated",
      occurred_at: new Date().toISOString(), notification_id: `ntf_${randomUUID()}`, data: {
        ...transaction(id, null), customer_id: customer, status, origin: "api", collection_mode: "automatic",
        custom_data: { workspace_checkout_intent: intent },
      } };
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
    expect((await intake.request(PADDLE_WEBHOOK_PATH, {
      method: "POST", body, headers: { "Paddle-Signature": `ts=${ts};h1=${digest}` },
    })).status).toBe(200);
    expect(await worker.runOnce()).toBe("processed");
  };
  let calls = 0;
  const fixtureApp = new Hono<AppBindings>().onError(handleError).route("/", createWorkspaceBillingRoutes({
    getDb, config: { PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: apiKey },
    requireUser: () => async (c, next) => { c.set("user", user); await next(); },
    fetcher: async () => {
      calls += 1;
      return Response.json({ data: { customer_id: customer,
        urls: { general: { overview: "https://sandbox-customer-portal.paddle.com/cpl_fixture?token=fixture" } } } }, { status: 201 });
    },
  }));
  const portal = () => fixtureApp.request("/api/workspaces/portal_fixed/billing/portal-session", { method: "POST" });
  await notify(owned, "ready");
  expect((await portal()).status).toBe(200);
  expect(calls).toBe(1);
  await notify(foreign, "ready", providerTransactions.get(owned));
  expect((await portal()).status).toBe(403);
  expect(calls).toBe(1);
  await db.delete(new RecordId("billing_transaction", ["sandbox", foreign]));
  await notify(owned, "canceled");
  expect((await portal()).status).toBe(403); // A notification alone does not clear an uncertain cancellation.
  await db.query('UPDATE paddle_checkout_attempt SET state = "canceled" WHERE transaction_id = $id;', { id: owned }).collect();
  expect((await portal()).status).toBe(200);
  expect(calls).toBe(2);
}, 15_000);

localTest("同一客户的其他订阅付款及同时间冲突不得出现在交易列表，门户拒绝跨归属", async () => {
  const another = await addWorkspace("another");
  await deliver("evt_workspace_billing_conflict_a", "transaction.completed", transaction("txn_conflict"));
  await deliver("evt_workspace_billing_conflict_b", "transaction.completed", transaction("txn_conflict", "sub_other_workspace"));
  await deliver("evt_workspace_billing_other", "transaction.completed", transaction("txn_other", "sub_other_workspace"));
  const callCount = upstreamCalls.length;
  expect(await (await request("paid", "admin")).json()).toMatchObject({ canManageSubscription: false });
  expect((await request("paid", "admin", true)).status).toBe(403);
  await deliver("evt_workspace_billing_other_sub", "subscription.updated", {
    ...subscription, id: "sub_other_workspace",
  });
  await bindSubscription("sub_other_workspace", another);
  const response = await request("paid", "owner");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ transactions: [{ id: "txn_paid" }, { id: "txn_older" }] });
  expect((await request("paid", "admin", true)).status).toBe(403);
  expect(upstreamCalls).toHaveLength(callCount);
});

localTest("验签退款只展示最新的已批准调整，订阅状态由 Paddle 取消事件同步", async () => {
  const secret = "fixture-workspace-billing";
  const webhook = (environment: PaddleEnvironment) => createPaddleWebhookRoutes({ environment, secret, persist: store });
  const sandbox = webhook("sandbox");
  const production = webhook("production");
  async function notify(id: string, type: string, occurred_at: string, data: Record<string, unknown>, target = sandbox, signed = true) {
    const body = JSON.stringify({ event_id: id, event_type: type, occurred_at, notification_id: `ntf_${id}`, data });
    const ts = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", signed ? secret : "invalid").update(`${ts}:${body}`).digest("hex");
    const response = await target.request(PADDLE_WEBHOOK_PATH, {
      method: "POST", headers: { "Paddle-Signature": `ts=${ts};h1=${digest}` }, body,
    });
    expect(response.status).toBe(signed ? 200 : 401);
  }

  const approvedAt = "2026-12-04T12:00:00Z";
  const pendingAt = "2026-12-04T11:00:00Z";
  const fullAt = "2026-12-04T13:00:00Z";
  const partial = {
    id: "adj_partial", action: "refund", status: "approved", type: "partial",
    transaction_id: "txn_paid", subscription_id: subscriptionId, customer_id: customerId, currency_code: "USD",
    totals: { total: "600" },
  };
  await notify("evt_refund_invalid", "adjustment.created", fullAt, { ...partial, type: "full" }, sandbox, false);
  await notify("evt_refund_pending", "adjustment.created", pendingAt, { ...partial, status: "pending_approval" });
  await notify("evt_refund_rejected", "adjustment.updated", fullAt, { ...partial, id: "adj_rejected", status: "rejected" });
  await notify("evt_refund_credit", "adjustment.created", fullAt, { ...partial, id: "adj_credit", action: "credit" });
  await notify("evt_refund_other_customer", "adjustment.created", fullAt, { ...partial, id: "adj_other_customer", customer_id: "ctm_other" });
  await notify("evt_refund_other_txn", "adjustment.created", fullAt, { ...partial, id: "adj_other_txn", transaction_id: "txn_other" });
  await notify("evt_refund_production", "adjustment.created", fullAt, { ...partial, id: "adj_live", type: "full" }, production);
  expect(await (await request("paid", "admin")).json()).toMatchObject({
    subscription: { status: "active" },
    transactions: [{ id: "txn_paid", status: "completed", refunds: [] }, { id: "txn_older", status: "completed", refunds: [] }],
  });

  await notify("evt_refund_approved", "adjustment.updated", approvedAt, partial);
  await notify("evt_refund_approved", "adjustment.updated", approvedAt, partial);
  await notify("evt_refund_late_pending", "adjustment.created", pendingAt, { ...partial, status: "pending_approval" });
  await notify("evt_refund_full", "adjustment.created", fullAt, {
    ...partial, id: "adj_full", transaction_id: "txn_older", type: "full", totals: { total: "2000" },
  });
  expect(await (await request("paid", "admin")).json()).toMatchObject({
    subscription: { status: "active", cancellationAt: "2026-12-28T00:00:00.000Z" },
    transactions: [
      { id: "txn_paid", status: "partially_refunded", amountMinor: "2000", refunds: [
        { id: "adj_partial", amountMinor: "600", currency: "USD", occurredAt: "2026-12-04T12:00:00.000Z" },
      ] },
      { id: "txn_older", status: "refunded", refunds: [
        { id: "adj_full", amountMinor: "2000", currency: "USD", occurredAt: "2026-12-04T13:00:00.000Z" },
      ] },
    ],
  });

  await notify("evt_refund_remaining", "adjustment.created", fullAt, {
    ...partial, id: "adj_remaining", totals: { total: "1400" },
  });
  await notify("evt_cancel_removed", "subscription.updated", fullAt, {
    ...subscription, scheduled_change: { action: "pause", effective_at: periodEnd },
  });
  expect(await (await request("paid", "admin")).json()).toMatchObject({
    subscription: { status: "active", scheduledCancellation: false, cancellationAt: null },
    transactions: [
      { id: "txn_paid", status: "refunded", refunds: [{ id: "adj_remaining" }, { id: "adj_partial" }] },
      { id: "txn_older", status: "refunded" },
    ],
  });

  const paymentMethodChange = {
    ...transaction("txn_method_change"), origin: "subscription_payment_method_change",
    details: { totals: { grand_total: "0", grand_total_tax: "0" } },
    payments: [{ payment_method_id: "paym_fixture", method_details: { card: { last4: "4242" } } }],
  };
  await notify("evt_payment_method_ready", "transaction.ready", "2026-12-04T13:20:00Z", {
    ...paymentMethodChange, status: "ready",
  });
  expect(await (await request("paid", "admin")).json()).toMatchObject({
    transactions: [{ id: "txn_paid" }, { id: "txn_older" }],
  });
  await notify("evt_payment_method_change", "transaction.completed", "2026-12-04T13:30:00Z", paymentMethodChange);
  const afterPaymentMethodChange = await (await request("paid", "admin")).json();
  expect(afterPaymentMethodChange).toMatchObject({
    subscription: { status: "active", planCode: "business_usd_monthly", seats: 7 },
    transactions: [{ id: "txn_method_change", status: "completed", amountMinor: "0" }, expect.anything(), expect.anything()],
  });
  expect(JSON.stringify(afterPaymentMethodChange)).not.toContain("paym_fixture");

  await notify("evt_refund_canceled", "subscription.canceled", "2026-12-04T14:00:00Z", {
    ...subscription, status: "canceled", canceled_at: "2026-12-04T13:59:00Z",
    scheduled_change: null, current_billing_period: null, next_billed_at: null,
  });
  await notify("evt_cancel_late_active", "subscription.updated", approvedAt, subscription);
  expect(await (await request("paid", "admin")).json()).toMatchObject({
    subscription: { status: "canceled", scheduledCancellation: false, cancellationAt: "2026-12-04T13:59:00.000Z" },
    transactions: [{ id: "txn_method_change", status: "completed" },
      { id: "txn_paid", status: "refunded" }, { id: "txn_older", status: "refunded" }],
  });
});

localTest("立即恢复计费、换订阅后仍倒序返回全部历史，包含首购与超过 20 笔的交易", async () => {
  const workspace = await addWorkspace("history");
  for (const id of ["sub_history_old", "sub_history_current"]) {
    await deliver("evt_" + id, "subscription.updated", {
      ...subscription, id, status: id.endsWith("old") ? "canceled" : "active",
      current_billing_period: { starts_at: "2026-11-28T14:37:00Z", ends_at: periodEnd },
    });
    await bindSubscription(id, workspace);
  }
  await deliver("evt_history_old", "transaction.completed", transaction("txn_old", "sub_history_old"), "2026-10-28T00:00:00Z");
  await deliver("evt_history_created", "subscription.created", {
    ...subscription, id: "sub_history_current", transaction_id: "txn_buy",
  }, "2026-11-28T13:51:01Z");
  await deliver("evt_history_buy", "transaction.completed", transaction("txn_buy", null), "2026-11-28T13:51:00Z");
  for (let i = 0; i < 21; i++) {
    await deliver("evt_history_" + i, "transaction.completed", transaction("txn_history_" + i, "sub_history_current"),
      "2026-11-28T14:37:" + String(i).padStart(2, "0") + "Z");
  }
  const result = await (await request("history", "owner")).json() as { transactions: { id: string }[] };
  expect(result.transactions.map((row) => row.id)).toEqual([
    ...Array.from({ length: 21 }, (_, i) => "txn_history_" + (20 - i)), "txn_buy", "txn_old",
  ]);
});

localTest("只隐藏零元且未完成的支付方式更新，保留其他待付款及已完成交易", async () => {
  const workspace = await addWorkspace("method-change");
  const id = "sub_method_history";
  await deliver("evt_method_sub", "subscription.updated", { ...subscription, id });
  await bindSubscription(id, workspace);
  for (const [suffix, origin, status, amount] of [
    ["hidden", "subscription_payment_method_change", "ready", "0"],
    ["bill", "subscription_recurring", "ready", "0"],
    ["paid", "subscription_payment_method_change", "completed", "0"],
    ["nonzero", "subscription_payment_method_change", "ready", "100"],
  ] as const) {
    await deliver("evt_method_" + suffix, "transaction." + status, {
      ...transaction("txn_method_" + suffix, id), origin, status, details: { totals: { grand_total: amount } },
    });
  }
  const result = await (await request("method-change", "owner")).json() as { transactions: { id: string }[] };
  expect(result.transactions.map((row) => row.id).sort()).toEqual(["txn_method_bill", "txn_method_nonzero", "txn_method_paid"]);
});


localTest("真实 fork：只向当前工作区原付款管理员确认捕获，刷新不写入认领或额度", async () => {
  const workspace = await addWorkspace("return_paid");
  await addWorkspace("return_other");
  const system = await getDb("_system");
  const billingAccount = new RecordId("billing_account", "return_paid");
  const token = "p".repeat(43);
  const claim = paddleCheckoutClaimId(token)!;
  const id = `txn_${"r".repeat(26)}`;
  const checked = Date.now();
  const paidAt = new Date(checked - 500).toISOString();
  await system.insert(new Table("billing_account"), {
    id: billingAccount, account_key: "payment_return", name: "Return fixture", kind: "team", status: "active",
  });
  await system.insert(new Table("billing_account_member"), ["owner", "admin"].map((subject) => ({
    billing_account: billingAccount, subject, role: "admin", status: "active",
  })));
  await system.insert(new Table("paddle_checkout_claim"), {
    id: claim, workspace, billing_account: billingAccount, subject: "owner", customer_id: customerId,
    environment: "sandbox", issued_at: new DateTime(new Date(checked - 2_000)), expires_at: new DateTime(new Date(checked + 30 * 60_000)),
  });

  const calls: string[] = [];
  let responseStatus = 200;
  const returnApp = new Hono<AppBindings>().onError(handleError).route("/", createWorkspaceBillingRoutes({
    getDb,
    config: { PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: apiKey },
    requireUser: () => async (c, next) => {
      const subject = c.req.header("X-Fixture-Subject");
      if (!subject) return c.json({ error: "unauthenticated" }, 401);
      c.set("user", { subject, raw: {}, rawToken: "fixture" });
      await next();
    },
    fetcher: async (url, init) => {
      expect(init.method).toBe("GET");
      calls.push(url.href);
      return Response.json(responseStatus === 200 ? { data: {
        id, status: "completed", origin: "web", collection_mode: "automatic", customer_id: customerId,
        created_at: new Date(checked - 1_000).toISOString(),
        custom_data: { workspace_claim_token: token },
        payments: [{ status: "captured", captured_at: paidAt }],
      } } : { error: "unavailable" }, { status: responseStatus });
    },
  }));
  const path = (slug: string) => `/api/workspaces/${slug}/billing/checkout-return?reference=${claim.id}&transaction=${id}`;
  const read = (slug: string, subject?: string, tail = "") => returnApp.request(path(slug) + tail,
    { headers: subject ? { "X-Fixture-Subject": subject } : {} });
  const snapshot = () => system.query(`
    SELECT * FROM ONLY $claim;
    SELECT id FROM billing_transaction WHERE transaction_id = $id;
    SELECT id FROM quota_subscription_item WHERE workspace = $workspace;
  `, { claim, id, workspace }).collect();
  const before = await snapshot();
  expect(before.slice(1)).toEqual([[], []]);

  for (let i = 0; i < 2; i++) {
    const response = await read("return_paid", "owner");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ kind: "received", orderId: id, paidAt });
  }
  expect((await read("return_paid")).status).toBe(401);
  expect((await read("return_paid", "member")).status).toBe(403);
  expect(await (await read("return_paid", "admin")).json()).toEqual({ kind: "none" });
  expect(await (await read("return_other", "owner")).json()).toEqual({ kind: "none" });
  expect(await (await read("return_paid", "owner", `&reference=${claim.id}`)).json()).toEqual({ kind: "none" });
  expect(calls).toEqual(Array(2).fill(`https://sandbox-api.paddle.com/transactions/${id}`));

  responseStatus = 503;
  expect((await read("return_paid", "owner")).status).toBe(503);
  await system.query('UPDATE billing_account_member SET role = "viewer" WHERE billing_account = $billingAccount AND subject = "owner";', { billingAccount }).collect();
  expect(await (await read("return_paid", "owner")).json()).toEqual({ kind: "none" });
  expect(calls).toHaveLength(3);
  expect(await snapshot()).toEqual(before);
});
