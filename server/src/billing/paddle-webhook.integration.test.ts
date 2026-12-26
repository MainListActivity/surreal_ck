import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { claimCsvCell } from "@surreal-ck/shared/claims-portal";
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { MiddlewareHandler } from "hono";
import {
  assertPreparedPaddleEventFixture, measurePaddleFixtureStep, paddleEventFixtureRpc,
  requirePreparedPaddleEventFixtureName, seedPaddleEventFixture,
} from "../../test/paddle-event-queue-fixture";
import { DateTime, RecordId, StringRecordId, Surreal } from "surrealdb";
import { AiAllowanceService } from "../ai-allowance/service";
import { ensurePlatformContentSchema } from "../content/schema";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { runMigrationSqlWithConflictRetry } from "../db/migration-sql-retry";
import { ensureSystemSchema } from "../db/system-schema";
import { SurrealQuotaControlPlaneStore } from "../quota/control-plane-store";
import { SurrealEntitlementRefreshService } from "../quota/entitlement-refresh";
import { SurrealQuotaLifecycleStore } from "../quota/lifecycle-store";
import { SurrealLifecycleBoundarySweepHandler } from "../quota/lifecycle-sweep";
import { SubscriptionEntitlementCascade } from "../quota/subscription-cascade";
import { operatorIntentDigest, type OperatorIntentSubmission } from "../quota/subscription-lifecycle";
import { QuotaReconciler } from "../quota/reconciler";
import { MaterializationWorker } from "../quota/sweeps";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { ProductEntitlementService } from "../product-entitlement/service";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { createMemberRoutes } from "../routes/members";
import { createPaddleCheckoutRoutes } from "../routes/paddle-checkout";
import { createPaddleWebhookRoutes } from "../routes/paddle-webhook";
import { createMemberManager } from "../workspaces/member-manager";
import { isWorkspaceReadOnly } from "../workspaces/workspace-write-access";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { claimPaddlePurchase } from "./paddle-claim";
import { dispatchPaddleChargebackAlerts } from "./paddle-chargeback";
import { paddleHostedEnvironment, type PaddleEnvironment } from "./paddle-api";
import { createPaddleCheckoutService, paddleCheckoutClaimId } from "./paddle-checkout";
import { PaddleEventWorker, SELECT_PADDLE_EVENT_CANDIDATE } from "./paddle-event-worker";
import { createPaddleEventInbox, createPaddleEventProcessor, createPaddleEventStore } from "./paddle-store";
import { backfillUnboundPaddleProduct, inventoryUnboundPaddleProducts } from "./paddle-product-backfill";
import { createHostedTranscriptionQuotaFactory, HostedTranscriptionQuota, readHostedTranscriptionUsage } from "../meeting/hosted-transcription-quota";
import { STREAM_SAMPLE_RATE } from "../meeting/transcribe-providers";
import { listPendingPaddleClaims } from "../ops/legal-billing";
import { countStalePaidEntitlements, loadRecordedPaddleEventIds, startPaddleReconciliationLoop } from "./paddle-reconciliation";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const localTest = test.skipIf(!enabled);
const preparedFixture = process.env.PADDLE_EVENT_QUEUE_TIKV_NAMESPACE;
const namespace = preparedFixture !== undefined ? requirePreparedPaddleEventFixtureName(preparedFixture) : `paddle_billing_${crypto.randomUUID().replaceAll("-", "")}`;
const db = new Surreal();
const secret = "fixture-paddle-webhook";
const persist = createPaddleEventStore(async () => db, {
  alertAdjustment: async () => {},
  alertChargeback: async () => {},
});
const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist });
const production = createPaddleWebhookRoutes({ environment: "production", secret, persist: createPaddleEventStore(async () => db, { liveAutoProvision: "off" }) });
const liveAlerts: OpsAlert[] = [];
const liveProduction = createPaddleWebhookRoutes({ environment: "production", secret, persist: createPaddleEventStore(async () => db, {
  liveAutoProvision: "on", alert: async (alert) => { liveAlerts.push(alert); },
}) });
const queryClient = {
  async query<T = unknown>(sql: string, params?: Record<string, unknown>): Promise<T> {
    return await db.query(sql, params).collect() as T;
  },
};

beforeAll(async () => {
  if (!enabled) return;
  if (preparedFixture !== undefined) {
    const url = paddleEventFixtureRpc(process.env.SURREAL_PROVISIONING_TIKV_HTTP);
    await measurePaddleFixtureStep("hook-connect-and-verify", async () => {
      await db.connect(url, { authentication: { username: "root", password: "root" }, reconnect: false });
      await db.use({ namespace, database: "_system" });
      await assertPreparedPaddleEventFixture(db);
      // 拒付会在同一业务事务内更新内容授权投影。与内存夹具使用相同的正式 schema。
      await ensurePlatformContentSchema(db, { namespace });
      await db.use({ namespace, database: "_system" });
    });
    return;
  }
  await db.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
    authentication: {
      username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
      password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
    },
  });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect();
  await db.use({ namespace });
  await ensureSystemSchema(db, { namespace });
  await ensurePlatformContentSchema(db, { namespace });
  await db.use({ database: "_system" });
  await seedPaddleEventFixture(db, namespace);
}, 30_000);

afterAll(async () => {
  if (!enabled) return;
  try {
    if (db.isConnected) await db.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`).collect();
  } finally {
    await db.close();
  }
});

const occurredAt = "2026-12-03T00:00:00.000002Z";
const older = "2026-12-03T00:00:00.000001Z";

function deliver(eventId: string, type: string, occurred: string, data: Record<string, unknown>, notificationId = `ntf_${eventId}`, target = app) {
  const body = JSON.stringify({
    event_id: eventId, event_type: type, occurred_at: occurred, notification_id: notificationId, data,
  });
  const ts = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
  return target.request("/api/billing/paddle/webhook", {
    method: "POST",
    headers: { "Paddle-Signature": `ts=${ts};h1=${digest}`, "Content-Type": "application/json" },
    body,
  });
}

localTest("重复 event_id 保留首次通知，旧交易与同时发生的事件不回退快照", async () => {
  const transaction = {
    id: "txn_ordered",
    status: "completed",
    customer_id: "ctm_fixture",
    currency_code: "EUR",
    details: { totals: { total: "1200", tax: "200", fee: null } },
    custom_data: { plan_code: "pc_license_eur", items: [{ name: "私有云", extra: null }] },
    address: { country_code: "DE", first_line: "Fixture Street" },
  };
  const early = { ...transaction, status: "ready" };
  expect((await deliver("evt_tx_initial", "transaction.ready", older, early)).status).toBe(200);
  expect((await deliver("evt_tx_latest", "transaction.completed", occurredAt, transaction)).status).toBe(200);
  expect((await deliver("evt_tx_latest", "transaction.updated", "2026-12-04T00:00:00Z", early, "ntf_duplicate")).status).toBe(200);
  expect((await deliver("evt_tx_old", "transaction.ready", older, early)).status).toBe(200);
  expect((await deliver("evt_tx_same_time", "transaction.updated", "2026-12-03T01:00:00.000002+01:00", early)).status).toBe(200);

  const [events, transactions] = await db.query<[{ received_at: DateTime }[], unknown[]]>(`
    SELECT * FROM billing_event WHERE event_id = "evt_tx_latest";
    SELECT * FROM billing_transaction WHERE transaction_id = "txn_ordered";
  `).collect();
  expect(events).toHaveLength(1);
  expect(events[0]?.received_at).toBeInstanceOf(DateTime);
  expect(events[0]).toMatchObject({
    event_type: "transaction.completed",
    notification_id: "ntf_evt_tx_latest",
    environment: "sandbox",
    data: transaction,
    occurred_at: new DateTime(occurredAt),
  });
  expect(transactions).toHaveLength(1);
  expect(transactions[0]).toMatchObject({
    status: "completed",
    customer_id: "ctm_fixture",
    currency: "EUR",
    totals: transaction.details.totals,
    plan_code: "pc_license_eur",
    billing_country: "DE",
    occurred_at: new DateTime(occurredAt),
  });
  const [ids] = await db.query<[string[]]>(
    'SELECT VALUE event_id FROM billing_event WHERE event_id IN ["evt_tx_old", "evt_tx_same_time"] ORDER BY event_id;',
  ).collect();
  expect(ids).toEqual(["evt_tx_old", "evt_tx_same_time"]);
});

localTest("并发订阅事件保留最新快照，调整事件只保存原始 data", async () => {
  const subscription = {
    id: "sub_ordered", status: "canceled", customer_id: "ctm_fixture", currency_code: "CNY",
    custom_data: { plan_code: "pc_support" },
  };
  const canceled = () => deliver("evt_sub_latest", "subscription.canceled", occurredAt, subscription);
  const results = await Promise.all([
    canceled(),
    deliver("evt_sub_old", "subscription.activated", older, { ...subscription, status: "active" }),
    canceled(),
  ]);
  expect(results.map((response) => response.status)).toEqual([200, 200, 200]);
  const adjustment = { id: "adj_fixture", subscription_id: subscription.id, status: "approved" };
  expect((await deliver("evt_adjustment", "adjustment.updated", occurredAt, adjustment)).status).toBe(200);

  const [events, subscriptions, adjustments] = await db.query<[string[], unknown[], unknown[]]>(`
    SELECT VALUE event_id FROM billing_event WHERE event_id IN ["evt_sub_latest", "evt_sub_old"] ORDER BY event_id;
    SELECT * FROM billing_subscription WHERE subscription_id = "sub_ordered";
    SELECT VALUE data FROM billing_event WHERE event_id = "evt_adjustment";
  `).collect();
  expect(events).toEqual(["evt_sub_latest", "evt_sub_old"]);
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]).toMatchObject({
    status: "canceled", customer_id: "ctm_fixture", currency: "CNY", plan_code: "pc_support",
    occurred_at: new DateTime(occurredAt),
  });
  expect(adjustments).toEqual([adjustment]);
});

localTest("后续没有地址的交易通知保留结账国家", async () => {
  const transaction = { id: "txn_country_retained", status: "completed" };
  expect((await deliver("evt_country_set", "transaction.completed", older, {
    ...transaction, address: { country_code: "DE" },
  })).status).toBe(200);
  expect((await deliver("evt_country_updated", "transaction.updated", occurredAt, transaction)).status).toBe(200);
  const [rows] = await db.query<[{ billing_country?: string; occurred_at: DateTime }[]]>(
    'SELECT billing_country, occurred_at FROM billing_transaction WHERE transaction_id = "txn_country_retained";',
  ).collect();
  expect(rows).toEqual([{ billing_country: "DE", occurred_at: new DateTime(occurredAt) }]);
});

localTest("快照写入失败时回滚事件并返回 5xx，重试可重新入账", async () => {
  const transaction = { id: "txn_retry", status: "completed", custom_data: null, customer_id: null };
  const send = () => deliver("evt_retry", "transaction.completed", occurredAt, transaction);
  await db.query(`
    DEFINE EVENT paddle_fixture_failure ON TABLE billing_transaction WHEN $after.transaction_id = "txn_retry"
    THEN { THROW "fixture snapshot write failure"; };
  `).collect();
  try {
    expect((await send()).status).toBe(500);
    const [events] = await db.query<[unknown[]]>('SELECT id FROM billing_event WHERE event_id = "evt_retry";').collect();
    expect(events).toHaveLength(0);
  } finally {
    await db.query("REMOVE EVENT paddle_fixture_failure ON TABLE billing_transaction;").collect();
  }
  expect((await send()).status).toBe(200);
  const [transactions] = await db.query<[string[]]>(
    'SELECT VALUE status FROM billing_transaction WHERE transaction_id = "txn_retry";',
  ).collect();
  expect(transactions).toEqual(["completed"]);
});

const day = 86_400_000;
const periodStart = Date.now() - day;
const periodEnd = periodStart + 30 * day;
const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
const hostedAt = (offset: number) => iso(periodStart + offset * 1_000);

function hostedData(id: string, quantity: number, plan = "team_usd_monthly") {
  return {
    id, status: "active", customer_id: "ctm_hosted", currency_code: "USD",
    custom_data: { plan_code: "team_usd_monthly", workspace_id: "workspace:elsewhere" },
    current_billing_period: { starts_at: iso(periodStart), ends_at: iso(periodEnd) },
    items: [{ quantity, recurring: true, price: {
      id: plan.startsWith("business_") ? "pri_hostedbusiness" : "pri_hosted", type: "standard", custom_data: { plan_code: plan },
      billing_cycle: { interval: "month", frequency: 1 },
    } }],
  };
}

async function claimTarget(key: string, assignment?: "trial" | "manual") {
  const workspace = new StringRecordId(`workspace:${key}`);
  const billingAccount = new StringRecordId(`billing_account:${key}`);
  await db.query(`
    CREATE $workspace CONTENT { db_name: $database, owner_subject: "subject:test", slug: $key, name: $key, status: "active" };
    CREATE $billingAccount CONTENT { account_key: $key, name: $key, kind: "team", status: "active" };
    IF $assignment != NONE {
      LET $sub = CREATE ONLY quota_subscription CONTENT {
        billing_account: $billingAccount, source: "manual", status: IF $assignment = "trial" { "trialing" } ELSE { "active" },
        revision: 1, trial_start: IF $assignment = "trial" { $start } ELSE { NONE },
        trial_end: IF $assignment = "trial" { $end } ELSE { NONE }, correlation_id: "fixture"
      };
      CREATE quota_subscription_item CONTENT { subscription: $sub.id, workspace: $workspace, status: "active",
        plan_revision: IF $assignment = "trial" { quota_plan_revision:trial_v4 } ELSE { quota_plan_revision:pro_v1 },
        revision: 1, effective_from: $start, correlation_id: "fixture" };
    };
  `, { workspace, billingAccount, database: `ws_${key}`, key, assignment,
    start: new DateTime(iso(periodStart)), end: new DateTime(iso(periodEnd)) }).collect();
  return { workspace, billingAccount, customerId: "ctm_hosted", actorSubject: "operator:fixture" };
}

async function subscriptionSnapshot(id: string, environment = "sandbox") {
  const [snapshot] = await db.query<[{
    status: string; quota_state?: string; seat_quantity?: number; hosted_price_code?: string; occurred_at: DateTime;
    quota_claim?: { workspace: RecordId; billing_account: RecordId; claimed_by_subject: string; customer_id: string };
  }]>("SELECT * FROM ONLY $id;", { id: new RecordId("billing_subscription", [environment, id]) }).collect();
  return snapshot;
}

localTest("直购的订阅收款后通知公司认领，乱序、并发和重放只发一次", async () => {
  const alerts: OpsAlert[] = [];
  const handler = createPaddleWebhookRoutes({ environment: "sandbox", secret,
    persist: createPaddleEventStore(async () => db, { alertPendingClaim: async alert => { alerts.push(alert); } }),
  });
  for (const suffix of ["early_subscription", "early_payment", "concurrent"]) {
    const subscription = hostedData("sub_" + suffix, 3);
    const transaction = {
      id: "txn_" + suffix, subscription_id: subscription.id, status: "completed",
      customer_id: subscription.customer_id, currency_code: "USD", details: { totals: { total: "14700", grand_total: "14000" } },
    };
    const sendSubscription = () => deliver("evt_sub_" + suffix, "subscription.created", hostedAt(1),
      { ...subscription, transaction_id: transaction.id }, undefined, handler);
    const sendPayment = () => deliver("evt_txn_" + suffix, "transaction.completed", hostedAt(2), transaction, undefined, handler);
    const [first, second] = suffix === "early_payment" ? [sendPayment, sendSubscription] : [sendSubscription, sendPayment];
    const countBefore = alerts.length;
    // 即使共享一个订阅 ID，其他客户的交易也不能触发认领通知。
    expect((await deliver("evt_mismatched_" + suffix, "transaction.completed", hostedAt(0), {
      ...transaction, id: "txn_mismatched_" + suffix, customer_id: "ctm_other",
    }, undefined, handler)).status).toBe(200);
    expect(alerts).toHaveLength(countBefore);
    if (suffix === "concurrent") {
      expect((await Promise.all([sendSubscription(), sendPayment()])).map(response => response.status)).toEqual([200, 200]);
    } else {
      expect((await first()).status).toBe(200);
      expect(alerts).toHaveLength(countBefore);
      expect((await second()).status).toBe(200);
    }
    expect(await subscriptionSnapshot(subscription.id)).toMatchObject({ quota_state: "pending_claim" });
    expect(alerts.slice(countBefore)).toEqual([{
      key: "paddle-pending-claim:sandbox:" + subscription.id,
      severity: "info", title: "Paddle 付款待认领",
      detail: {
        environment: "sandbox", subscriptionId: subscription.id, transactionId: transaction.id,
        customerId: transaction.customer_id, currency: "USD", amountMinor: "14000",
      },
    }]);
    expect((await second()).status).toBe(200);
    expect((await deliver("evt_duplicate_txn_" + suffix, "transaction.completed", hostedAt(3), transaction, undefined, handler)).status).toBe(200);
    expect((await deliver("evt_updated_sub_" + suffix, "subscription.updated", hostedAt(4), subscription, undefined, handler)).status).toBe(200);
    expect(alerts).toHaveLength(countBefore + 1);
  }
}, 15_000);

async function quotaItems(workspace: StringRecordId) {
  const [items] = await db.query<[{
    id: RecordId; status: string; revision: number; plan_revision: RecordId; seat_quantity?: number;
    converted_trial_source?: RecordId; ended_reason?: string; effective_until?: DateTime; product_plan_revision?: RecordId;
  }[]]>("SELECT * FROM quota_subscription_item WHERE workspace = $workspace;", { workspace }).collect();
  return items;
}

localTest("待认领 → 转换试用 → 升席 → 取消，重放及乱序不回退原生配额", async () => {
  const target = await claimTarget("paddle_team", "trial");
  const elsewhere = await claimTarget("elsewhere");
  await db.query("DEFINE DATABASE ws_paddle_team;").collect();
  const initial = hostedData("sub_team", 3);
  const claim = { ...target, subscriptionId: initial.id };
  const sweep = new SurrealLifecycleBoundarySweepHandler(queryClient, new SurrealEntitlementRefreshService(queryClient));
  const native = new SurrealNativeQuotaClient(queryClient);
  const authority = new SurrealQuotaControlPlaneStore(queryClient);
  const worker = new MaterializationWorker(authority, new QuotaReconciler(authority, native), "fixture-paddle");
  const applyPolicy = async (records: number) => {
    expect(await sweep.processPage({ limit: 10, fencingToken: 1 })).toMatchObject({ processed: 1, failed: 0 });
    expect(await worker.runOnce()).toMatchObject({ kind: "processed", reconcile: { kind: "succeeded" } });
    const rule = (await native.info("ws_paddle_team")).policy?.rules.find((entry) =>
      entry.resource === "record" && entry.selector.kind === "regex" && entry.selector.pattern === "^ent_"
    );
    expect(rule?.limit).toEqual({ kind: "finite", value: records });
  };

  expect((await deliver("evt_team_create", "subscription.created", hostedAt(1), initial)).status).toBe(200);
  expect(await subscriptionSnapshot(initial.id)).toMatchObject({ quota_state: "pending_claim", seat_quantity: 3 });
  expect(await quotaItems(elsewhere.workspace)).toEqual([]);
  expect(await quotaItems(target.workspace)).toHaveLength(1);
  expect(await claimPaddlePurchase(db, "sandbox", { ...claim, customerId: "ctm_wrong" })).toBe("customer_mismatch");
  expect(await claimPaddlePurchase(db, "sandbox", claim)).toBe("claimed");
  expect(await claimPaddlePurchase(db, "sandbox", claim)).toBe("claimed");
  expect(await claimPaddlePurchase(db, "sandbox", { ...elsewhere, subscriptionId: initial.id })).toBe("already_bound");
  const items = await quotaItems(target.workspace);
  expect(items).toHaveLength(2);
  expect(items.find((item) => item.status === "ended")?.ended_reason).toBe("paddle_trial_conversion");
  const paid = items.find((item) => item.status === "active");
  expect(paid).toMatchObject({ seat_quantity: 3, revision: 1 });
  expect(paid?.plan_revision.toString()).toBe("quota_plan_revision:max_v4");
  expect(paid?.product_plan_revision?.toString()).toBe("product_plan_revision:hosted_team_v1");
  expect(paid?.converted_trial_source).toBeInstanceOf(RecordId);
  await applyPolicy(5000);
  const workspaceDb = await db.forkSession();
  try {
    await workspaceDb.use({ namespace, database: "ws_paddle_team" });
    await workspaceDb.query(`
      DEFINE TABLE ent_retention SCHEMALESS PERMISSIONS FOR select WHERE $auth != NONE;
      CREATE ent_retention:existing SET name = "客户,甲";
      CREATE user:retained SET subject = "fixture";
      DEFINE ACCESS retained_member ON DATABASE TYPE RECORD
        SIGNIN (SELECT * FROM user WHERE subject = $subject) DURATION FOR SESSION 1h;
    `).collect();
  } finally {
    await workspaceDb.closeSession();
  }

  const upgrade = hostedData(initial.id, 7, "business_usd_monthly");
  const sendUpgrade = () => deliver("evt_team_seats", "subscription.updated", hostedAt(2), upgrade);
  await db.query(`DEFINE EVENT paddle_fixture_item_failure ON TABLE quota_subscription_item
    WHEN $after.seat_quantity = 7 THEN { THROW "fixture item write failure"; };`).collect();
  try {
    expect((await sendUpgrade()).status).toBe(500);
    expect(await subscriptionSnapshot(initial.id)).toMatchObject({ seat_quantity: 3, occurred_at: new DateTime(hostedAt(1)) });
    const [events] = await db.query<[RecordId[]]>("SELECT VALUE id FROM billing_event WHERE event_id = 'evt_team_seats';").collect();
    expect(events).toEqual([]);
  } finally {
    await db.query("REMOVE EVENT paddle_fixture_item_failure ON TABLE quota_subscription_item;").collect();
  }
  expect((await sendUpgrade()).status).toBe(200);
  expect(await subscriptionSnapshot(initial.id)).toMatchObject({ hosted_price_code: "business_usd_monthly", seat_quantity: 7 });
  expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({
    id: paid?.id, plan_revision: paid?.plan_revision, seat_quantity: 7, revision: 2,
    product_plan_revision: new RecordId("product_plan_revision", "hosted_business_v1"),
  });

  const canceled = { ...upgrade, status: "canceled", items: [], current_billing_period: null };
  expect((await deliver("evt_team_cancel", "subscription.canceled", hostedAt(4), canceled)).status).toBe(200);
  expect((await deliver("evt_team_delayed", "subscription.updated", hostedAt(3), upgrade)).status).toBe(200);
  expect((await deliver("evt_team_same_time", "subscription.updated", hostedAt(4), upgrade)).status).toBe(200);
  expect((await deliver("evt_team_cancel", "subscription.updated", hostedAt(5), upgrade)).status).toBe(200);
  expect(await subscriptionSnapshot(initial.id)).toMatchObject({ status: "canceled", occurred_at: new DateTime(hostedAt(4)), quota_state: "claimed" });
  const ended = await quotaItems(target.workspace);
  expect(ended).toHaveLength(2);
  expect(ended.every((item) => item.status === "ended")).toBe(true);
  expect(ended.find((item) => item.ended_reason === "canceled")).toMatchObject({ id: paid?.id, seat_quantity: 7, revision: 3 });
  const ai = new AiAllowanceService({ systemSession: async () => db, workspaceSession: async () => db });
  expect(await ai.entitledActions("ws_paddle_team")).toEqual([]);
  expect(await readHostedTranscriptionUsage(db, "ws_paddle_team", new Date())).toEqual({
    usedHours: 0, totalHours: 0, exhausted: true, unentitled: true,
  });
  await applyPolicy(0);
  const member = new Surreal();
  try {
    await member.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
      namespace, database: "ws_paddle_team",
    });
    await member.signin({ namespace, database: "ws_paddle_team", access: "retained_member", variables: { subject: "fixture" } });
    const [names] = await member.query<[string[]]>("SELECT VALUE name FROM ent_retention;").collect();
    expect(names).toEqual(["客户,甲"]);
    expect(["名称", ...names.map(claimCsvCell)].join("\r\n")).toBe('名称\r\n"客户,甲"');
  } finally {
    await member.close();
  }
}, 15_000);

localTest("手工分配优先，结账提示和正式环境不能提供沙箱资源权益", async () => {
  const target = await claimTarget("paddle_manual", "manual");
  const active = hostedData("sub_manual", 3);
  const wrongPrice = { ...active, items: [{ ...active.items[0], recurring: false }] };
  expect((await deliver("evt_untrusted_price", "subscription.created", hostedAt(20), wrongPrice)).status).toBe(200);
  expect(await subscriptionSnapshot(active.id)).toMatchObject({ quota_state: "pending_claim" });
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("subscription_unavailable");
  expect((await deliver("evt_production", "subscription.updated", hostedAt(21), active, "ntf_production", production)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("subscription_unavailable");
  expect((await deliver("evt_manual_sandbox", "subscription.updated", hostedAt(22), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("blocked_by_assignment");
  expect((await deliver("evt_manual_cancel", "subscription.canceled", hostedAt(23), { ...active, status: "canceled" })).status).toBe(200);
  const items = await quotaItems(target.workspace);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ status: "active", revision: 1 });
  expect(items[0]?.plan_revision.toString()).toBe("quota_plan_revision:pro_v1");
});

localTest("创建和更新退款均按交易 ID 关联，对账只命中同环境已入库事件", async () => {
  const transaction = { id: "txn_refunded", status: "completed", currency_code: "EUR" };
  const refund = {
    id: "adj_refund", action: "refund", transaction_id: transaction.id, status: "pending_approval",
    items: [{ item_id: "txnit_refunded", type: "partial", amount: "300" }],
  };
  const approved = { ...refund, status: "approved" };
  expect((await deliver("evt_refund_transaction", "transaction.completed", older, transaction)).status).toBe(200);
  expect((await deliver("evt_refund_created", "adjustment.created", older, refund)).status).toBe(200);
  expect((await deliver("evt_refund_updated", "adjustment.updated", occurredAt, approved)).status).toBe(200);
  expect((await deliver("evt_refund_updated", "adjustment.updated", occurredAt, approved, "ntf_refund_replayed")).status).toBe(200);

  const [adjustments, snapshots] = await db.query<[unknown[], unknown[]]>(`
    SELECT event_type, notification_id, data, occurred_at FROM billing_event
      WHERE data.transaction_id = $transactionId AND environment = $environment ORDER BY occurred_at;
    SELECT status FROM billing_transaction WHERE transaction_id = $transactionId AND environment = $environment;
  `, { transactionId: transaction.id, environment: "sandbox" }).collect();
  expect(adjustments).toEqual([
    { event_type: "adjustment.created", notification_id: "ntf_evt_refund_created", data: refund, occurred_at: new DateTime(older) },
    { event_type: "adjustment.updated", notification_id: "ntf_evt_refund_updated", data: approved, occurred_at: new DateTime(occurredAt) },
  ]);
  expect(snapshots).toEqual([{ status: "completed" }]);

  const ids = ["evt_refund_created", "evt_refund_updated", "evt_not_delivered"];
  const signal = AbortSignal.timeout(4_000);
  expect((await loadRecordedPaddleEventIds("sandbox", ids, signal, async () => db)).sort()).toEqual(ids.slice(0, 2));
  expect(await loadRecordedPaddleEventIds("production", ids, signal, async () => db)).toEqual([]);
});

const checkoutSubject = "subject:test";
const checkoutCustomer = "ctm_0123456789abcdefghijklmnop";
const checkoutEmail = "checkout@example.test";
const requireCheckoutUser = (): MiddlewareHandler<AppBindings> => async (c, next) => {
  c.set("user", {
    subject: c.req.header("fixture-subject") ?? checkoutSubject,
    email: checkoutEmail,
    rawToken: "fixture",
    raw: c.req.header("fixture-missing-claim") === "1" ? {} : {
      email_verified: c.req.header("fixture-unverified") !== "1",
    },
  });
  await next();
};
function checkoutRoutes(environment: PaddleEnvironment | undefined, onResolveCustomer = () => {}) {
  return createPaddleCheckoutRoutes(createPaddleCheckoutService({
    provider: {
      async create({ intent, customer, price, seats }) {
        return { id: "txn_" + crypto.randomUUID().replaceAll("-", "").slice(0, 26), status: "draft",
          origin: "api", customer_id: customer, collection_mode: "automatic", subscription_id: null,
          custom_data: { workspace_checkout_intent: intent }, items: [{ price: { id: price }, quantity: seats }], payments: [] };
      },
      find: async () => [],
      get: async () => undefined,
      cancel: async () => { throw new Error("unexpected fixture cancellation"); },
    },
    environment,
    enabled: environment !== undefined,
    getDb: async () => db,
    resolveCustomer: async (email) => {
      onResolveCustomer();
      expect(email).toBe(checkoutEmail);
      return checkoutCustomer;
    },
  }), requireCheckoutUser).onError(handleError);
}
const checkoutApi = checkoutRoutes(paddleHostedEnvironment("sandbox", "off"));
const liveCheckoutApi = checkoutRoutes(paddleHostedEnvironment("production", "on"));

async function checkoutTarget(key: string, trial = false) {
  const target = await claimTarget(key, trial ? "trial" : undefined);
  await db.query(`
    INSERT INTO user_workspace_index {
      workspace: $workspace, subject: $subject, email: $email, db_name: $database, role: "admin"
    };
    INSERT INTO billing_account_member { billing_account: $billingAccount, subject: $subject, role: "owner", status: "active" };
  `, { ...target, subject: checkoutSubject, email: checkoutEmail, database: `ws_${key}` }).collect();
  return { ...target, customerId: checkoutCustomer };
}

const issueCheckout = (slug: string, headers?: Record<string, string>, api = checkoutApi) =>
  api.request(`/api/workspaces/${slug}/billing/checkout`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ planCode: "team_usd_annual", seats: 3 }),
  });

/** Seed historic items-based checkout evidence without exposing the retired issuer in application routes. */
async function checkoutToken(slug: string, api = checkoutApi) {
  const token = randomBytes(32).toString("base64url");
  const environment = api === liveCheckoutApi ? "production" : "sandbox";
  const result = await db.query<unknown[]>(`
    LET $workspace = SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1;
    LET $target = fn::paddle_checkout_target($workspace, $subject, $environment);
    IF $target.kind != "eligible" { THROW "legacy fixture target not eligible"; };
    LET $account = IF $target.billing_account != NONE { $target.billing_account } ELSE {
      LET $personal = (INSERT INTO billing_account {
        account_key: "personal:" + $subject, name: $email, kind: "personal", status: "active",
      } ON DUPLICATE KEY UPDATE account_key = account_key RETURN AFTER)[0];
      INSERT INTO billing_account_member {
        billing_account: $personal.id, subject: $subject, role: "owner", status: "active",
      } ON DUPLICATE KEY UPDATE role = role RETURN NONE;
      $personal.id;
    };
    CREATE ONLY $id SET workspace = $workspace, billing_account = $account, subject = $subject,
      customer_id = $customer, environment = $environment, issued_at = time::now(), expires_at = time::now() + 30m;
  `, { slug, subject: checkoutSubject, email: checkoutEmail, customer: checkoutCustomer, environment,
    id: paddleCheckoutClaimId(token) }).collect();
  expect(result.at(-1)).toBeDefined();
  await Bun.sleep(3);
  return token;
}

function hostedCheckoutData(id: string, quantity: number, token?: string) {
  const data = hostedData(id, quantity);
  return {
    ...data,
    customer_id: checkoutCustomer,
    custom_data: { ...data.custom_data, workspace_claim_token: token },
  };
}

localTest("已有 Paddle 欠费订阅即使本地分配已到期也拒绝另开结账", async () => {
  const slug = "checkout_with_overdue_subscription";
  const target = await checkoutTarget(slug);
  const active = hostedCheckoutData("sub_checkout_overdue", 3);
  expect((await deliver("evt_checkout_overdue_active", "subscription.created", hostedAt(10), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  expect((await deliver("evt_checkout_overdue_dunning", "subscription.past_due", hostedAt(11),
    { ...active, status: "past_due" })).status).toBe(200);
  expect((await subscriptionSnapshot(active.id))?.status).toBe("past_due");
  let customerCalls = 0;
  const api = checkoutRoutes("sandbox", () => { customerCalls++; });

  for (const status of ["active", "ended"]) {
    // 宽限过期的本地分配可能尚未或已经归档，但 Paddle 原订阅仍然可恢复。
    await db.query(`
      UPDATE quota_subscription_item SET effective_until = time::now() - 1ms, status = $status
      WHERE workspace = $workspace;`, { workspace: target.workspace, status }).collect();
    const result = await api.request(`/api/workspaces/${slug}/billing/checkout`);
    const outcomes = await Promise.all([issueCheckout(slug, undefined, api), issueCheckout(slug, undefined, api)]);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ available: false });
    expect(outcomes.map((response) => response.status)).toEqual([409, 409]);
    expect((await outcomes[0]!.json() as { error?: { code?: string } }).error?.code).toBe("paddle-checkout-assignment-conflict");
    expect(customerCalls).toBe(0);
  }
}, 15_000);

localTest("IdP 未下发邮箱验证声明时记录告警并区分结账 403", async () => {
  const slug = "self_claim_email_contract";
  const { workspace } = await checkoutTarget(slug, true);
  let customerCalls = 0;
  const dry = checkoutRoutes("sandbox", () => { customerCalls++; });
  const path = `/api/workspaces/${slug}/billing/checkout`;
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  const alert = "[paddle-checkout] IdP 未下发 email_verified claim";
  try {
    const status = (headers?: Record<string,string>) => dry.request(path, { headers });
    const before = await status({ "fixture-unverified": "1" });
    expect(before.headers.get("cache-control")).toBe("no-store");
    expect(await before.json()).toMatchObject({ available: true, emailGate: "unverified" });
    const unverified = await issueCheckout(slug, { "fixture-unverified": "1" }, dry);
    expect(unverified.status).toBe(403);
    expect(await unverified.json()).toEqual({ error: {
      code: "paddle-checkout-email-unverified",
      message: "请先验证登录邮箱，再发起结账。",
    } });
    expect(log).not.toHaveBeenCalledWith(alert);

    expect(await (await status({ "fixture-missing-claim": "1" })).json())
      .toMatchObject({ available: true, emailGate: "missing" });
    const missing = await issueCheckout(slug, { "fixture-missing-claim": "1" }, dry);
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({ error: {
      code: "paddle-checkout-email-unverified",
      message: "登录令牌缺少邮箱验证声明，请联系支持。",
      details: { reason: "email_verified_claim_missing" },
    } });
    expect(log.mock.calls.filter(([message]) => message === alert)).toEqual([[alert]]);
    expect(await (await status()).json()).toMatchObject({ available: true, emailGate: "verified" });
    expect(customerCalls).toBe(0);
    const [claims] = await db.query<[unknown[]]>(
      "SELECT id FROM paddle_checkout_claim WHERE workspace = $workspace;", { workspace }
    ).collect();
    expect(claims).toHaveLength(0);
    expect((await issueCheckout(slug, undefined, dry)).status).toBe(201);
    expect(customerCalls).toBe(1);
  } finally {
    log.mockRestore();
  }
});

localTest("自助签发校验工作区与计费权限，签名通知只绑定签发时选中的工作区", async () => {
  const target = await checkoutTarget("self_claim", true);
  const elsewhere = await checkoutTarget("self_other");
  expect((await issueCheckout("self_claim", { "fixture-subject": "other-subject" })).status).toBe(403);
  expect((await issueCheckout("self_claim", { "fixture-unverified": "1" })).status).toBe(403);
  await db.query('UPDATE billing_account_member SET role = "viewer" WHERE billing_account = $account;', {
    account: target.billingAccount,
  }).collect();
  const unavailable = await checkoutApi.request("/api/workspaces/self_claim/billing/checkout");
  expect(await unavailable.json()).toMatchObject({ available: false, billingAdminRequired: true });
  const forbidden = await issueCheckout("self_claim");
  expect(await forbidden.json()).toMatchObject({ error: { code: "paddle-checkout-billing-admin-required" } });
  await db.query('UPDATE billing_account_member SET role = "owner" WHERE billing_account = $account;', {
    account: target.billingAccount,
  }).collect();

  const eligible = await checkoutApi.request("/api/workspaces/self_claim/billing/checkout");
  expect(await eligible.json()).toMatchObject({ available: true });
  const token = await checkoutToken("self_claim");
  const data = hostedCheckoutData("sub_self_claim", 4, token);
  const signedAt = iso(Date.now());
  expect((await deliver("evt_self_wrong_customer", "subscription.created", signedAt, {
    ...data, id: "sub_wrong_customer", customer_id: "ctm_another",
  })).status).toBe(200);
  expect(await subscriptionSnapshot("sub_wrong_customer")).toMatchObject({ quota_state: "pending_claim" });

  await db.query(`DEFINE EVENT paddle_self_claim_failure ON TABLE quota_subscription_item
    WHEN $after.workspace = workspace:self_claim AND $after.seat_quantity = 4
    THEN { THROW "fixture claim projection failure"; };`).collect();
  try {
    expect((await deliver("evt_self_claim", "subscription.created", signedAt, data)).status).toBe(500);
    const [claim] = await db.query<[{ consumed_by?: RecordId }]>(
      "SELECT * FROM ONLY $id;", { id: paddleCheckoutClaimId(token) },
    ).collect();
    expect(claim.consumed_by).toBeUndefined();
  } finally {
    await db.query("REMOVE EVENT paddle_self_claim_failure ON TABLE quota_subscription_item;").collect();
  }
  expect((await deliver("evt_self_claim", "subscription.created", signedAt, {
    ...data, custom_data: { ...data.custom_data, workspace_id: String(elsewhere.workspace) },
  })).status).toBe(200);
  const bound = await subscriptionSnapshot(data.id);
  expect(bound).toMatchObject({ quota_state: "claimed", quota_claim: {
    claimed_by_subject: checkoutSubject, customer_id: checkoutCustomer,
  } });
  expect(String(bound.quota_claim?.workspace)).toBe(String(target.workspace));
  expect(String(bound.quota_claim?.billing_account)).toBe(String(target.billingAccount));
  expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({ seat_quantity: 4 });
  expect(await quotaItems(elsewhere.workspace)).toEqual([]);

  expect((await deliver("evt_self_claim", "subscription.created", signedAt, data)).status).toBe(200);
  expect((await deliver("evt_self_replay", "subscription.created", iso(Date.now()), { ...data, id: "sub_replay" })).status).toBe(200);
  expect(await subscriptionSnapshot("sub_replay")).toMatchObject({ quota_state: "pending_claim" });
  const [stored] = await db.query<[Record<string, unknown>[]]>(
    'SELECT VALUE data.custom_data FROM billing_event WHERE event_id IN ["evt_self_claim", "evt_self_replay"];',
  ).collect();
  expect(stored).toHaveLength(2);
  for (const entry of stored) expect(entry).not.toHaveProperty("workspace_claim_token");
  expect((await issueCheckout("self_claim")).status).toBe(409);
});

localTest("过期与撤权的凭证转待认领，并发兑换同一凭证只允许一笔交易", async () => {
  const target = await checkoutTarget("self_lifecycle");
  const expired = await checkoutToken("self_lifecycle");
  await db.query("UPDATE $id SET expires_at = time::now() - 1s;", { id: paddleCheckoutClaimId(expired) }).collect();
  const stale = hostedCheckoutData("sub_expired_claim", 3, expired);
  expect((await deliver("evt_expired_claim", "subscription.created", iso(Date.now()), stale)).status).toBe(200);
  expect(await subscriptionSnapshot(stale.id)).toMatchObject({ quota_state: "pending_claim" });

  const revoked = await checkoutToken("self_lifecycle");
  await db.query('UPDATE user_workspace_index SET role = "participant" WHERE workspace = $workspace;', target).collect();
  const abandoned = hostedCheckoutData("sub_revoked_claim", 3, revoked);
  expect((await deliver("evt_revoked_claim", "subscription.created", iso(Date.now()), abandoned)).status).toBe(200);
  expect(await subscriptionSnapshot(abandoned.id)).toMatchObject({ quota_state: "pending_claim" });
  expect(await quotaItems(target.workspace)).toEqual([]);
  await db.query('UPDATE user_workspace_index SET role = "admin" WHERE workspace = $workspace;', target).collect();

  const concurrent = await checkoutToken("self_lifecycle");
  const responses = await Promise.all(["a", "b"].map((suffix) => deliver(
    `evt_self_concurrent_${suffix}`, "subscription.created", iso(Date.now()),
    hostedCheckoutData(`sub_self_concurrent_${suffix}`, 3, concurrent),
  )));
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  const statuses = await Promise.all(["a", "b"].map(async (suffix) =>
    (await subscriptionSnapshot(`sub_self_concurrent_${suffix}`)).quota_state));
  expect(statuses.sort()).toEqual(["claimed", "pending_claim"]);
  expect(await quotaItems(target.workspace)).toHaveLength(1);
});

function annualPayment(id: string, quantity: number, token?: string, priceCode = "team_cny_annual_once") {
  return {
    id, status: "completed", currency_code: "CNY", customer_id: checkoutCustomer, subscription_id: null,
    custom_data: { plan_code: "team_cny_annual_once", workspace_claim_token: token },
    items: [{ quantity, price: {
      id: priceCode.startsWith("business_") ? "pri_annualbusiness" : "pri_annual", type: "standard", custom_data: { plan_code: priceCode },
      unit_price: { currency_code: "CNY" }, billing_cycle: null,
    } }],
  };
}

localTest("CNY 年付从签名的完成时间起授予 12 个月，同交易只开通一次，到期物化保留配额", async () => {
  const key = "zz_cny_paid";
  const target = await checkoutTarget(key);
  await db.query("DEFINE DATABASE ws_zz_cny_paid;").collect();
  const token = await checkoutToken(key);
  const transaction = annualPayment("txn_cny_paid", 5, token, "business_cny_annual_once");
  const paidAt = Date.now();
  const plannedEnd = new Date(paidAt);
  const paidMonth = plannedEnd.getUTCMonth();
  plannedEnd.setUTCFullYear(plannedEnd.getUTCFullYear() + 1);
  if (plannedEnd.getUTCMonth() !== paidMonth) plannedEnd.setUTCDate(0);
  const endsAt = new DateTime(plannedEnd.toISOString());

  // 已经收到时间更晚的交易更新，完成通知仍可开通；更新自身不能兑换凭证。
  expect((await deliver("evt_cny_update", "transaction.updated", iso(paidAt + 1_000), transaction)).status).toBe(200);
  expect(await quotaItems(target.workspace)).toEqual([]);
  expect((await deliver("evt_cny_paid", "transaction.completed", iso(paidAt), transaction)).status).toBe(200);
  expect((await deliver("evt_cny_paid", "transaction.completed", iso(paidAt), transaction)).status).toBe(200);
  expect((await deliver("evt_cny_paid_again", "transaction.completed", iso(paidAt + day), {
    ...transaction, items: [{ ...transaction.items[0], quantity: 9 }],
  })).status).toBe(200);
  const [snapshot, sources] = await db.query<[unknown, unknown[]]>(`
    SELECT * FROM ONLY $billing;
    SELECT provider_transaction_id, provider_subscription_id, expires_at FROM quota_subscription
      WHERE provider_transaction_id = $transactionId;
  `, { billing: new RecordId("billing_transaction", ["sandbox", transaction.id]), transactionId: transaction.id }).collect();
  expect(snapshot).toMatchObject({
    quota_state: "claimed", hosted_price_code: "business_cny_annual_once", seat_quantity: 5, current_period_end: endsAt,
  });
  expect(sources).toEqual([{ provider_transaction_id: transaction.id, expires_at: endsAt }]);
  expect(await quotaItems(target.workspace)).toMatchObject([{ seat_quantity: 5, revision: 1, effective_until: endsAt }]);

  let sweepAt = DateTime.now();
  const sweep = new SurrealLifecycleBoundarySweepHandler(queryClient, new SurrealEntitlementRefreshService(queryClient), {
    now: () => sweepAt,
  });
  const native = new SurrealNativeQuotaClient(queryClient);
  const authority = new SurrealQuotaControlPlaneStore(queryClient);
  const worker = new MaterializationWorker(authority, new QuotaReconciler(authority, native), "fixture-paddle-annual");
  for (const records of [5_000, 0]) {
    expect(await sweep.processPage({ cursor: "workspace:zz_cny", limit: 10, fencingToken: 3 })).toMatchObject({ processed: 1, failed: 0 });
    expect(await worker.runOnce()).toMatchObject({ kind: "processed", reconcile: { kind: "succeeded" } });
    const rule = (await native.info("ws_zz_cny_paid")).policy?.rules.find((entry) =>
      entry.resource === "record" && entry.selector.kind === "regex" && entry.selector.pattern === "^ent_");
    expect(rule?.limit).toEqual({ kind: "finite", value: records });
    sweepAt = endsAt;
  }
}, 15_000);

localTest("无凭证的 CNY 年付保留运营认领，目录价格、数量与非续费交易均需匹配", async () => {
  const target = await checkoutTarget("cny_ops");
  const token = await checkoutToken("cny_ops");
  const now = iso(Date.now());
  const wrong = annualPayment("txn_wrong_price", 4, token, "pc_support_cny_once");
  const invalid = annualPayment("txn_wrong_quantity", 2, token);
  expect((await deliver("evt_wrong_annual_price", "transaction.completed", now, wrong)).status).toBe(200);
  expect((await deliver("evt_wrong_annual_quantity", "transaction.completed", now, invalid)).status).toBe(200);
  expect((await deliver("evt_wrong_annual_subscription", "transaction.completed", now, {
    ...annualPayment("txn_renewal", 4, token), subscription_id: "sub_renewed",
  })).status).toBe(200);
  const [claim] = await db.query<[{ consumed_by?: RecordId }]>("SELECT * FROM ONLY $id;", { id: paddleCheckoutClaimId(token) }).collect();
  expect(claim.consumed_by).toBeUndefined();
  expect(await quotaItems(target.workspace)).toEqual([]);

  const data = annualPayment("txn_cny_ops", 3);
  expect((await deliver("evt_cny_ops", "transaction.completed", now, data)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, transactionId: data.id, customerId: "ctm_wrong" })).toBe("customer_mismatch");
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, transactionId: data.id })).toBe("claimed");
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, transactionId: data.id })).toBe("claimed");
  expect(await quotaItems(target.workspace)).toMatchObject([{ seat_quantity: 3, revision: 1 }]);
});

localTest("运营认领 058 前的 CNY 通知沿用原付款日期，闰日年付到期后不会重新开通", async () => {
  const target = await checkoutTarget("legacy_annual");
  const transaction = annualPayment("txn_legacy_annual", 3);
  const billing = new RecordId("billing_transaction", ["sandbox", transaction.id]);
  await db.query(`
    CREATE $billing SET environment = "sandbox", transaction_id = $data.id, status = "completed",
      customer_id = $data.customer_id, occurred_at = $at;
    INSERT INTO billing_event {
      event_id: "evt_legacy_annual", event_type: "transaction.completed", notification_id: "ntf_legacy_annual",
      environment: "sandbox", occurred_at: $at, data: $data
    };
  `, { billing, data: transaction, at: new DateTime("2024-02-29T13:00:00.000123Z") }).collect();
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, transactionId: transaction.id })).toBe("claimed");
  expect(await quotaItems(target.workspace)).toEqual([]);
  const [snapshot] = await db.query<[unknown]>("SELECT * FROM ONLY $billing;", { billing }).collect();
  expect(snapshot).toMatchObject({
    quota_state: "claimed", seat_quantity: 3, current_period_end: new DateTime("2025-02-28T13:00:00.000123Z"),
  });
});

localTest("席位准入计算管理员与待加入成员，保护并发最后一席，降席保留成员并拒绝新增", async () => {
  const key = "member_seats";
  const target = await checkoutTarget(key);
  const token = await checkoutToken(key);
  const data = hostedCheckoutData("sub_member_seats", 4, token);
  expect((await deliver("evt_seats_create", "subscription.created", iso(Date.now()), data)).status).toBe(200);
  const workspaceDb = await db.forkSession();
  try {
    await db.query("DEFINE DATABASE ws_member_seats;").collect();
    await workspaceDb.use({ namespace, database: "ws_member_seats" });
    await workspaceDb.query(`
      DEFINE INDEX user_email_unique ON TABLE user FIELDS email UNIQUE;
      INSERT INTO user { kind: "human", subject: $subject, email: $email, is_admin: true };
      INSERT INTO user [
        { kind: "human", email: "pending@example.test", is_admin: false },
        { kind: "human", email: "existing@example.test", is_admin: false },
        { kind: "human", email: "former@example.test", is_admin: false, disabled_at: time::now() },
        { kind: "virtual", email: "employee@example.test", is_admin: false }
      ];
    `, { subject: checkoutSubject, email: checkoutEmail }).collect();
    // 独立 SDK 会话模拟两个服务进程同时执行准入。
    const other = await db.forkSession();
    try {
      const routes = (system: Surreal | typeof other) => createMemberRoutes(createMemberManager({
        getDbSession: async (name) => name === "_system" ? system : workspaceDb,
        namespace,
      }), requireCheckoutUser).onError(handleError);
      const appA = routes(db);
      const appB = routes(other);
      const add = (email: string, app = appA) => app.request(`/api/workspaces/${key}/members`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
      });
      const workspaceCreatedAt = () => db.query<[DateTime]>(
        "SELECT VALUE created_at FROM ONLY $workspace;", target,
      ).collect();
      const [createdAt] = await workspaceCreatedAt();
      const concurrent = await Promise.all([add("new-a@example.test"), add("new-b@example.test", appB)]);
      expect(concurrent.map((response) => response.status).sort()).toEqual([200, 409]);
      expect((await workspaceCreatedAt())[0]).toEqual(createdAt);
      const refused = concurrent.find((response) => response.status === 409);
      expect(await refused?.json()).toMatchObject({
        error: { code: "member-seat-limit-reached", details: { seatLimit: 4, memberCount: 4 } },
      });
      const readMembers = () => workspaceDb.query<[string[]]>(
        'SELECT VALUE email FROM user WHERE kind = "human" AND disabled_at = NONE ORDER BY email;',
      ).collect();
      const [before] = await readMembers();
      expect(before).toHaveLength(4);
      expect((await add("pending@example.test")).status).toBe(200);
      await Bun.sleep(3);
      expect((await deliver("evt_seats_lowered", "subscription.updated", iso(Date.now()), hostedCheckoutData(data.id, 3))).status).toBe(200);
      const blocked = await add("former@example.test");
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({
        error: { code: "member-seat-limit-reached", details: { seatLimit: 3, memberCount: 4 } },
      });
      expect((await readMembers())[0]).toEqual(before);
      const [joined] = await db.query<[string[]]>(`
        SELECT VALUE email FROM user_workspace_index WHERE workspace = $workspace ORDER BY email;
      `, target).collect();
      expect(joined).toEqual(before.filter((email) => email !== "existing@example.test"));
      const status = await checkoutApi.request(`/api/workspaces/${key}/billing/checkout`);
      expect(await status.json()).toEqual({ available: false, seatLimit: 3 });
    } finally {
      await other.closeSession();
    }
  } finally {
    await workspaceDb.closeSession();
  }
});

localTest("欠费保留原席位和首次宽限截止时间，退款仅入账，暂停后可恢复", async () => {
  const target = await claimTarget("paddle_grace");
  const active = hostedData("sub_grace", 3);
  expect((await deliver("evt_grace_create", "subscription.created", hostedAt(10), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  const overdue = { ...hostedData(active.id, 9), status: "past_due" };
  expect((await deliver("evt_grace_first", "subscription.past_due", hostedAt(11), overdue)).status).toBe(200);
  expect((await deliver("evt_grace_update", "subscription.updated", hostedAt(12), overdue)).status).toBe(200);
  expect((await deliver("evt_grace_refund", "adjustment.updated", hostedAt(13), {
    id: "adj_grace", subscription_id: active.id, status: "approved", action: "refund",
  })).status).toBe(200);
  const graceUntil = new DateTime(iso(periodEnd + 3 * day));
  expect(await quotaItems(target.workspace)).toMatchObject([{
    status: "active", seat_quantity: 3, effective_until: graceUntil,
  }]);
  let sweepAt = DateTime.now();
  const sweep = new SurrealLifecycleBoundarySweepHandler(
    queryClient, new SurrealEntitlementRefreshService(queryClient), { now: () => sweepAt },
  );
  const serviceMode = async () => {
    expect(await sweep.processPage({ cursor: "workspace:paddle_grac", limit: 1, fencingToken: 2 })).toMatchObject({ processed: 1, failed: 0 });
    const [mode] = await db.query<[string]>("SELECT VALUE desired_entitlement.service_mode FROM ONLY $workspace;", target).collect();
    return mode;
  };
  expect(await serviceMode()).toBe("grace");
  sweepAt = graceUntil;
  expect(await serviceMode()).toBe("retention");

  const scheduledAt = iso(Date.now() + 60_000);
  expect((await deliver("evt_grace_scheduled", "subscription.updated", hostedAt(14), {
    ...active, scheduled_change: { action: "pause", effective_at: scheduledAt },
  })).status).toBe(200);
  expect(await quotaItems(target.workspace)).toMatchObject([{ status: "active", effective_until: new DateTime(scheduledAt) }]);
  expect((await deliver("evt_grace_paused", "subscription.paused", hostedAt(15), { ...active, status: "paused" })).status).toBe(200);
  expect(await quotaItems(target.workspace)).toMatchObject([{ status: "ended", ended_reason: "paused" }]);
  expect((await deliver("evt_grace_resumed", "subscription.resumed", hostedAt(16), active)).status).toBe(200);
  expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({ seat_quantity: 3 });
});

localTest("签名调整通知：部分退款不关闸，全额退款锁定，重新订阅立即恢复，重放不改变权益", async () => {
  const target = await claimTarget("paddle_write_state");
  const database = "ws_paddle_write_state";
  const active = hostedData("sub_write_state", 3);
  const payment = { id: "txn_0123456789abcdefghijklmnop", status: "completed", customer_id: target.customerId, subscription_id: active.id };
  const root = await db.forkSession();
  try {
    await db.query(`DEFINE DATABASE ${database};`);
    await root.use({ namespace, database });
    const script = (await loadTemplateScripts()).find(({ version }) => version === 92)!;
    await root.query(script.sql);
    await root.query("DEFINE TABLE ent_recovery SCHEMALESS;").collect();
    const native = new SurrealNativeQuotaClient(queryClient);
    const authority = new SurrealQuotaControlPlaneStore(queryClient);
    const worker = new MaterializationWorker(authority, new QuotaReconciler(authority, native), "fixture-recovery");
    const refresh = new SurrealEntitlementRefreshService(queryClient);
    const applyQuota = async (event: string) => {
      await refresh.refreshWorkspace({
        workspace: target.workspace, at: DateTime.now(), operationKind: "provider_update",
        actorKind: "provider", correlationId: event, causationId: event,
      });
      expect(await worker.runOnce(target.workspace)).toMatchObject({ kind: "processed", reconcile: { kind: "succeeded" } });
    };
    const read = () => root.query("RETURN fn::workspace_writes_allowed();").collect();
    expect(await read()).toEqual([true]);
    expect((await deliver("evt_write_state_create", "subscription.created", hostedAt(10), active)).status).toBe(200);
    expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
    await applyQuota("fixture-active-quota");
    expect((await deliver("evt_write_state_payment", "transaction.completed", hostedAt(11), payment)).status).toBe(200);
    const refund = { id: "adj_write_state", action: "refund", status: "approved", transaction_id: payment.id, customer_id: target.customerId };
    expect((await deliver("evt_write_state_partial", "adjustment.updated", hostedAt(12), { ...refund, type: "partial" })).status).toBe(200);
    expect(await isWorkspaceReadOnly(database, db)).toBe(false);
    expect(await read()).toEqual([true]);
    const full = () => deliver("evt_write_state_full", "adjustment.updated", hostedAt(13), { ...refund, id: "adj_write_state_full", type: "full" });
    expect((await full()).status).toBe(200);
    expect(await isWorkspaceReadOnly(database, db)).toBe(true);
    expect(await read()).toEqual([false]);
    await applyQuota("fixture-lapsed-quota");
    const insert = () => root.query("INSERT INTO ent_recovery { proof: true };").collect();
    await expect(insert()).rejects.toThrow(/limit 0/);
    const renewed = hostedData("sub_write_state_renewed", 3);
    expect((await deliver("evt_write_state_renew", "subscription.created", hostedAt(14), renewed)).status).toBe(200);
    expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: renewed.id })).toBe("claimed");
    expect(await read()).toEqual([true]);
    expect(await insert()).toMatchObject([[{ proof: true }]]);
    expect((await native.info(database)).policy?.rules).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: "record", selector: { kind: "regex", pattern: "^ent_" }, limit: { kind: "finite", value: 5000 } }),
    ]));
    expect((await full()).status).toBe(200);
    expect(await isWorkspaceReadOnly(database, db)).toBe(false);
    expect(await read()).toEqual([true]);

    expect((await deliver("evt_write_state_pause", "subscription.paused", hostedAt(15), {
      ...renewed, status: "paused",
    })).status).toBe(200);
    expect(await read()).toEqual([false]);
    await applyQuota("fixture-paused-quota");
    await expect(insert()).rejects.toThrow(/limit 0/);
    expect((await deliver("evt_write_state_resume", "subscription.resumed", hostedAt(16), renewed)).status).toBe(200);
    expect(await read()).toEqual([true]);
    expect(await insert()).toMatchObject([[{ proof: true }]]);

    expect((await deliver("evt_write_state_pause_again", "subscription.paused", hostedAt(17), {
      ...renewed, status: "paused",
    })).status).toBe(200);
    await applyQuota("fixture-paused-quota-again");
    await db.query(`UPDATE workspace_quota_runtime SET lease_owner = "periodic-worker",
      lease_expires_at = time::now() + 1m WHERE workspace = $workspace;`, target).collect();
    expect((await deliver("evt_write_state_resume_contended", "subscription.resumed", hostedAt(18), renewed)).status).toBe(500);
    expect(await read()).toEqual([false]);
    await db.query("UPDATE workspace_quota_runtime SET lease_expires_at = time::now() - 1s WHERE workspace = $workspace;", target).collect();
    expect(await worker.runOnce(target.workspace)).toMatchObject({ kind: "processed", reconcile: { kind: "succeeded" } });
    expect(await read()).toEqual([true]);
    expect(await insert()).toMatchObject([[{ proof: true }]]);
  } finally {
    await root.closeSession();
  }
}, 15_000);

for (const contended of [false, true]) {
  localTest(`付款队列 lane：拒付撤权${contended ? "（物化租约竞争后续跑）" : ""}，迟到通知不能恢复权限`, async () => {
    const key = contended ? "chargeback_busy" : "chargeback_write_state";
    const target = await claimTarget(`paddle_${key}`);
    const database = `ws_paddle_${key}`;
    const active = hostedData(`sub_${key}`, 3);
    const payment = { id: contended ? "txn_2123456789abcdefghijklmnop" : "txn_1123456789abcdefghijklmnop",
      status: "completed", customer_id: target.customerId, subscription_id: active.id };
    const eventId = `evt_${key}_reversal`;
    const queued = createQueuedPaddleHarness();
    const errors: unknown[] = [];
    const worker = new PaddleEventWorker({
      getDb: async () => db,
      alert: async () => {},
      processEvent: async (...args) => {
        try {
          return await queued.processEvent(...args);
        } catch (error) {
          errors.push(error);
          throw error;
        }
      },
    });
    const root = await db.forkSession();
    try {
      await db.query(`DEFINE DATABASE ${database};`).collect();
      await root.use({ namespace, database });
      const script = (await loadTemplateScripts()).find(({ version }) => version === 92)!;
      await root.query(script.sql).collect();
      expect((await deliver(`evt_${key}_create`, "subscription.created", hostedAt(20), active)).status).toBe(200);
      expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
      expect((await deliver(`evt_${key}_payment`, "transaction.completed", hostedAt(21), payment)).status).toBe(200);
      const native = new SurrealNativeQuotaClient(queryClient);
      const authority = new SurrealQuotaControlPlaneStore(queryClient);
      const materializer = new MaterializationWorker(authority, new QuotaReconciler(authority, native), key);
      await new SurrealEntitlementRefreshService(queryClient).refreshWorkspace({
        workspace: target.workspace, at: DateTime.now(), operationKind: "provider_update",
        actorKind: "provider", correlationId: key, causationId: key,
      });
      expect(await materializer.runOnce(target.workspace)).toMatchObject({ reconcile: { kind: "succeeded" } });
      const limit = async () => (await native.info(database)).policy?.rules.find((rule) =>
        rule.resource === "record" && rule.selector.kind === "regex" && rule.selector.pattern === "^ent_")?.limit;
      const paid = await limit();
      expect(paid?.kind === "finite" && Number(paid.value) > 0).toBe(true);
      if (contended) {
        await db.query(`UPDATE workspace_quota_runtime SET lease_owner = "periodic-worker",
          lease_expires_at = time::now() + 1m WHERE workspace = $workspace;`, target).collect();
      }
      const assertReadOnly = async (locked: boolean) => {
        expect(await isWorkspaceReadOnly(database, db)).toBe(locked);
        expect(await root.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([!locked]);
      };
      await assertReadOnly(false);
      expect((await deliver(eventId, "adjustment.created", hostedAt(23), {
        id: `adj_${key}`, action: "chargeback", status: "approved",
        transaction_id: payment.id, customer_id: target.customerId,
      }, undefined, queued.app)).status).toBe(200);
      const state = async () => (await paddleQueueFixtureStates([eventId]))[eventId];
      expect(await state()).toMatchObject({ state: "pending", attempt_count: 0 });
      await assertReadOnly(false);
      if (contended) {
        expect(await worker.runOnce()).toBe("retry_scheduled");
        expect(errors.shift()).toMatchObject({ message: "Chargeback quota materialization pending" });
        await assertReadOnly(true);
        expect(await state()).toMatchObject({ state: "failed", attempt_count: 1 });
        expect(await limit()).toEqual(paid);
        expect(await quotaItems(target.workspace)).toMatchObject([{ status: "ended", ended_reason: "chargeback" }]);
        await db.query(`UPDATE workspace_quota_runtime SET lease_expires_at = time::now() - 1s
          WHERE workspace = $workspace;`, target).collect();
        await expirePaddleQueueFixtureRetry(eventId);
      }
      const result = await worker.runOnce();
      if (errors.length) throw errors[0];
      expect(result).toBe("processed");
      expect(await state()).toMatchObject({ state: "processed", attempt_count: contended ? 2 : 1 });
      expect(await limit()).toEqual({ kind: "finite", value: 0 });
      const [operations, tasks] = await db.query(`
        SELECT outcome FROM entitlement_operation WHERE workspace = $workspace AND correlation_id = $eventId;
        SELECT status, attempt_count, readback_digest = projection.canonical_digest AS verified
          FROM quota_materialization_operation WHERE workspace = $workspace AND correlation_id = $eventId;
      `, { workspace: target.workspace, eventId }).collect();
      expect(operations).toEqual([{ outcome: "succeeded" }]);
      expect(tasks).toEqual([{ status: "succeeded", attempt_count: 1, verified: true }]);
      await assertReadOnly(true);
      expect((await deliver(`evt_${key}_stale`, "subscription.updated", hostedAt(22), active)).status).toBe(200);
      await assertReadOnly(true);
      expect((await deliver(`evt_${key}_later`, "subscription.updated", hostedAt(24), active)).status).toBe(200);
      await assertReadOnly(true);
    } finally {
      await root.closeSession();
      await clearPaddleQueueFixtureEvents([eventId]);
    }
  }, 20_000);
}

localTest("签名欠费通知保留商用快照和当月额度，跨账期不续发且保留模式仍拒绝转录", async () => {
  const key = "hosted_grace_entitlements";
  const target = await claimTarget(key);
  const database = `ws_${key}`;
  const now = Date.now();
  const end = now + day;
  let clock = now;
  const active = {
    ...hostedData("sub_d40_grace", 3),
    current_billing_period: { starts_at: iso(now - day), ends_at: iso(end) },
  };
  expect((await deliver("evt_d40_grace_active", "subscription.created", iso(now - 1000), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  clock = Date.now();
  const transcription = new HostedTranscriptionQuota(database, async () => db, () => new Date(clock));
  expect(await transcription.take(16_000)).toBe(true);
  const products = new ProductEntitlementService(
    new SurrealProductEntitlementStore(async () => queryClient, namespace), () => new Date(clock),
  );
  await db.query("DEFINE DATABASE ws_hosted_grace_entitlements;").collect();
  const ledger = await db.forkSession();
  try {
  await ledger.use({ namespace, database });
  for (const script of ["035-ai-allowance.surql", "042-ai-plan-upgrade-proration.surql", "047-ai-source-termination.surql"]) {
    await ledger.query(await Bun.file(new URL(`../../../shared/sql/workspace-template/${script}`, import.meta.url)).text()).collect();
  }
  const ai = new AiAllowanceService({ systemSession: async () => db, workspaceSession: async () => ledger, now: () => clock });
  const reserve = (id: string) => ai.reserve({
    db: database, actor: new StringRecordId("user:billing_test"), channel: "interactive",
    actionKey: "research", idempotencyKey: id, runId: id,
  });
  await reserve("pre-grace");
  await ai.settle({ db: database, idempotencyKey: "pre-grace" });
  expect((await products.refreshSubscriptionDriven(target.workspace.toString(), { correlationId: "paid" })).planCycle).toMatchObject({ cycleAllowance: 600 });
  expect((await deliver("evt_d40_grace_overdue", "subscription.past_due", iso(end), {
    ...active, status: "past_due",
    current_billing_period: { starts_at: iso(end), ends_at: iso(end + 30 * day) },
  })).status).toBe(200);
  clock = end + 3 * day - 60_000;
  expect((await products.refreshSubscriptionDriven(target.workspace.toString(), { correlationId: "grace" })).planCycle).toBeNull();
  expect((await products.getForOperator({ subject: "fixture", capabilities: ["quota.read"] }, key)).baseSource.planKey).toBe("hosted_team");
  expect(await ai.entitledActions(database)).toContain("research");
  expect(await ai.balance(database)).toMatchObject({ available: 595, buckets: [{ settled: 5 }] });
  await expect(reserve("during-grace")).resolves.toMatchObject({ metered: true });
  expect(await readHostedTranscriptionUsage(db, database, new Date(clock))).toMatchObject({
    usedHours: 5 / 3600, totalHours: 15, exhausted: false,
  });
  expect(await transcription.take(16_000)).toBe(true);
  const [usage] = await db.query<[number[]]>("SELECT VALUE samples FROM hosted_transcription_usage WHERE id[0] = $database;", { database }).collect();
  expect(usage).toHaveLength(1);
  clock = end + 3 * day;
  expect(await readHostedTranscriptionUsage(db, database, new Date(clock))).toEqual({ usedHours: 0, totalHours: 0, exhausted: true, unentitled: true });
  expect(await transcription.take(1)).toBe(false);
  expect(await ai.entitledActions(database)).toEqual([]);
  await expect(reserve("after-grace")).rejects.toMatchObject({ code: "ai-action-not-entitled" });
  } finally {
  await ledger.closeSession();
  await transcription.close();
  }
});

localTest("独立生命周期终止托管订阅后立即收回已准备的转录帧", async () => {
  const lifecycle = new SurrealQuotaLifecycleStore(queryClient);
  await db.query(`
    CREATE platform_operator:transcription_fixture SET subject = "operator:transcription-fixture",
      display_name = "Fixture", status = "active";
    CREATE platform_operator_capability:transcription_fixture SET operator = platform_operator:transcription_fixture,
      capability = "subscription.manage", status = "active", granted_by_subject = "system:fixture";
  `).collect();
  for (const source of ["operator", "provider"] as const) {
    const key = `transcription_end_${source}`;
    const target = await claimTarget(key);
    const active = hostedData(`sub_${key}`, 3);
    expect((await deliver(`evt_${key}`, "subscription.created", hostedAt(10), active)).status).toBe(200);
    expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
    const now = DateTime.now();
    const quota = createHostedTranscriptionQuotaFactory({ system: async () => db, now: () => now.toDate(), ticks: () => 0 })(`ws_${key}`);
    try {
      const frame = await quota.prepareFrame(1_600);
      expect(frame.ok).toBe(true);
      if (source === "operator") {
        const intent: OperatorIntentSubmission = {
          kind: "subscription_end", actorSubject: "operator:transcription-fixture", actorCapability: "subscription.manage",
          requestId: key, workspace: target.workspace, billingAccount: target.billingAccount,
          customerReason: "测试客户终止", operatorReason: "离线回归", effectiveAt: now,
          input: { subscription: new RecordId("quota_subscription", ["paddle", "sandbox", active.id]), status: "canceled" },
          impactPreview: { service_mode: "retention" }, correlationId: key,
        };
        await lifecycle.persistOperatorIntent({
          ...intent, requiredCapability: "subscription.manage", inputDigest: operatorIntentDigest(intent), now,
        });
        const claim = await lifecycle.claimOperatorIntent({ workerId: key, now, leaseDurationMs: 10_000 });
        if (!claim) throw new Error("缺少测试运营意图");
        const result = await lifecycle.applyOperatorMutation(claim);
        expect(result.workspaces.map(String)).toEqual([String(target.workspace)]);
      } else {
        await lifecycle.ingestProviderEvent({
          provider: "paddle:sandbox", eventId: key, eventType: "subscription.canceled", payloadDigest: key,
          safePayload: {}, signatureVerifiedAt: now, receivedAt: now, correlationId: key,
          snapshot: {
            billingAccount: target.billingAccount, providerSubscriptionId: active.id,
            sourceRevision: 1, status: "canceled", cancelAtPeriodEnd: false,
          },
        });
        const claim = await lifecycle.claimProviderEvent({ workerId: key, now, leaseDurationMs: 10_000 });
        if (!claim) throw new Error("缺少测试供应商事件");
        const result = await lifecycle.applyProviderSnapshot(claim);
        expect(result.kind).toBe("applied");
        expect(result.workspaces.map(String)).toEqual([String(target.workspace)]);
      }
      expect(frame.ok && frame.consume()).toBe(false);
      expect(await quota.take(1_600)).toBe(false);
    } finally {
      await quota.close();
    }
  }
});

localTest("托管转写额度消耗用尽即停：余量仅够末帧时放行一次后即拒，读回 exhausted", async () => {
  const key = "d40_consumption_exhaustion";
  const target = await claimTarget(key);
  const database = `ws_${key}`;
  const active = hostedData(`sub_${key}`, 3);
  expect((await deliver(`evt_${key}`, "subscription.created", hostedAt(10), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  const factory = createHostedTranscriptionQuotaFactory({ system: async () => db, now: () => new Date(), ticks: () => 0 });
  // 首帧落出用量行（reserve UPSERT 建行），读出真实行 id 后把用量抬到 cap - 一帧。
  const first = factory(database);
  expect(await first.take(1_600)).toBe(true);
  const [usageRows] = await db.query<[Array<{ id: RecordId; samples: number }>]>(
    "SELECT id, samples FROM hosted_transcription_usage WHERE id[0] = $database;", { database }).collect();
  expect(usageRows).toHaveLength(1);
  await first.close();
  // hosted_team 每席 5 小时 × 3 席 = 15 小时；cap = 15 × 3600 × STREAM_SAMPLE_RATE。
  const cap = 15 * 3600 * STREAM_SAMPLE_RATE;
  await db.query("UPSERT $id SET samples = $samples;", { id: usageRows[0]!.id, samples: cap - 1_600 }).collect();
  // 新实例（新连接语义，无内存 credit）：余量恰够一帧 → 放行且用量顶满 cap。
  const second = factory(database);
  expect(await second.take(1_600)).toBe(true);
  const [afterSecond] = await db.query<[Array<{ samples: number }>]>(
    "SELECT samples FROM hosted_transcription_usage WHERE id[0] = $database;", { database }).collect();
  expect(afterSecond[0]!.samples).toBe(cap);
  // 再一新实例：余量不足一帧 → reserve 归零 → 拒帧（SFU 侧据此 4409 即停，见 meeting-sfu.test.ts）。
  const third = factory(database);
  expect(await third.prepareFrame(1_600)).toEqual({ ok: false, reason: "monthly-limit" });
  await second.close();
  // 读回面：用尽状态对运营/用户可读。
  expect(await readHostedTranscriptionUsage(db, database, new Date())).toMatchObject({
    totalHours: 15, exhausted: true,
  });
  await db.query("UPDATE $id SET samples = $samples;", { id: usageRows[0]!.id, samples: cap - 3_200 }).collect();
  const holding = factory(database);
  expect(await holding.take(1_600)).toBe(true);
  try {
    expect(await third.prepareFrame(1_600)).toEqual({ ok: false, reason: "occupied" });
    await holding.close();
    expect(await third.take(1_600)).toBe(true);
  } finally {
    await holding.close();
    await third.close();
  }
});

localTest("期末取消标记写入 quota_subscription：排期置位、撤销清空、暂停排期不置位", async () => {
  const target = await claimTarget("d40_cancel_flag");
  const active = hostedData("sub_d40_cancel_flag", 3);
  const end = Date.now() + 3_600_000;
  expect((await deliver("evt_cf_create", "subscription.created", hostedAt(70), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  const sourceId = new RecordId("quota_subscription", ["paddle", "sandbox", active.id]);
  const readFlags = async () => {
    const [row] = await db.query<[{ cancel_at_period_end?: boolean; cancel_at?: DateTime }]>(
      "SELECT cancel_at_period_end, cancel_at FROM ONLY $id;", { id: sourceId }).collect();
    return row;
  };
  expect(await readFlags()).toMatchObject({ cancel_at_period_end: false });
  expect((await readFlags())?.cancel_at).toBeUndefined();
  expect((await deliver("evt_cf_cancel", "subscription.updated", hostedAt(71), {
    ...active, scheduled_change: { action: "cancel", effective_at: iso(end) },
  })).status).toBe(200);
  const flagged = await readFlags();
  expect(flagged).toMatchObject({ cancel_at_period_end: true });
  expect(flagged?.cancel_at?.toDate().getTime()).toBe(end);
  expect((await deliver("evt_cf_uncancel", "subscription.updated", hostedAt(72), active)).status).toBe(200);
  const cleared = await readFlags();
  expect(cleared).toMatchObject({ cancel_at_period_end: false });
  expect(cleared?.cancel_at).toBeUndefined();
  expect((await deliver("evt_cf_pause", "subscription.updated", hostedAt(73), {
    ...active, scheduled_change: { action: "pause", effective_at: iso(end) },
  })).status).toBe(200);
  expect(await readFlags()).toMatchObject({ cancel_at_period_end: false });
});

localTest("期末取消保留当期权益，边界到达即停用托管 AI 和转录", async () => {
  const target = await claimTarget("d40_scheduled_cancel");
  const database = "ws_d40_scheduled_cancel";
  const active = hostedData("sub_d40_scheduled_cancel", 3);
  let clock = Date.now();
  const end = clock + 60_000;
  expect((await deliver("evt_d40_scheduled_create", "subscription.created", hostedAt(60), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  clock = Date.now();
  expect((await deliver("evt_d40_scheduled_cancel", "subscription.updated", hostedAt(61), {
    ...active, scheduled_change: { action: "cancel", effective_at: iso(end) },
  })).status).toBe(200);
  const ai = new AiAllowanceService({ systemSession: async () => db, workspaceSession: async () => db, now: () => clock });
  expect(await ai.entitledActions(database)).toContain("research");
  const transcription = createHostedTranscriptionQuotaFactory({ system: async () => db, now: () => new Date(clock), ticks: () => 0 })(database);
  expect(await transcription.take(1)).toBe(true);
  clock = end;
  expect(await ai.entitledActions(database)).toEqual([]);
  expect(await transcription.take(1)).toBe(false);
  const neverHosted = await claimTarget("d40_never_hosted");
  expect(await quotaItems(neverHosted.workspace)).toEqual([]);
  expect(await ai.entitledActions("ws_d40_never_hosted")).toBeNull();
  expect(await new HostedTranscriptionQuota("ws_d40_never_hosted", async () => db).take(1)).toBe(true);
  await transcription.close();
});

localTest("Paddle 签名换档立即调整当月 AI 上限，降档不追扣超额用量", async () => {
  const key = "d40_tier_change";
  const database = `ws_${key}`;
  const target = await claimTarget(key);
  const cycleEnd = Date.now() + 4_000;
  const team = { ...hostedData("sub_d40_tier_change", 3),
    current_billing_period: { starts_at: iso(periodStart), ends_at: iso(cycleEnd) } };
  const send = (offset: number, tier: typeof team) => deliver(`evt_d40_tier_${offset}`, "subscription.updated", hostedAt(offset), tier);
  expect((await send(40, team)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: team.id })).toBe("claimed");
  const workspaceDb = await db.forkSession();
  try {
    await db.query("DEFINE DATABASE ws_d40_tier_change;").collect();
    await workspaceDb.use({ namespace, database });
    for (const script of ["035-ai-allowance.surql", "042-ai-plan-upgrade-proration.surql", "047-ai-source-termination.surql"]) {
      await workspaceDb.query(await Bun.file(new URL(`../../../shared/sql/workspace-template/${script}`, import.meta.url)).text()).collect();
    }
    let clock = Date.now();
    const ai = new AiAllowanceService({ systemSession: async () => db, workspaceSession: async () => workspaceDb, now: () => clock });
    const reserve = (id: string) => ai.reserve({
      db: database, actor: new StringRecordId("user:billing_test"), channel: "interactive",
      actionKey: "research", idempotencyKey: id, runId: id,
    });
    expect((await ai.balance(database)).available).toBe(600);
    await reserve("consume_team");
    await ai.settle({ db: database, idempotencyKey: "consume_team" });
    expect((await send(41, { ...hostedData(team.id, 3, "business_usd_monthly"),
      current_billing_period: team.current_billing_period })).status).toBe(200);
    expect(await quotaItems(target.workspace)).toMatchObject([{ plan_revision: new RecordId("quota_plan_revision", "max_v4") }]);
    expect((await ai.balance(database)).available).toBe(1795);
    expect(await readHostedTranscriptionUsage(db, database, new Date())).toMatchObject({ totalHours: 45 });
    await workspaceDb.query(`
      CREATE ai_rate_card:research_d40_v2 SET action_key = "research", revision = 2,
        revision_label = "d40-v2", amount = 900, tier_label = "验收费率", status = "active";
    `).collect();
    await reserve("consume_business");
    await ai.settle({ db: database, idempotencyKey: "consume_business" });
    expect((await ai.balance(database)).available).toBe(895);
    expect((await send(42, team)).status).toBe(200);
    expect((await ai.balance(database))).toMatchObject({ available: 0, buckets: [{ total: 600, settled: 905 }] });
    expect(await readHostedTranscriptionUsage(db, database, new Date())).toMatchObject({ totalHours: 15 });
    await expect(reserve("overage")).rejects.toMatchObject({ code: "ai-allowance-insufficient" });
    clock = cycleEnd;
    expect((await ai.balance(database)).available).toBe(0);
    await Bun.sleep(Math.max(0, cycleEnd - Date.now()));
    expect((await deliver("evt_d40_tier_renewal", "subscription.updated", iso(cycleEnd), {
      ...team, current_billing_period: { starts_at: iso(cycleEnd), ends_at: iso(cycleEnd + 30 * day) },
    })).status).toBe(200);
    expect((await ai.balance(database))).toMatchObject({ available: 600, buckets: [
      { total: 600, settled: 905 }, { total: 600, settled: 0 },
    ] });
    expect(await readHostedTranscriptionUsage(db, database, new Date(clock))).toMatchObject({ usedHours: 0, totalHours: 15 });
  } finally {
    await workspaceDb.closeSession();
  }
}, 15_000);

localTest("签名退款与拒付只处理同工作区付款，部分退款不变更权益且不重复告警", async () => {
  const alerts: OpsAlert[] = [];
  const failedSend = Promise.withResolvers<void>();
  const handler = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist: createPaddleEventStore(async () => db, {
    alertAdjustment: async (alert) => { alerts.push(alert); },
    alertChargeback: async () => { failedSend.resolve(); throw new Error("公司出口暂不可用"); },
  }) });
  for (const action of ["refund", "chargeback"] as const) {
    const key = `d40_${action}`;
    const database = `ws_${key}`;
    const target = await claimTarget(key);
    const active = hostedData(`sub_${key}`, 3);
    const transcription = createHostedTranscriptionQuotaFactory({ system: async () => db, ticks: () => 0 })(database);
    expect(await transcription.take(1)).toBe(true);
    const unavailable = async () => { throw new Error("额度数据库暂不可用"); };
    if (action === "chargeback") {
      let primaryFailed = false;
      const neverHosted = new HostedTranscriptionQuota(database, async () => {
        if (primaryFailed) return db;
        primaryFailed = true;
        return unavailable();
      });
      await expect(neverHosted.take(1)).rejects.toThrow("额度数据库暂不可用");
      expect(primaryFailed).toBe(true);
      expect(await new HostedTranscriptionQuota("ws_unknown_transcription", async () => db).take(1)).toBe(false);
    }
    expect((await deliver(`evt_${key}_sub`, "subscription.created", hostedAt(30), active)).status).toBe(200);
    expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
    const transaction_id = `txn_${key}`;
    expect((await deliver(`evt_${key}_txn`, "transaction.completed", hostedAt(31), {
      id: transaction_id, status: "completed", subscription_id: active.id, customer_id: active.customer_id,
    })).status).toBe(200);
    const refund = { id: `adj_${key}_partial`, transaction_id, customer_id: active.customer_id, status: "approved", action: "refund", type: "partial" };
    const native = new SurrealNativeQuotaClient(queryClient);
    const ai = new AiAllowanceService({ systemSession: async () => db, workspaceSession: async () => db });
    if (action === "chargeback") {
      await db.query("DEFINE DATABASE ws_d40_chargeback;").collect();
      await db.query(`
        CREATE content_collection:chargeback SET collection_key = "chargeback", display_name = "Chargeback fixture", status = "active";
        CREATE content_template_revision:chargeback CONTENT {
          collections: [{ collection: content_collection:chargeback, collection_key: "chargeback", display_name: "Chargeback fixture" }],
          actions: ["read", "search"], created_by_subject: "fixture"
        };
        LET $plan = SELECT * FROM ONLY product_plan_revision:hosted_team_v1;
        CREATE product_plan_revision:chargeback CONTENT {
          plan: $plan.plan, revision: 100, resource_template: $plan.resource_template,
          content_template: content_template_revision:chargeback, ai_template: $plan.ai_template,
          feature_template: $plan.feature_template, created_by_subject: "fixture", correlation_id: "fixture"
        };
        UPDATE quota_subscription_item SET product_plan_revision = product_plan_revision:chargeback WHERE workspace = $workspace;
      `, { workspace: target.workspace }).collect();
      const store = new SurrealProductEntitlementStore(async () => queryClient, namespace);
      await new ProductEntitlementService(store).refreshSubscriptionDriven(target.workspace.toString(), { correlationId: "fixture_content" });
      expect((await store.currentSnapshot(target.workspace.toString()))?.actions).toContain("search");
      const refresher = new SurrealEntitlementRefreshService(queryClient);
      await refresher.refreshWorkspace({ workspace: target.workspace, at: new DateTime(), operationKind: "provider_update",
        actorKind: "provider", correlationId: "fixture_chargeback", causationId: "fixture_chargeback" });
      const authority = new SurrealQuotaControlPlaneStore(queryClient);
      const materializer = new MaterializationWorker(authority, new QuotaReconciler(authority, native), key);
      expect(await materializer.runOnce(target.workspace)).toMatchObject({ reconcile: { kind: "succeeded" } });
      expect((await native.info(database)).policy?.rules.some((rule) => rule.resource === "record" &&
        rule.limit.kind === "finite" && Number(rule.limit.value) > 0)).toBe(true);
      expect(await ai.entitledActions(database)).toContain("research");
      expect(await transcription.take(1)).toBe(true);
      expect((await deliver("evt_d40_chargeback_wrong_customer", "adjustment.updated", hostedAt(32), {
        ...refund, id: "adj_d40_chargeback_revoke", customer_id: "ctm_wrong", action, type: "full",
      }, undefined, handler)).status).toBe(200);
      expect(await quotaItems(target.workspace)).toMatchObject([{ status: "active" }]);
    }
    if (action === "refund") {
      for (const offset of [32, 33]) expect((await deliver(`evt_${key}_partial_${offset}`, "adjustment.updated", hostedAt(offset), refund, undefined, handler)).status).toBe(200);
      expect(await quotaItems(target.workspace)).toMatchObject([{ status: "active" }]);
      expect(alerts).toHaveLength(1);
    }
    // 固定缓存时钟，确保测试的是通知主动失效，而非自然超时。
    const queuedFrame = await transcription.prepareFrame(1_600);
    expect(queuedFrame.ok).toBe(true);
    expect((await deliver(`evt_${key}_revoke`, "adjustment.updated", hostedAt(34), {
      ...refund, id: `adj_${key}_revoke`, action, type: "full",
    }, undefined, handler)).status).toBe(200);
    expect(await quotaItems(target.workspace)).toMatchObject([{ status: "ended", ended_reason: action }]);
    expect(queuedFrame.ok && queuedFrame.consume()).toBe(false);
    expect(await transcription.take(1)).toBe(false);
    if (action === "chargeback") {
      const newConnection = new HostedTranscriptionQuota(database, unavailable);
      const [revocation] = await db.query(`
        SELECT reason, entitlement.content_actions AS actions FROM product_entitlement_audit
          WHERE workspace = $workspace AND action = "content_revoke";
      `, { workspace: target.workspace }).collect();
      expect(revocation).toEqual([{ reason: "lifecycle:evt_d40_chargeback_revoke", actions: [] }]);
      const [lifecycleAudit] = await db.query(`
        SELECT reason, entitlement.content_actions AS actions FROM product_entitlement_audit
          WHERE workspace = $workspace AND action = "repair" AND string::starts_with(idempotency_key, "lifecycle:evt_d40_chargeback_revoke:");
      `, { workspace: target.workspace }).collect();
      expect(lifecycleAudit).toEqual([{ reason: "订阅生命周期权益重算", actions: [] }]);
      await expect(newConnection.take(1)).rejects.toThrow("额度数据库暂不可用");
      expect(await ai.entitledActions(database)).toEqual([]);
      await expect(ai.reserve({ db: database, actor: new StringRecordId("user:chargeback"), channel: "interactive",
        actionKey: "research", idempotencyKey: "after-chargeback", runId: "after-chargeback" }))
        .rejects.toMatchObject({ code: "ai-action-not-entitled" });
      expect(await readHostedTranscriptionUsage(db, database, new Date())).toMatchObject({ totalHours: 0 });
      expect((await native.info(database)).policy?.rules.find((rule) => rule.resource === "record" &&
        rule.selector.kind === "regex" && rule.selector.pattern === "^ent_")?.limit).toEqual({ kind: "finite", value: 0 });
      await failedSend.promise;
      const id = new RecordId("paddle_chargeback_alert", ["sandbox", "adj_d40_chargeback_revoke"]);
      const [pending] = await db.query<[{
        next_attempt_at: DateTime; delivered_at?: DateTime;
      }]>("SELECT * FROM ONLY $id;", { id }).collect();
      expect(pending.next_attempt_at.toDate().getTime()).toBeGreaterThan(Date.now());
      expect(pending.delivered_at).toBeUndefined();
      await db.query("UPDATE $id SET next_attempt_at = time::now() RETURN NONE;", { id }).collect();
      for (let i = 0; i < 2; i++) await dispatchPaddleChargebackAlerts(db, async (alert) => { alerts.push(alert); }, [id]);
      const [delivered] = await db.query<[DateTime]>("SELECT VALUE delivered_at FROM ONLY $id;", { id }).collect();
      expect(delivered).toBeInstanceOf(DateTime);
    }
    expect((await deliver(`evt_${key}_later_active`, "subscription.updated", hostedAt(35), active)).status).toBe(200);
    expect(await quotaItems(target.workspace)).toMatchObject([{ status: "ended" }]);
  }
  expect(alerts.map(({ title }) => title)).toEqual(["Paddle 托管订阅部分退款", "Paddle 托管订阅拒付"]);
});

localTest("未认领订阅的部分退款告警不丢失：付款已知客户匹配即告警，误配客户不告警", async () => {
  // 2026-12-15 生产演练缺口：无 token 购买（从未认领、无工作区绑定、无 quota_subscription）
  // 发生部分退款时，告警被「撤权闸门」一并挡掉——告警只需付款已知且客户匹配。
  const alerts: OpsAlert[] = [];
  const handler = createPaddleWebhookRoutes({ environment: "sandbox", secret,
    persist: createPaddleEventStore(async () => db, { alertAdjustment: async alert => { alerts.push(alert); } }),
  });
  const subscription = hostedData("sub_unbound_refund", 3);
  const transaction = {
    id: "txn_unbound_refund", subscription_id: subscription.id, status: "completed",
    customer_id: subscription.customer_id, currency_code: "USD", details: { totals: { total: "14700", grand_total: "14000" } },
  };
  expect((await deliver("evt_unbound_sub", "subscription.created", hostedAt(1), { ...subscription, transaction_id: transaction.id }, undefined, handler)).status).toBe(200);
  expect((await deliver("evt_unbound_txn", "transaction.completed", hostedAt(2), transaction, undefined, handler)).status).toBe(200);
  expect(await subscriptionSnapshot(subscription.id)).toMatchObject({ quota_state: "pending_claim" });
  expect((await deliver("evt_unbound_wrong_customer", "adjustment.updated", hostedAt(3), {
    id: "adj_unbound_wrong", transaction_id: transaction.id, customer_id: "ctm_other",
    status: "approved", action: "refund", type: "partial",
  }, undefined, handler)).status).toBe(200);
  expect(alerts).toHaveLength(0);
  const refund = {
    id: "adj_unbound_partial", transaction_id: transaction.id, customer_id: subscription.customer_id,
    status: "approved", action: "refund", type: "partial",
  };
  expect((await deliver("evt_unbound_partial", "adjustment.updated", hostedAt(4), refund, undefined, handler)).status).toBe(200);
  expect(alerts).toEqual([{
    key: "paddle-hosted-adjustment:sandbox:adj_unbound_partial",
    severity: "warning", title: "Paddle 托管订阅部分退款",
    detail: { environment: "sandbox", adjustmentId: "adj_unbound_partial", transactionId: transaction.id },
  }]);
  expect((await deliver("evt_unbound_partial_replay", "adjustment.updated", hostedAt(5), refund, undefined, handler)).status).toBe(200);
  expect(alerts).toHaveLength(1);
});

localTest("Paddle 权益对账忽略非 Paddle 来源的试用和 QA 套餐快照", async () => {
  const store = new SurrealProductEntitlementStore(async () => queryClient, namespace);
  const service = new ProductEntitlementService(store);
  const countStale = () => countStalePaidEntitlements(new AbortController().signal, async () => db);
  const initialStaleCount = await countStale();

  await db.query(`
    LET $template = SELECT * FROM ONLY product_plan_revision:hosted_team_v1;
    CREATE product_plan_revision:pro_trial_v1 SET plan = product_plan:pro_trial, revision = 1,
      resource_template = quota_plan_revision:trial_v4, content_template = $template.content_template,
      ai_template = $template.ai_template, feature_template = $template.feature_template,
      created_by_subject = "fixture", correlation_id = "fixture";
  `).collect();

  for (const [key, planKey, productRevision] of [
    ["reconcile_pro_trial", "pro_trial", "pro_trial_v1"],
    ["reconcile_qa_assignment", "hosted_team", "hosted_team_v1"],
  ] as const) {
    const { workspace } = await claimTarget(key, "manual");
    await db.query(`UPDATE quota_subscription_item SET product_plan_revision = $product
      WHERE active_workspace = $workspace;`, { workspace, product: new RecordId("product_plan_revision", productRevision) }).collect();
    await service.refreshSubscriptionDriven(workspace.toString(), { correlationId: key });
    await db.query(`UPDATE quota_subscription_item SET status = "ended" WHERE active_workspace = $workspace;`, { workspace }).collect();
    expect(await store.currentSnapshot(workspace.toString())).toMatchObject({
      baseSourceKind: "subscription", productPlanKey: planKey,
    });
    expect(await countStale()).toBe(initialStaleCount);
  }
});

localTest("重新订阅后的全额退款和拒付回指已存在的无套餐权益快照", async () => {
  const target = await claimTarget("d40_restore_lapsed");
  await db.query("DEFINE DATABASE ws_d40_restore_lapsed;").collect();
  const store = new SurrealProductEntitlementStore(async () => queryClient, namespace);
  const sweep = new SurrealLifecycleBoundarySweepHandler(queryClient, new SubscriptionEntitlementCascade(
    new SurrealEntitlementRefreshService(queryClient), new ProductEntitlementService(store), { sync: async () => {} },
  ));
  const current = () => store.currentSnapshot(target.workspace.toString());
  const countStale = () => countStalePaidEntitlements(new AbortController().signal, async () => db);
  const initialStaleCount = await countStale();
  const refresh = async () => {
    expect(await sweep.processPage({ cursor: "workspace:d40_restore", limit: 1, fencingToken: 1 }))
      .toMatchObject({ nextCursor: target.workspace.toString(), processed: 1, failed: 0 });
  };
  const subscribe = async (suffix: string) => {
    const subscription = hostedData(`sub_d40_restore_${suffix}`, 3, "business_usd_monthly");
    expect((await deliver(`evt_d40_restore_${suffix}`, "subscription.created", hostedAt(80), subscription)).status).toBe(200);
    expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: subscription.id })).toBe("claimed");
    await refresh();
    expect(await current()).toMatchObject({ productPlanKey: "hosted_business" });
    expect(await countStale()).toBe(initialStaleCount);
    return subscription;
  };

  const initial = await subscribe("initial");
  expect((await deliver("evt_d40_restore_cancel", "subscription.canceled", hostedAt(81), {
    ...initial, status: "canceled",
  })).status).toBe(200);
  await refresh();
  const lapsed = await current();
  expect(lapsed).toMatchObject({ baseSourceKind: "none", productPlanKey: null });

  for (const action of ["refund", "chargeback"] as const) {
    const subscription = await subscribe(action);
    await store.pointWorkspace(target.workspace.toString(), lapsed!.id);
    expect(await current()).toMatchObject({ productPlanKey: "hosted_business" });
    const transactionId = `txn_d40_restore_${action}`;
    expect((await deliver(`evt_d40_restore_txn_${action}`, "transaction.completed", hostedAt(82), {
      id: transactionId, status: "completed", subscription_id: subscription.id, customer_id: subscription.customer_id,
    })).status).toBe(200);
    expect((await deliver(`evt_d40_restore_revoke_${action}`, "adjustment.updated", hostedAt(83), {
      id: `adj_d40_restore_${action}`, action, type: "full", status: "approved", transaction_id: transactionId,
      customer_id: subscription.customer_id,
    })).status).toBe(200);
    if (action === "refund") {
      expect(await countStale()).toBe(initialStaleCount + 1);
      await refresh();
    }
    expect(await current()).toMatchObject({ id: lapsed!.id, baseSourceKind: "none", productPlanKey: null, aiActions: [] });
    expect(await countStale()).toBe(initialStaleCount);
  }
});

localTest("先收到的全额退款在签名交易通知补齐后撤权", async () => {
  const target = await claimTarget("d40_refund_first");
  const active = hostedData("sub_d40_refund_first", 3);
  const payment = { id: "txn_d40_refund_first", status: "completed", subscription_id: active.id,
    customer_id: active.customer_id };
  const refund = { id: "adj_d40_refund_first", transaction_id: payment.id, customer_id: payment.customer_id,
    status: "approved", action: "refund", type: "full" };
  expect((await deliver("evt_d40_refund_first_subscription", "subscription.created", hostedAt(70), active)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  expect((await deliver("evt_d40_refund_first_adjustment", "adjustment.updated", hostedAt(72), refund)).status).toBe(200);
  expect(await quotaItems(target.workspace)).toMatchObject([{ status: "active" }]);
  expect((await deliver("evt_d40_refund_first_payment", "transaction.completed", hostedAt(71), payment)).status).toBe(200);
  expect(await quotaItems(target.workspace)).toMatchObject([{ status: "ended", ended_reason: "refund" }]);
  const ai = new AiAllowanceService({ systemSession: async () => db, workspaceSession: async () => db });
  expect(await ai.entitledActions("ws_d40_refund_first")).toEqual([]);
  expect(await new HostedTranscriptionQuota("ws_d40_refund_first", async () => db).take(1)).toBe(false);
});

const capturedTotals = (currency: "CNY" | "USD", subtotal: number, tax: number) => ({
  currency_code: currency, subtotal: String(subtotal), tax: String(tax),
  total: String(subtotal + tax), grand_total: String(subtotal + tax), discount: "0", credit: "0", balance: "0",
});

function liveAnnualPayment(id: string, token: string) {
  const data = annualPayment(id, 3, token);
  const price = data.items[0]!.price;
  return {
    ...data, items: [{ quantity: 3, price: { ...price, unit_price: { ...price.unit_price, amount: "168000" }, tax_mode: "internal" } }],
    details: { totals: capturedTotals("CNY", 490_000, 14_000) },
  };
}

function sendLiveAnnual(data: ReturnType<typeof liveAnnualPayment>, suffix = "", target = liveProduction) {
  const eventId = `evt_${data.id}${suffix}`;
  return deliver(eventId, "transaction.completed", iso(Date.now()), data, `ntf_${eventId}`, target);
}

localTest("正式环境开关下的一次性直购仅向待认领来源发公司通知", async () => {
  const alerts: OpsAlert[] = [];
  const alertPendingClaim = async (alert: OpsAlert) => { alerts.push(alert); };
  const handler = (liveAutoProvision: "off" | "on") => createPaddleWebhookRoutes({ environment: "production", secret,
    persist: createPaddleEventStore(async () => db, { liveAutoProvision, alertPendingClaim }),
  });
  const direct = { ...liveAnnualPayment("txn_live_direct_annual", ""), custom_data: { plan_code: "team_cny_annual_once" } };
  expect((await sendLiveAnnual(direct, "_disabled", handler("off"))).status).toBe(200);
  expect(alerts).toEqual([]);
  // 使用同一款隔离目录价格模拟开通后的另一笔付款。
  const enabledPayment = { ...direct, id: "txn_live_direct_annual_enabled" };
  const enabledHandler = handler("on");
  expect((await sendLiveAnnual(enabledPayment, "", enabledHandler)).status).toBe(200);
  expect(await liveTransactionSnapshot(enabledPayment.id)).toMatchObject({ quota_state: "pending_claim" });
  expect((await sendLiveAnnual(enabledPayment, "_repeat", enabledHandler)).status).toBe(200);
  expect(alerts).toEqual([{
    key: "paddle-pending-claim:production:" + enabledPayment.id,
    severity: "info", title: "Paddle 付款待认领",
    detail: {
      environment: "production", transactionId: enabledPayment.id,
      customerId: enabledPayment.customer_id, currency: "CNY", amountMinor: "504000",
    },
  }]);
}, 15_000);

async function liveTransactionSnapshot(transactionId: string) {
  const [snapshot] = await db.query<[{ status: string; quota_state?: string; auto_review_reason?: string; latest_event_id?: string }]>(
    "SELECT * FROM ONLY $id;", { id: new RecordId("billing_transaction", ["production", transactionId]) },
  ).collect();
  return snapshot;
}

async function consumedClaim(token: string) {
  const [consumed] = await db.query<[RecordId | undefined]>(
    "SELECT VALUE consumed_by FROM ONLY $id;", { id: paddleCheckoutClaimId(token) },
  ).collect();
  return consumed;
}

localTest("正式开关关闭只入账，开启后年付可认领，重放和重复完成通知只授予一次", async () => {
  const key = "live_annual";
  const target = await checkoutTarget(key, true);
  const disabledCheckout = checkoutRoutes(paddleHostedEnvironment("production", "off"));
  expect((await issueCheckout(key, undefined, disabledCheckout)).status).toBe(503);
  const token = await checkoutToken(key, liveCheckoutApi);
  const off = liveAnnualPayment("txn_live_disabled", token);
  expect((await sendLiveAnnual(off, "", production)).status).toBe(200);
  expect(await liveTransactionSnapshot(off.id)).toMatchObject({ status: "completed" });
  expect((await liveTransactionSnapshot(off.id)).quota_state).toBeUndefined();
  expect(await consumedClaim(token)).toBeUndefined();
  expect(await quotaItems(target.workspace)).toMatchObject([{ status: "active", plan_revision: new RecordId("quota_plan_revision", "trial_v4") }]);

  const paid = liveAnnualPayment("txn_live_annual", token);
  expect((await sendLiveAnnual(paid)).status).toBe(200);
  const items = await quotaItems(target.workspace);
  expect(items.find((item) => item.status === "active")).toMatchObject({ seat_quantity: 3, revision: 1 });
  expect(String(await consumedClaim(token))).toBe(String(new RecordId("billing_transaction", ["production", paid.id])));
  expect((await sendLiveAnnual(paid)).status).toBe(200);
  expect((await sendLiveAnnual(paid, "_repeat")).status).toBe(200);
  expect(await liveTransactionSnapshot(paid.id)).toMatchObject({ quota_state: "claimed", latest_event_id: `evt_${paid.id}` });
  expect(await quotaItems(target.workspace)).toEqual(items);
  expect(liveAlerts.filter((alert) => alert.detail?.purchaseId === paid.id)).toEqual([]);
});

localTest("正式年付价格不借用沙箱映射；缺失进入队列并告警，不消耗认领凭证", async () => {
  const key = "live_missing_product_map";
  const target = await checkoutTarget(key);
  const token = await checkoutToken(key, liveCheckoutApi);
  const payment = liveAnnualPayment("txn_live_missing_product", token);
  payment.items[0]!.price.id = "pri_sandboxonly";
  const sandboxOnly = new RecordId("paddle_hosted_product_price", ["sandbox", payment.items[0]!.price.id]);
  await db.query(`CREATE $sandboxOnly SET price_code = "team_cny_annual_once", product_revision = product_plan_revision:hosted_team_v1;`, { sandboxOnly }).collect();
  expect((await sendLiveAnnual(payment)).status).toBe(200);
  expect(await liveTransactionSnapshot(payment.id)).toMatchObject({ quota_state: "review_required", auto_review_reason: "product_mapping_missing" });
  expect(await consumedClaim(token)).toBeUndefined();
  expect(await quotaItems(target.workspace)).toEqual([]);
  expect(liveAlerts.find((alert) => alert.detail?.purchaseId === payment.id)?.detail?.reason).toBe("product_mapping_missing");
  expect((await listPendingPaddleClaims(db, "production", 0)).items).toContainEqual(expect.objectContaining({
    subscriptionId: payment.id, purchaseKind: "annual_transaction", reviewReason: "product_mapping_missing",
  }));
});

localTest("存量按末次签名通知只读盘点，回填仅写入一次并刷新权益；年付转录额度按席共用", async () => {
  const key = "legacy_paid_product";
  const target = await checkoutTarget(key);
  const token = await checkoutToken(key);
  const payment = annualPayment("txn_legacy_paid_product", 3, token);
  expect((await deliver("evt_legacy_paid_product", "transaction.completed", iso(Date.now()), payment)).status).toBe(200);
  const item = (await quotaItems(target.workspace))[0]!;
  await db.query(`
    UPDATE $item UNSET product_plan_revision;
    UPDATE $billing UNSET hosted_price_id;
  `, { item: item.id, billing: new RecordId("billing_transaction", ["sandbox", payment.id]) }).collect();
  expect(await db.query("RETURN fn::hosted_workspace_write_state($workspace);", target).collect())
    .toMatchObject([{ hosted: true, read_only: false }]);
  expect((await inventoryUnboundPaddleProducts(db, key)).map(({ revision }) => String(revision))).toEqual(["product_plan_revision:hosted_team_v1"]);
  expect((await quotaItems(target.workspace))[0]?.product_plan_revision).toBeUndefined();
  expect(await backfillUnboundPaddleProduct(db, item.id)).toBe(true);
  expect(await backfillUnboundPaddleProduct(db, item.id)).toBe(false);
  expect(await inventoryUnboundPaddleProducts(db, key)).toEqual([]);
  expect((await quotaItems(target.workspace))[0]).toMatchObject({ revision: 2, product_plan_revision: new RecordId("product_plan_revision", "hosted_team_v1") });

  const bytesPerSecond = 16_000;
  const cap = 5 * 3 * 3600 * bytesPerSecond;
  const source = new RecordId("quota_subscription", ["paddle", "sandbox", payment.id]);
  const billing = new RecordId("billing_transaction", ["sandbox", payment.id]);
  const [period] = await db.query<[DateTime]>("SELECT VALUE current_period_start FROM ONLY $billing;", { billing }).collect();
  const usage = new RecordId("hosted_transcription_usage", [`ws_${key}`, String(source), period.toDate().toISOString()]);
  await db.query("CREATE $usage SET samples = $used;", { usage, used: cap - 2 * bytesPerSecond }).collect();
  const first = new HostedTranscriptionQuota(`ws_${key}`, async () => db);
  const second = new HostedTranscriptionQuota(`ws_${key}`, async () => db);
  expect(await first.take(bytesPerSecond)).toBe(true);
  await first.close();
  expect(await second.take(bytesPerSecond)).toBe(true);
  expect(await second.take(1)).toBe(false);
  await second.close();
});

localTest("未回填的旧 Paddle 认领失效后仍锁定，未认领工作区保持可写", async () => {
  const key = "legacy_claim_write_state";
  const database = `ws_${key}`;
  const target = await claimTarget(key);
  const neverHosted = await claimTarget("unclaimed_write_state", "manual");
  const subscription = hostedData("sub_legacy_claim_write_state", 3);
  const root = await db.forkSession();
  try {
    await db.query(`DEFINE DATABASE ${database};`).collect();
    await root.use({ namespace, database });
    const scripts = await loadTemplateScripts();
    for (const version of [92, 102]) await root.query(scripts.find(script => script.version === version)!.sql).collect();
    await root.query(`
      DEFINE TABLE e2_protected SCHEMALESS
        PERMISSIONS FOR select FULL FOR create WHERE fn::workspace_writes_allowed();
      DEFINE ACCESS e2_writer ON DATABASE TYPE RECORD
        SIGNIN (SELECT * FROM ONLY e2_actor:writer WHERE $pass = "fixture")
        DURATION FOR SESSION 1h;
      CREATE e2_actor:writer;
    `).collect();
    const writer = new Surreal();
    try {
      await writer.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", { namespace, database });
      await writer.signin({ namespace, database, access: "e2_writer", variables: { pass: "fixture" } });
      expect(await writer.query("CREATE e2_protected:before;").collect()).toMatchObject([[{ id: new RecordId("e2_protected", "before") }]]);
      expect((await deliver("evt_legacy_claim_create", "subscription.created", hostedAt(1), subscription)).status).toBe(200);
      expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: subscription.id })).toBe("claimed");
      const item = (await quotaItems(target.workspace))[0]!;
      await db.query("UPDATE $item UNSET product_plan_revision;", { item: item.id }).collect();
      const state = (workspace: StringRecordId) =>
        db.query("RETURN fn::hosted_workspace_write_state($workspace);", { workspace }).collect();
      expect(await state(target.workspace)).toMatchObject([{ hosted: true, read_only: false }]);
      expect(await state(neverHosted.workspace)).toMatchObject([{ hosted: false, read_only: false }]);
      expect(await new HostedTranscriptionQuota(database, async () => db).take(1)).toBe(false);
      expect((await deliver("evt_legacy_claim_cancel", "subscription.canceled", hostedAt(2), {
        ...subscription, status: "canceled",
      })).status).toBe(200);
      expect((await quotaItems(target.workspace))[0]?.product_plan_revision).toBeUndefined();
      expect(await state(target.workspace)).toMatchObject([{ hosted: true, read_only: true }]);
      expect(await isWorkspaceReadOnly(database, db)).toBe(true);
      expect(await root.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([false]);
      await root.query("DELETE workspace_write_state:current;").collect();
      expect(await root.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([false]);
      await writer.query("CREATE e2_protected:after;").collect().catch(() => undefined);
      expect(await writer.query("SELECT VALUE id FROM e2_protected;").collect()).toEqual([[new RecordId("e2_protected", "before")]]);
    } finally {
      await writer.close();
    }
  } finally {
    await root.closeSession();
  }
});

localTest("开启正式托管开通后，私有云 CNY 续费仍进入原订单的签发队列", async () => {
  const orderId = `txn_${"a".repeat(26)}`;
  const renewalId = `txn_${"b".repeat(26)}`;
  const customerId = `ctm_${"c".repeat(26)}`;
  const sendPayment = (id: string, plan: string, date: string, binding: Record<string, string> = {}) => deliver(
    `evt_${id}`, "transaction.completed", date, {
      id, status: "completed", customer_id: customerId, currency_code: "CNY", subscription_id: null, origin: "api",
      items: [{ quantity: 1, price: {
        type: "standard", unit_price: { currency_code: "CNY" }, billing_cycle: null, custom_data: { plan_code: plan },
      } }],
      custom_data: { plan_code: plan, ...binding },
    }, undefined, liveProduction,
  );
  expect((await sendPayment(orderId, "pc_license_cny", "2025-12-30T00:00:00Z")).status).toBe(200);
  expect((await sendPayment(renewalId, "pc_support_cny_once", "2026-12-24T00:00:00Z", {
    delivery_order_id: orderId,
  })).status).toBe(200);

  const [renewal] = await db.query<[{ status: string; order: RecordId } | undefined]>(
    "SELECT status, order FROM ONLY $id;", { id: new RecordId("delivery_license_renewal", ["production", renewalId]) },
  ).collect();
  expect(renewal).toEqual({ status: "pending", order: new RecordId("delivery_order", ["production", orderId]) });
  expect((await liveTransactionSnapshot(renewalId)).quota_state).toBeUndefined();
  expect(liveAlerts.filter((alert) => alert.detail?.purchaseId === renewalId)).toEqual([]);
});

localTest("金额、币种或套餐不一致进入人工复核，后到通知和重放不消费凭证或重复告警", async () => {
  const key = "live_mismatch";
  const target = await checkoutTarget(key, true);
  const token = await checkoutToken(key, liveCheckoutApi);
  const invalid = [
    (payment: ReturnType<typeof liveAnnualPayment>) => ({ ...payment, details: { totals: capturedTotals("CNY", 400, 100) } }),
    (payment: ReturnType<typeof liveAnnualPayment>) => ({ ...payment, currency_code: "USD" }),
    (payment: ReturnType<typeof liveAnnualPayment>) => ({ ...payment, custom_data: { ...payment.custom_data, plan_code: "business_cny_annual_once" } }),
  ];
  for (const [index, reason] of ["amount_mismatch", "currency_mismatch", "plan_mismatch"].entries()) {
    const paid = liveAnnualPayment(`txn_live_invalid${index}`, token);
    const bad = invalid[index]!(paid);
    expect((await sendLiveAnnual(bad)).status).toBe(200);
    expect((await sendLiveAnnual(bad)).status).toBe(200);
    expect((await sendLiveAnnual(paid, "_later")).status).toBe(200);
    expect(await liveTransactionSnapshot(paid.id)).toMatchObject({ quota_state: "review_required", auto_review_reason: reason });
    expect(liveAlerts.filter((alert) => alert.detail?.purchaseId === paid.id)).toEqual([{
      key: `paddle-live-review:${paid.id}`,
      severity: "warning", title: "Paddle 正式环境自动开通需要人工复核",
      detail: { purchaseId: paid.id, eventId: `evt_${paid.id}`, reason },
    }]);
  }
  expect(await consumedClaim(token)).toBeUndefined();
  expect(await quotaItems(target.workspace)).toHaveLength(1);
});

localTest("正式循环订阅以首笔完成付款开通，支持两种到达顺序和并发通知", async () => {
  for (const order of ["subscription_first", "payment_first", "concurrent"]) {
    const target = await checkoutTarget(`live_${order}`, true);
    const token = await checkoutToken(`live_${order}`, liveCheckoutApi);
    const subscription = hostedCheckoutData(`sub_live_${order}`, 4, token);
    const transactionId = `txn_live${order.replaceAll("_", "")}`;
    const price = {
      ...subscription.items[0]!.price, unit_price: { currency_code: "USD", amount: "4900" }, tax_mode: "external",
    };
    const items = [{ price, quantity: 4, recurring: true }];
    const created = { ...subscription, items, transaction_id: transactionId };
    const completed = {
      ...subscription, items, id: transactionId, subscription_id: subscription.id, status: "completed",
      details: { totals: capturedTotals("USD", 19_600, 800) },
    };
    const occurred = Date.now();
    const sendSubscription = () => deliver(`evt_${subscription.id}`, "subscription.created", iso(occurred), created, undefined, liveProduction);
    const sendPayment = () => deliver(`evt_${transactionId}`, "transaction.completed", iso(occurred + 1), completed, undefined, liveProduction);
    if (order === "concurrent") {
      expect((await Promise.all([sendSubscription(), sendPayment()])).map((response) => response.status)).toEqual([200, 200]);
    } else {
      const [first, second] = order === "payment_first" ? [sendPayment, sendSubscription] : [sendSubscription, sendPayment];
      expect((await first()).status).toBe(200);
      expect(await consumedClaim(token)).toBeUndefined();
      expect((await second()).status).toBe(200);
    }
    expect(await subscriptionSnapshot(subscription.id, "production")).toMatchObject({ quota_state: "claimed", seat_quantity: 4 });
    const itemsAfter = await quotaItems(target.workspace);
    expect(itemsAfter).toHaveLength(2);
    expect(itemsAfter.find((item) => item.status === "active")).toMatchObject({ seat_quantity: 4, revision: 1 });
    const [source] = await db.query<[{ provider: string }]>("SELECT * FROM ONLY $id;", {
      id: new RecordId("quota_subscription", ["paddle", "production", subscription.id]),
    }).collect();
    expect(source.provider).toBe("paddle:production");
    expect((await sendSubscription()).status).toBe(200);
    expect((await sendPayment()).status).toBe(200);
    expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({ revision: 1 });
  }
});

localTest("正式订阅收到签名的换席、换档和取消通知后重算产品额度", async () => {
  const key = "live_subscription_changes";
  const target = await checkoutTarget(key, true);
  const token = await checkoutToken(key, liveCheckoutApi);
  const subscription = hostedCheckoutData("sub_livechanges", 4, token);
  const transactionId = "txn_livechanges";
  const price = {
    ...subscription.items[0]!.price, unit_price: { currency_code: "USD", amount: "4900" }, tax_mode: "external",
  };
  const items = [{ price, quantity: 4, recurring: true }];
  const occurred = Date.now();
  const notify = (id: string, type: string, offset: number, payload: Record<string, unknown>) =>
    deliver(`evt_livechanges_${id}`, type, iso(occurred + offset), payload, undefined, liveProduction);
  expect((await notify("created", "subscription.created", 0, { ...subscription, items, transaction_id: transactionId })).status).toBe(200);
  expect((await notify("paid", "transaction.completed", 1, {
    ...subscription, items, id: transactionId, subscription_id: subscription.id, status: "completed",
    details: { totals: capturedTotals("USD", 19_600, 800) },
  })).status).toBe(200);

  const products = new ProductEntitlementService(
    new SurrealProductEntitlementStore(async () => queryClient, namespace),
  );
  const planCycle = async (correlationId: string) =>
    (await products.refreshSubscriptionDriven(target.workspace.toString(), { correlationId })).planCycle;
  expect(await planCycle("portal-initial")).toMatchObject({ cycleAllowance: 800 });

  expect((await notify("seats", "subscription.updated", 2, {
    ...subscription, items: [{ ...items[0]!, quantity: 6 }],
  })).status).toBe(200);
  expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({
    seat_quantity: 6, product_plan_revision: new RecordId("product_plan_revision", "hosted_team_v1"),
  });
  expect(await planCycle("portal-seats")).toMatchObject({ cycleAllowance: 1_200 });

  const upgrade = {
    ...subscription, items: [{ quantity: 7, recurring: true, price: {
      ...price, id: "pri_hostedbusiness", custom_data: { plan_code: "business_usd_monthly" },
      unit_price: { currency_code: "USD", amount: "9900" },
    } }],
  };
  // 原结账的 custom_data 不会随订阅档位更新。
  expect((await notify("tier", "subscription.updated", 3, upgrade)).status).toBe(200);
  expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({
    seat_quantity: 7, product_plan_revision: new RecordId("product_plan_revision", "hosted_business_v1"),
  });
  expect(await planCycle("portal-tier")).toMatchObject({ cycleAllowance: 4_200 });

  expect((await notify("canceled", "subscription.canceled", 4, {
    ...upgrade, status: "canceled", items: [], current_billing_period: null,
  })).status).toBe(200);
  expect((await quotaItems(target.workspace)).find((item) => item.ended_reason === "canceled")).toMatchObject({
    status: "ended", seat_quantity: 7,
  });
  expect(await planCycle("portal-canceled")).toBeNull();
});

localTest("同一计费账户跨工作区并发首开只成功一单，24 小时后可开通新订单", async () => {
  const first = await checkoutTarget("live_limit_a", true);
  const second = await checkoutTarget("live_limit_b", true);
  const third = await checkoutTarget("live_limit_c", true);
  for (const target of [second, third]) {
    await db.query(`
      LET $trial = SELECT VALUE subscription FROM ONLY quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;
      UPDATE $trial SET billing_account = $account;
    `, { workspace: target.workspace, account: first.billingAccount }).collect();
  }
  const [tokenA, tokenB, tokenC] = await Promise.all(["a", "b", "c"].map((suffix) => checkoutToken(`live_limit_${suffix}`, liveCheckoutApi)));
  const paidA = liveAnnualPayment("txn_livelimita", tokenA!);
  const paidB = liveAnnualPayment("txn_livelimitb", tokenB!);
  expect((await Promise.all([sendLiveAnnual(paidA), sendLiveAnnual(paidB)])).map((response) => response.status)).toEqual([200, 200]);
  const states = await Promise.all([paidA, paidB].map((paid) => liveTransactionSnapshot(paid.id)));
  expect(states.map((state) => state.quota_state).sort()).toEqual(["claimed", "review_required"]);
  const blocked = states[0]?.quota_state === "review_required" ? paidA : paidB;
  expect(await liveTransactionSnapshot(blocked.id)).toMatchObject({ auto_review_reason: "account_limit" });
  expect(await consumedClaim(blocked.custom_data.workspace_claim_token!)).toBeUndefined();
  expect(liveAlerts.filter((alert) => alert.detail?.purchaseId === blocked.id)).toHaveLength(1);

  await db.query("UPDATE $account SET paddle_live_granted_at = time::now() - 24h;", { account: first.billingAccount }).collect();
  expect((await sendLiveAnnual(blocked, "_repeat")).status).toBe(200);
  expect((await liveTransactionSnapshot(blocked.id)).quota_state).toBe("review_required");
  const next = liveAnnualPayment("txn_livelimitc", tokenC!);
  expect((await sendLiveAnnual(next)).status).toBe(200);
  expect(await liveTransactionSnapshot(next.id)).toMatchObject({ quota_state: "claimed" });
});

localTest("已认领托管订阅同档续费保留原修订，不因价格映射新版而换档", async () => {
  const target = await claimTarget("hosted_renewal_product");
  const initial = hostedData("sub_hosted_renewal_product", 3);
  expect((await deliver("evt_hosted_renewal_created", "subscription.created", hostedAt(20), initial)).status).toBe(200);
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: initial.id })).toBe("claimed");
  await db.query(`
    CREATE product_plan_revision:hosted_team_fixture_v2 SET plan = product_plan:hosted_team, revision = 2,
      resource_template = quota_plan_revision:max_v4, content_template = content_template_revision:hosted_v1,
      ai_template = ai_template_revision:hosted_v1, feature_template = feature_template_revision:hosted_team_v1,
      created_by_subject = "fixture", correlation_id = "fixture";
    CREATE paddle_hosted_product_price:["sandbox", "pri_teamrenew"] SET
      price_code = "team_usd_monthly", product_revision = product_plan_revision:hosted_team_fixture_v2;
  `).collect();
  const renewal = hostedData(initial.id, 3);
  renewal.items[0]!.price.id = "pri_teamrenew";
  renewal.current_billing_period = { starts_at: iso(periodStart + 1_000), ends_at: iso(periodEnd + 1_000) };
  expect((await deliver("evt_hosted_renewal_invoice", "subscription.updated", hostedAt(21), renewal)).status).toBe(200);
  expect((await quotaItems(target.workspace))[0]).toMatchObject({
    effective_until: new DateTime(renewal.current_billing_period.ends_at),
    product_plan_revision: new RecordId("product_plan_revision", "hosted_team_v1"),
  });
});

localTest("未知事件类型只入库不投影，重放去重且不报错", async () => {
  const customer = {
    id: "ctm_unknown_kind", name: "Fixture", email: "fixture@example.com", status: "active",
  };
  expect((await deliver("evt_unknown_kind", "customer.created", occurredAt, customer)).status).toBe(200);
  expect((await deliver("evt_unknown_kind", "customer.created", occurredAt, customer)).status).toBe(200);
  expect((await deliver("evt_unknown_kind_2", "price.updated", occurredAt, {
    id: "pri_unknown", product_id: "pro_unknown", status: "active",
  })).status).toBe(200);
  const [events, transactions, subscriptions] = await db.query<[unknown[], unknown[], unknown[]]>(`
    SELECT event_id, event_type FROM billing_event WHERE event_id IN ["evt_unknown_kind", "evt_unknown_kind_2"];
    SELECT id FROM billing_transaction WHERE transaction_id = "ctm_unknown_kind";
    SELECT id FROM billing_subscription WHERE subscription_id = "ctm_unknown_kind";
  `).collect();
  expect(events).toHaveLength(2);
  expect(events.map((row) => (row as { event_type: string }).event_type).sort())
    .toEqual(["customer.created", "price.updated"]);
  expect(transactions).toEqual([]);
  expect(subscriptions).toEqual([]);
});

localTest("transaction.paid 只入账不授予，completed 才开通年付权益", async () => {
  const key = "zz_paid_vs_completed";
  const target = await checkoutTarget(key);
  await db.query("DEFINE DATABASE ws_zz_paid_vs_completed;").collect();
  const token = await checkoutToken(key);
  const transaction = annualPayment("txn_paid_first", 3, token, "team_cny_annual_once");
  // completed 取当前时刻（与既有年付测试同一口径），paid 早 500ms 到达。
  const completedAt = Date.now();
  const base = completedAt - 500;
  const plannedEnd = new Date(completedAt);
  const paidMonth = plannedEnd.getUTCMonth();
  plannedEnd.setUTCFullYear(plannedEnd.getUTCFullYear() + 1);
  if (plannedEnd.getUTCMonth() !== paidMonth) plannedEnd.setUTCDate(0);

  // paid 是捕获通知：落 billing_event 与交易快照，但不消耗凭证、不开通权益。
  expect((await deliver("evt_paid_first", "transaction.paid", iso(base), {
    ...transaction, status: "paid",
  })).status).toBe(200);
  expect(await quotaItems(target.workspace)).toEqual([]);
  const [claim] = await db.query<[{ consumed_by?: unknown }]>(
    "SELECT * FROM ONLY $id;", { id: paddleCheckoutClaimId(token) }).collect();
  expect(claim.consumed_by).toBeUndefined();
  const [paidSnapshot] = await db.query<[{ status: string }]>(
    "SELECT VALUE status FROM ONLY $billing;",
    { billing: new RecordId("billing_transaction", ["sandbox", transaction.id]) }).collect();
  expect(paidSnapshot).toBe("paid");

  // completed 到达后正常开通，时间从 completed 的发生时间起算。
  expect((await deliver("evt_completed_after_paid", "transaction.completed", iso(completedAt), transaction)).status).toBe(200);
  expect(await quotaItems(target.workspace)).toMatchObject([{
    seat_quantity: 3, revision: 1, effective_until: new DateTime(plannedEnd.toISOString()),
  }]);
}, 15_000);

async function productionTrialTarget(key: string) {
  // 复刻生产邀请链路真实形态：manual+active 订阅挂试用计划修订，
  // 试用计费账户即个人计费账户（personal:<subject>），用户为 owner。
  // 与 claimTarget 的 trialing fixture 区分——这是 085 修复前被判 conflict 的形态。
  const workspace = new StringRecordId(`workspace:${key}`);
  const billingAccount = new StringRecordId(`billing_account:${key}`);
  await db.query(`
    CREATE $workspace CONTENT { db_name: $database, owner_subject: $subject, slug: $key, name: $key, status: "active" };
    INSERT INTO user_workspace_index { workspace: $workspace, subject: $subject, email: $email, db_name: $database, role: "admin" };
    LET $billing = (INSERT INTO billing_account { account_key: $accountKey, name: $email, kind: "personal", status: "active" }
      ON DUPLICATE KEY UPDATE account_key = account_key)[0];
    INSERT INTO billing_account_member { billing_account: $billing.id, subject: $subject, role: "owner", status: "active" }
      ON DUPLICATE KEY UPDATE role = role;
    LET $sub = CREATE ONLY quota_subscription CONTENT {
      billing_account: $billing.id, source: "manual", status: "active",
      revision: 1, correlation_id: "fixture"
    };
    CREATE quota_subscription_item CONTENT { subscription: $sub.id, workspace: $workspace, status: "active",
      plan_revision: quota_plan_revision:trial_v4, revision: 1, effective_from: $start, correlation_id: "fixture" };
  `, { workspace, billingAccount, database: `ws_${key}`, key, subject: checkoutSubject, email: checkoutEmail,
    accountKey: `personal:${checkoutSubject}`, start: new DateTime(iso(periodStart)) }).collect();
  return { workspace, billingAccount, customerId: checkoutCustomer, actorSubject: checkoutSubject };
}

localTest("manual+active 试用工作区可签发 checkout，年付完成后替换试用权益", async () => {
  const key = "zz_active_trial_upgrade";
  const target = await productionTrialTarget(key);
  await db.query("DEFINE DATABASE ws_zz_active_trial_upgrade;").collect();

  const statusBefore = await checkoutApi.request(`/api/workspaces/${key}/billing/checkout`);
  expect(statusBefore.status).toBe(200);
  expect(await statusBefore.json()).toMatchObject({ available: true });

  const token = await checkoutToken(key);
  const transaction = annualPayment("txn_active_trial_annual", 4, token, "team_cny_annual_once");
  const paidAt = Date.now();
  const plannedEnd = new Date(paidAt);
  const paidMonth = plannedEnd.getUTCMonth();
  plannedEnd.setUTCFullYear(plannedEnd.getUTCFullYear() + 1);
  if (plannedEnd.getUTCMonth() !== paidMonth) plannedEnd.setUTCDate(0);
  expect((await deliver("evt_active_trial_annual", "transaction.completed", iso(paidAt), transaction)).status).toBe(200);

  const items = await quotaItems(target.workspace);
  expect(items).toHaveLength(2);
  const paid = items.find((item) => item.status === "active");
  expect(paid).toMatchObject({ seat_quantity: 4, revision: 1, effective_until: new DateTime(plannedEnd.toISOString()) });
  expect(items.find((item) => item.status === "ended")?.ended_reason).toBe("paddle_trial_conversion");
}, 15_000);

localTest("非试用计划的 manual+active 分配仍判 assignment-conflict", async () => {
  // 运营赠送的正式套餐（非试用模板）不可被自服务购买静默替换，维持人工处理。
  const key = "zz_comped_pro";
  const workspace = new StringRecordId(`workspace:${key}`);
  const billingAccount = new StringRecordId(`billing_account:${key}`);
  await db.query(`
    CREATE $workspace CONTENT { db_name: $database, owner_subject: $subject, slug: $key, name: $key, status: "active" };
    INSERT INTO user_workspace_index { workspace: $workspace, subject: $subject, email: $email, db_name: $database, role: "admin" };
    LET $billing = (INSERT INTO billing_account { account_key: $accountKey, name: $email, kind: "personal", status: "active" }
      ON DUPLICATE KEY UPDATE account_key = account_key)[0];
    INSERT INTO billing_account_member { billing_account: $billing.id, subject: $subject, role: "owner", status: "active" }
      ON DUPLICATE KEY UPDATE role = role;
    LET $sub = CREATE ONLY quota_subscription CONTENT {
      billing_account: $billing.id, source: "manual", status: "active",
      revision: 1, correlation_id: "fixture"
    };
    CREATE quota_subscription_item CONTENT { subscription: $sub.id, workspace: $workspace, status: "active",
      plan_revision: quota_plan_revision:pro_v1, revision: 1, effective_from: $start, correlation_id: "fixture" };
  `, { workspace, billingAccount, database: `ws_${key}`, key, subject: checkoutSubject, email: checkoutEmail,
    accountKey: `personal:${checkoutSubject}`, start: new DateTime(iso(periodStart)) }).collect();

  const status = await checkoutApi.request(`/api/workspaces/${key}/billing/checkout`);
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ available: false });
  const issued = await issueCheckout(key);
  expect(issued.status).toBe(409);
  expect(((await issued.json()) as { error?: { code?: string } }).error?.code).toBe("paddle-checkout-assignment-conflict");
}, 15_000);


function createQueuedPaddleHarness(processEvent?: ReturnType<typeof createPaddleEventProcessor>) {
  const realProcess = createPaddleEventProcessor(async () => db, {
    alertAdjustment: async () => {},
    alertChargeback: async () => {},
    alertPendingClaim: async () => {},
    alert: async () => {},
  });
  const inbox = createPaddleEventInbox(async () => db);
  return {
    app: createPaddleWebhookRoutes({ environment: "sandbox", secret, persist: inbox }),
    processEvent: processEvent ?? realProcess,
  };
}

async function drainPaddleEvents(worker: PaddleEventWorker, maxRuns = 30) {
  for (let run = 0; run < maxRuns; run += 1) {
    const result = await worker.runOnce();
    if (result === "idle") return;
    if (result === "terminal_failed") throw new Error("paddle event terminal failure in fixture");
    if (result === "retry_scheduled") {
      await db.query('UPDATE billing_event_state SET next_attempt_at = time::now() - 1ms WHERE state = "failed";').collect();
    }
  }
  throw new Error("paddle event queue did not drain");
}

localTest("webhook 并发恢复先落库回 200，内部 worker 退避恢复写权限且结果一致", async () => {
  const key = "queued_write_state";
  const database = "ws_queued_write_state";
  const target = await claimTarget(key);
  const active = hostedData("sub_queued_write_state", 3);
  const payment = { id: "txn_queued_write_state000000", status: "completed", customer_id: target.customerId, subscription_id: active.id };
  const queued = createQueuedPaddleHarness();
  const send = (eventId: string, type: string, occurred: string, data: Record<string, unknown>) =>
    deliver(eventId, type, occurred, data, undefined, queued.app);
  const root = await db.forkSession();
  try {
    await db.query(`DEFINE DATABASE ${database};`).collect();
    await root.use({ namespace, database });
    const script = (await loadTemplateScripts()).find(({ version }) => version === 92)!;
    await root.query(script.sql).collect();
    const native = new SurrealNativeQuotaClient(queryClient);
    const authority = new SurrealQuotaControlPlaneStore(queryClient);
    const materializer = new MaterializationWorker(authority, new QuotaReconciler(authority, native), "queued-fixture-recovery");
    const refresh = new SurrealEntitlementRefreshService(queryClient);
    const applyQuota = async (event: string) => {
      await refresh.refreshWorkspace({
        workspace: target.workspace, at: DateTime.now(), operationKind: "provider_update",
        actorKind: "provider", correlationId: event, causationId: event,
      });
      expect(await materializer.runOnce(target.workspace)).toMatchObject({ kind: "processed", reconcile: { kind: "succeeded" } });
    };
    const read = () => root.query("RETURN fn::workspace_writes_allowed();").collect();
    const worker = () => new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent, workerId: "queued-write-state" });

    expect((await send("evt_qws_create", "subscription.created", hostedAt(10), active)).status).toBe(200);
    expect((await db.query<[unknown[]]>('SELECT * FROM billing_subscription WHERE subscription_id = "sub_queued_write_state";').collect())[0]).toHaveLength(0);
    await drainPaddleEvents(worker());
    expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
    await applyQuota("queued-active-quota");
    expect(await read()).toEqual([true]);

    expect((await send("evt_qws_pause", "subscription.paused", hostedAt(11), { ...active, status: "paused" })).status).toBe(200);
    await drainPaddleEvents(worker());
    await applyQuota("queued-paused-quota");
    expect(await read()).toEqual([false]);

    await db.query(`UPDATE workspace_quota_runtime SET lease_owner = "periodic-worker",
      lease_expires_at = time::now() + 1m WHERE workspace = $workspace;`, target).collect();
    const burst = await Promise.all([
      send("evt_qws_resumed", "subscription.resumed", hostedAt(12), active),
      send("evt_qws_updated", "subscription.updated", hostedAt(13), active),
      send("evt_qws_paid", "transaction.completed", hostedAt(14), payment),
    ]);
    expect(burst.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(await read()).toEqual([false]);
    expect(await worker().runOnce()).toBe("retry_scheduled");
    expect(await read()).toEqual([false]);

    await db.query("UPDATE workspace_quota_runtime SET lease_expires_at = time::now() - 1s WHERE workspace = $workspace;", target).collect();
    await db.query('UPDATE billing_event_state SET next_attempt_at = time::now() - 1ms WHERE event_id = "evt_qws_resumed";').collect();
    await drainPaddleEvents(worker());
    expect(await read()).toEqual([true]);
    const [states] = await db.query<[string[]]>(`
      SELECT VALUE state FROM billing_event_state WHERE event_id INSIDE ["evt_qws_resumed", "evt_qws_updated", "evt_qws_paid"] ORDER BY event_id;
    `).collect();
    expect(states).toEqual(["processed", "processed", "processed"]);
  } finally {
    await root.closeSession();
  }
}, 20_000);

localTest("webhook 队列用哈希引用重放 checkout claim，原文 token 不落库", async () => {
  const target = await checkoutTarget("queued_self_claim", true);
  const token = await checkoutToken("queued_self_claim");
  const data = hostedCheckoutData("sub_queued_self_claim", 4, token);
  const queued = createQueuedPaddleHarness();
  expect((await deliver("evt_queued_self_claim", "subscription.created", iso(Date.now()), data, undefined, queued.app)).status).toBe(200);
  const [stored, states] = await db.query<[Record<string, unknown>[], [{ checkout_claim?: RecordId }?] ]>(`
    SELECT VALUE data.custom_data FROM billing_event WHERE event_id = "evt_queued_self_claim";
    SELECT checkout_claim FROM billing_event_state WHERE event_id = "evt_queued_self_claim";
  `).collect();
  expect(stored).toHaveLength(1);
  expect(stored[0]).not.toHaveProperty("workspace_claim_token");
  expect(String(states[0]?.checkout_claim)).toBe(String(paddleCheckoutClaimId(token)));

  const worker = new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent, workerId: "queued-self-claim" });
  expect(await worker.runOnce()).toBe("processed");
  const bound = await subscriptionSnapshot(data.id);
  expect(bound).toMatchObject({ quota_state: "claimed", quota_claim: {
    claimed_by_subject: checkoutSubject, customer_id: checkoutCustomer,
  } });
  expect(String(bound.quota_claim?.workspace)).toBe(String(target.workspace));
  expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({ seat_quantity: 4 });

  // 处理事务已提交、状态回写前崩溃时，接管者会重放同一事件；投影必须保持幂等。
  await db.query(`
    UPDATE billing_event_state SET state = "processing", lease_owner = "crashed-after-projection",
      lease_expires_at = time::now() - 1s WHERE event_id = "evt_queued_self_claim";
  `).collect();
  expect(await new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent, workerId: "replacement-after-projection" }).runOnce()).toBe("processed");
  expect((await quotaItems(target.workspace)).filter((item) => item.status === "active")).toHaveLength(1);
  expect((await quotaItems(target.workspace)).find((item) => item.status === "active")).toMatchObject({ seat_quantity: 4 });
}, 15_000);

localTest("webhook 队列按发生时间处理，重复投递只入库处理一次，乱序不回退快照", async () => {
  const calls: string[] = [];
  const real = createPaddleEventProcessor(async () => db, {
    alertAdjustment: async () => {}, alertChargeback: async () => {}, alertPendingClaim: async () => {}, alert: async () => {},
  });
  const observing = (async (environment: PaddleEnvironment, event: Parameters<typeof real>[1], signal?: AbortSignal) => {
    calls.push(event.event.event_id);
    return await real(environment, event, signal);
  }) as typeof real;
  const queued = createQueuedPaddleHarness(observing);
  const transaction = {
    id: "txn_queue_order", status: "completed", customer_id: "ctm_queue_order", currency_code: "EUR",
    details: { totals: { total: "100" } }, custom_data: { plan_code: "pc_license_eur" },
  };
  const latest = { ...transaction, status: "ready" };
  const responses = await Promise.all([
    deliver("evt_queue_latest", "transaction.updated", "2026-12-03T00:00:03Z", latest, undefined, queued.app),
    deliver("evt_queue_oldest", "transaction.ready", "2026-12-03T00:00:01Z", transaction, undefined, queued.app),
    deliver("evt_queue_dup", "transaction.completed", "2026-12-03T00:00:02Z", transaction, undefined, queued.app),
    deliver("evt_queue_dup", "transaction.completed", "2026-12-03T00:00:02Z", transaction, undefined, queued.app),
  ]);
  expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
  const worker = new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent, workerId: "queue-order" });
  await drainPaddleEvents(worker);
  expect(calls).toEqual(["evt_queue_oldest", "evt_queue_dup", "evt_queue_latest"]);
  const [snapshots] = await db.query<[[{ status?: string }?] ]>('SELECT status FROM billing_transaction WHERE transaction_id = "txn_queue_order";').collect();
  expect(snapshots[0]?.status).toBe("ready");
  const [events, states] = await db.query<[unknown[], unknown[]]>(`
    SELECT * FROM billing_event WHERE event_id = "evt_queue_dup";
    SELECT * FROM billing_event_state WHERE event_id = "evt_queue_dup";
  `).collect();
  expect(events).toHaveLength(1);
  expect(states).toHaveLength(1);
  expect(states[0]).toMatchObject({ state: "processed", processed_at: expect.anything() });
}, 15_000);

localTest("处理成功但状态回写前崩溃的重放不重复撤权修订", async () => {
  const key = "queue_replay_full_refund";
  const target = await claimTarget(key);
  const active = hostedData(`sub_${key}`, 3);
  const queued = createQueuedPaddleHarness();
  const worker = () => new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent, workerId: `replay-refund-${crypto.randomUUID()}` });
  const send = (eventId: string, type: string, occurred: string, data: Record<string, unknown>) =>
    deliver(eventId, type, occurred, data, undefined, queued.app);

  expect((await send(`evt_${key}_sub`, "subscription.created", hostedAt(90), active)).status).toBe(200);
  await drainPaddleEvents(worker());
  expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: active.id })).toBe("claimed");
  const transactionId = `txn_${key}`;
  expect((await send(`evt_${key}_txn`, "transaction.completed", hostedAt(91), {
    id: transactionId, status: "completed", subscription_id: active.id, customer_id: active.customer_id,
  })).status).toBe(200);
  await drainPaddleEvents(worker());
  expect(await quotaItems(target.workspace)).toMatchObject([{ status: "active" }]);

  const adjustmentEvent = `evt_${key}_full_refund`;
  expect((await send(adjustmentEvent, "adjustment.updated", hostedAt(92), {
    id: `adj_${key}_full`, transaction_id: transactionId, customer_id: active.customer_id,
    status: "approved", action: "refund", type: "full",
  })).status).toBe(200);
  await drainPaddleEvents(worker());
  const [revoked] = await quotaItems(target.workspace);
  expect(revoked).toMatchObject({ status: "ended", ended_reason: "refund" });

  await db.query(`
    UPDATE billing_event_state SET state = "processing", lease_owner = "crashed-after-revocation",
      lease_expires_at = time::now() - 1s WHERE event_id = $eventId;
  `, { eventId: adjustmentEvent }).collect();
  expect(await worker().runOnce()).toBe("processed");
  const [replayed] = await quotaItems(target.workspace);
  expect(replayed).toMatchObject({
    status: "ended", ended_reason: "refund", revision: revoked!.revision, effective_until: revoked!.effective_until,
  });
}, 15_000);

localTest("事件落库失败仍返回 5xx，Paddle 重发后可重新入库", async () => {
  const queued = createQueuedPaddleHarness();
  const transaction = {
    id: "txn_queue_insert_retry", status: "completed", customer_id: "ctm_queue_insert", currency_code: "EUR",
    details: { totals: { total: "100" } }, custom_data: { plan_code: "pc_license_eur" },
  };
  const send = () => deliver("evt_queue_insert_retry", "transaction.completed", "2026-12-03T00:00:06Z", transaction, undefined, queued.app);
  await db.query(`
    DEFINE EVENT paddle_queue_insert_failure ON TABLE billing_event WHEN $after.event_id = "evt_queue_insert_retry"
    THEN { THROW "fixture inbox write failure"; };
  `).collect();
  try {
    expect((await send()).status).toBe(500);
    const [events, states] = await db.query<[unknown[], unknown[]]>(`
      SELECT * FROM billing_event WHERE event_id = "evt_queue_insert_retry";
      SELECT * FROM billing_event_state WHERE event_id = "evt_queue_insert_retry";
    `).collect();
    expect(events).toHaveLength(0);
    expect(states).toHaveLength(0);
  } finally {
    await db.query("REMOVE EVENT paddle_queue_insert_failure ON TABLE billing_event;").collect();
  }
  expect((await send()).status).toBe(200);
  const worker = new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent, workerId: "insert-retry-worker" });
  expect(await worker.runOnce()).toBe("processed");
}, 15_000);

localTest("处理中重启由过期租约接管，冲突内部退避重试且终失败发 critical 告警", async () => {
  const queued = createQueuedPaddleHarness();
  const transaction = {
    id: "txn_queue_restart", status: "completed", customer_id: "ctm_queue_restart", currency_code: "EUR",
    details: { totals: { total: "100" } }, custom_data: { plan_code: "pc_license_eur" },
  };
  expect((await deliver("evt_queue_restart", "transaction.completed", "2026-12-03T00:00:04Z", transaction, undefined, queued.app)).status).toBe(200);
  await db.query(`
    UPDATE billing_event_state SET state = "processing", lease_owner = "crashed-worker", attempt_count = 1,
      fencing_token = 7, lease_expires_at = time::now() - 1s WHERE event_id = "evt_queue_restart";
  `).collect();
  const recovered = new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent, workerId: "replacement-worker" });
  expect(await recovered.runOnce()).toBe("processed");

  let conflictAttempts = 0;
  const conflictThenSuccess = (async (...args: Parameters<typeof queued.processEvent>) => {
    conflictAttempts += 1;
    if (conflictAttempts === 1) throw new Error("Transaction conflict: fixture. This transaction can be retried");
    return await queued.processEvent(...args);
  }) as typeof queued.processEvent;
  expect((await deliver("evt_queue_conflict", "transaction.completed", "2026-12-03T00:00:05Z", {
    ...transaction, id: "txn_queue_conflict",
  }, undefined, queued.app)).status).toBe(200);
  const conflicting = new PaddleEventWorker({
    getDb: async () => db, processEvent: conflictThenSuccess, workerId: "conflict-worker", maxAttempts: 2, baseRetryMs: 1,
  });
  expect(await conflicting.runOnce()).toBe("retry_scheduled");
  await db.query('UPDATE billing_event_state SET next_attempt_at = time::now() - 1ms WHERE event_id = "evt_queue_conflict";').collect();
  expect(await conflicting.runOnce()).toBe("processed");
  expect(conflictAttempts).toBe(2);

  const alerts: OpsAlert[] = [];
  let attempts = 0;
  const alwaysFail = (async () => {
    attempts += 1;
    throw new Error("fixture permanent processing failure");
  }) as typeof queued.processEvent;
  expect((await deliver("evt_queue_retry", "transaction.completed", "2026-12-03T00:00:06Z", {
    ...transaction, id: "txn_queue_retry",
  }, undefined, queued.app)).status).toBe(200);
  const retrying = new PaddleEventWorker({
    getDb: async () => db, processEvent: alwaysFail, workerId: "retry-worker", maxAttempts: 2, baseRetryMs: 1,
    alert: async (alert) => { alerts.push(alert); },
  });
  expect(await retrying.runOnce()).toBe("retry_scheduled");
  const [failed] = await db.query<[[{ next_attempt_at?: DateTime; attempt_count: number }?] ]>(
    'SELECT next_attempt_at, attempt_count FROM billing_event_state WHERE event_id = "evt_queue_retry";',
  ).collect();
  expect(failed[0]).toMatchObject({ attempt_count: 1 });
  expect(failed[0]?.next_attempt_at).toBeInstanceOf(DateTime);
  await db.query('UPDATE billing_event_state SET next_attempt_at = time::now() - 1ms WHERE event_id = "evt_queue_retry";').collect();
  expect(await retrying.runOnce()).toBe("terminal_failed");
  expect(attempts).toBe(2);
  expect(alerts).toEqual([expect.objectContaining({
    key: "paddle-webhook-event:sandbox:evt_queue_retry",
    severity: "critical",
    title: "Paddle webhook 内部处理最终失败",
  })]);
  expect(JSON.stringify(alerts[0]?.detail)).not.toContain("ctm_queue_restart");
}, 15_000);


type PaddleQueueFixtureState = {
  event_id: string;
  state: string;
  attempt_count: number;
  lease_owner?: string;
  fencing_token: number;
};

async function paddleQueueFixtureStates(ids: string[]) {
  const [rows] = await db.query<[PaddleQueueFixtureState[]]>(`
    SELECT event_id, state, attempt_count, lease_owner, fencing_token FROM billing_event_state WHERE event_id INSIDE $ids;
  `, { ids }).collect();
  return Object.fromEntries(rows.map((row) => [row.event_id, row]));
}

async function clearPaddleQueueFixtureEvents(ids: string[]) {
  // 红测试也要清掉本例未终态行，否则共享的隔离库会遮盖下一例的单独结果。
  await db.query(`
    DELETE billing_event_state WHERE event_id INSIDE $ids;
    DELETE billing_event WHERE event_id INSIDE $ids;
  `, { ids }).collect();
}

const expirePaddleQueueFixtureRetry = (eventId: string) =>
  db.query('UPDATE billing_event_state SET next_attempt_at = time::now() - 1ms WHERE event_id = $eventId;', { eventId }).collect();

async function openPaddleQueueFixtureConnection() {
  const conn = new Surreal();
  try {
    await conn.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
      authentication: {
        username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
        password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
      },
      namespace,
      database: "_system",
    });
    return conn;
  } catch (error) {
    await conn.close().catch(() => undefined);
    throw error;
  }
}

function findActivePaddleQueueSeats(items: Awaited<ReturnType<typeof quotaItems>>) {
  return items.filter((item) => item.status === "active").map((item) => item.seat_quantity);
}

localTest("付款队列 lane：首购漏通知兜底拒绝错目标、退款和权限失败，恢复后只开通一次", async () => {
  const key = "queue_first_payment_recovery";
  // The trial supplies its own billing account, separate from other live cases' 24h account limit.
  const target = await checkoutTarget(key, true);
  const token = await checkoutToken(key, liveCheckoutApi);
  const providerId = (prefix: string) => prefix + crypto.randomUUID().replaceAll("-", "").slice(0, 26);
  const environment = "production" as const; // exact live code branch, no actual Paddle calls
  const now = Date.now();
  const paidAt = now - 43 * 3_600_000;
  await db.query("UPDATE ONLY $claim SET issued_at = $issuedAt, expires_at = $expiresAt;", {
    claim: paddleCheckoutClaimId(token),
    issuedAt: new DateTime(iso(paidAt - 60_000)), expiresAt: new DateTime(iso(paidAt + 60_000)),
  }).collect();
  const purchase = liveAnnualPayment(providerId("txn_"), token);
  const payment = { ...purchase, origin: "web", collection_mode: "automatic",
    payments: [{ status: "captured", captured_at: iso(paidAt) }],
    details: { ...purchase.details, adjusted_totals: null },
  };
  const setting = providerId("ntfset_");
  const id = providerId("ntf_");
  const eventId = providerId("evt_");
  const url = "https://recovery-queue.example.test/api/billing/paddle/webhook";
  const entry = { id, notification_setting_id: setting, type: "transaction.completed", origin: "event", status: "failed",
    payload: { event_id: eventId, event_type: "transaction.completed", notification_id: id, occurred_at: iso(paidAt), data: payment } };
  const replayId = providerId("ntf_");
  const replay = { ...entry, id: replayId, origin: "replay", payload: { ...entry.payload, notification_id: replayId } };
  const ledger = async () => {
    const [states, rawIds] = await db.query<[{ event_type: string; attempt_count: number; state: string }[], RecordId[]]>(`
      SELECT event_type, attempt_count, state FROM billing_event_state WHERE event_id = $event AND environment = "production";
      SELECT VALUE id FROM billing_event WHERE event_id = $event;
    `, { event: eventId }).collect();
    return { states, rawCount: rawIds.length };
  };
  const getDb = async () => db;
  const run = (kind: "other-destination" | "adjusted" | "no-permission" | "no-current-permission" | "normal") => {
    const outcome = Promise.withResolvers<OpsAlert>();
    const certain = (alert: OpsAlert) => { outcome.resolve(alert); return Promise.resolve(); };
    const round = startPaddleReconciliationLoop({ environment, apiKey: "fixture-read", webhookSecret: "fixture-webhook",
      recoveryWebhookUrl: url, liveAutoProvision: "on",
    }, {
      getDb, now: () => now,
      fetcher: async (url: URL, init) => {
        expect(url.origin).toBe("https://api.paddle.com");
        expect(init.method).toBe("GET");
        expect(init.redirect).toBe("error");
        const page = (data: unknown[], next?: string) => Response.json({ data, meta: { pagination: { has_more: Boolean(next), next } } });
        if (url.pathname === "/notification-settings") return page([{
          id: setting, type: "url", active: true, traffic_source: "platform",
          destination: kind === "other-destination" ? "https://a-different-site.example.test/api/billing/paddle/webhook"
            : "https://recovery-queue.example.test/api/billing/paddle/webhook",
        }]);
        if (url.pathname === "/notifications") {
          expect(url.searchParams.get("notification_setting_id")).toBe(setting);
          if (kind === "no-permission") return new Response(null, { status: 403 });
          if (url.searchParams.get("filter")) {
            expect(url.searchParams.get("filter")).toBe(purchase.id);
            return page([entry]);
          }
          // Paddle may return the latest replay before its original across separate pages.
          return url.searchParams.has("after") ? page([entry])
            : page([replay], "https://api.paddle.com/notifications?after=" + replayId);
        }
        if (url.pathname === "/transactions/" + purchase.id) {
          expect(kind === "normal" || kind === "adjusted" || kind === "no-current-permission").toBe(true);
          if (kind === "no-current-permission") return new Response(null, { status: 403 });
          return Response.json({ data: { ...payment,
            adjustments: kind === "adjusted" ? [{ action: "refund", status: "approved" }] : [],
          } });
        }
        throw new Error("unexpected fake Paddle GET");
      },
      loadRecorded: (mode, ids, signal) => loadRecordedPaddleEventIds(mode, ids, signal, getDb),
      countStaleEntitlements: async () => 0,
      alert: kind === "other-destination" || kind === "no-current-permission" ? async () => {} : certain,
      failureAlert: certain,
      onMissing: () => {},
    });
    return { round, outcome: outcome.promise };
  };
  expect(await ledger()).toEqual({ states: [], rawCount: 0 });
  for (const [kind, expected] of [
    ["other-destination", "paddle-reconciliation:first-payment-recovery-failed:production"],
    ["adjusted", "paddle-reconciliation:missing-events:production"],
    ["no-permission", "paddle-reconciliation:scan-failed:production"],
    ["no-current-permission", "paddle-reconciliation:first-payment-recovery-failed:production"],
  ] as const) {
    const { round, outcome } = run(kind);
    try {
      const result = await Promise.race([outcome, Bun.sleep(2_500).then(() => ({ key: "no-alert:" + kind }))]);
      expect(result).toMatchObject({ key: expected, severity: "critical" });
      expect(await ledger()).toEqual({ states: [], rawCount: 0 });
    } finally { round?.stop(); }
  }
  const start = performance.now();
  const { round } = run("normal");
  const worker = new PaddleEventWorker({ getDb, processEvent: createPaddleEventProcessor(getDb, { liveAutoProvision: "on",
    alert: async () => {}, alertPendingClaim: async () => {},
  }) });
  try {
    const stopAt = performance.now() + 4_000;
    while (performance.now() < stopAt && (await ledger()).states[0]?.state !== "processed") {
      await worker.runOnce();
      await Bun.sleep(25);
    }
    const elapsed = Math.round(performance.now() - start);
    expect(await ledger()).toEqual({ states: [{ event_type: "transaction.completed", attempt_count: 1, state: "processed" }], rawCount: 1 });
    const itemsAfter = await quotaItems(target.workspace);
    expect(itemsAfter).toHaveLength(2);
    expect(itemsAfter.filter(item => item.status === "ended")).toHaveLength(1);
    expect(itemsAfter.filter(item => item.status === "active")).toMatchObject([{ seat_quantity: 3, revision: 1 }]);
    // A genuinely late webhook arrives after the isolated zero-webhook recovery is verified.
    const signed = createPaddleWebhookRoutes({ environment, secret, persist: createPaddleEventInbox(getDb) });
    expect((await deliver(eventId, entry.type, entry.payload.occurred_at, payment, providerId("ntf_"), signed)).status).toBe(200);
    expect(await worker.runOnce()).toBe("idle");
    expect(await ledger()).toEqual({ states: [{ event_type: "transaction.completed", attempt_count: 1, state: "processed" }], rawCount: 1 });
    expect(await quotaItems(target.workspace)).toEqual(itemsAfter);
    console.info("[paddle-first-payment-no-webhook-tikv-case]", { elapsedMs: elapsed, events: 1, entitlements: 1 });
  } finally { round?.stop(); }
}, 15_000);

localTest("付款队列 lane：较早退避及终败不挡另一订阅的权益投影", async () => {
  const [initial, a1, a2, b1] = ["evt_lane_b_initial", "evt_lane_retry_a1", "evt_lane_retry_a2", "evt_lane_retry_b1"];
  const ids = [initial, a1, a2, b1];
  const target = await claimTarget("queue_lane_billing_b");
  // 两订阅故意同 customer：客户编号不是订阅顺序键。
  const a = { ...hostedData("sub_queue_lane_a", 3), customer_id: target.customerId };
  const b = { ...hostedData("sub_queue_lane_b", 3), customer_id: target.customerId };
  const bUpdate = { ...hostedData(b.id, 4), customer_id: target.customerId };
  const queued = createQueuedPaddleHarness();
  const calls: string[] = [];
  const alerts: OpsAlert[] = [];
  const execute: typeof queued.processEvent = async (...args) => {
    const eventId = args[1].event.event_id;
    calls.push(eventId);
    if (eventId === a1) throw new Error("fixture subscription retry");
    return queued.processEvent(...args);
  };
  const worker = new PaddleEventWorker({
    getDb: async () => db, processEvent: execute, baseRetryMs: 30_000,
    alert: async (alert) => { alerts.push(alert); },
  });
  try {
    expect((await deliver(initial, "subscription.created", hostedAt(60), b)).status).toBe(200);
    expect(await claimPaddlePurchase(db, "sandbox", { ...target, subscriptionId: b.id })).toBe("claimed");
    expect(findActivePaddleQueueSeats(await quotaItems(target.workspace))).toEqual([3]);
    const enqueuedAt = performance.now();
    expect((await Promise.all([
      deliver(a1, "subscription.created", hostedAt(61), a, undefined, queued.app),
      deliver(a2, "subscription.updated", hostedAt(63), a, undefined, queued.app),
      deliver(b1, "subscription.updated", hostedAt(62), bUpdate, undefined, queued.app),
    ])).map((response) => response.status)).toEqual([200, 200, 200]);

    expect(await worker.runOnce()).toBe("retry_scheduled");
    const otherDuringRetry = await worker.runOnce();
    const a2BeforeTerminal = (await paddleQueueFixtureStates(ids))[a2];
    const bDuringRetry = findActivePaddleQueueSeats(await quotaItems(target.workspace));
    const duringRetryMs = performance.now() - enqueuedAt;
    for (let attempt = 2; attempt <= 8; attempt += 1) {
      await expirePaddleQueueFixtureRetry(a1);
      expect(await worker.runOnce()).toBe(attempt === 8 ? "terminal_failed" : "retry_scheduled");
    }
    // 即便旧实现挡住 B，也完整走完终败与读回，验证两阶段的差异再断言。
    await worker.runOnce();
    await worker.runOnce();
    const states = await paddleQueueFixtureStates(ids);
    const bAfterTerminal = findActivePaddleQueueSeats(await quotaItems(target.workspace));
    console.info("[paddle-event-queue-fixture]", {
      phase: "other-subscription-during-retry", processedBeforeTerminal: bDuringRetry[0] === 4,
      firstReadMs: Math.round(duringRetryMs), finalReadMs: Math.round(performance.now() - enqueuedAt),
    });
    expect(states[a1]).toMatchObject({ state: "terminal_failed", attempt_count: 8 });
    expect(states[a2]).toMatchObject({ state: "processed", attempt_count: 1 });
    expect(states[b1]).toMatchObject({ state: "processed", attempt_count: 1 });
    expect(calls.filter((id) => id === b1)).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(a2BeforeTerminal).toMatchObject({ state: "pending", attempt_count: 0 });
    expect(bAfterTerminal).toEqual([4]);
    expect(otherDuringRetry).toBe("processed");
    expect(bDuringRetry).toEqual([4]);
  } finally {
    await clearPaddleQueueFixtureEvents(ids);
  }
}, 20_000);

localTest("付款队列 lane：活租约拦同订阅迟到旧事件，不拦另一订阅，双会话只执行一次", async () => {
  const ids = ["evt_lane_live_a1", "evt_lane_live_a0", "evt_lane_live_b1"];
  const [a1, a0, b1] = ids;
  const a = hostedData("sub_queue_lane_live_a", 4);
  const oldA = hostedData(a.id, 3);
  const b = hostedData("sub_queue_lane_live_b", 3);
  const queued = createQueuedPaddleHarness();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const workers: Surreal[] = [];
  let live: Promise<unknown> | undefined;
  try {
    expect((await deliver(a1, "subscription.updated", hostedAt(71), a, undefined, queued.app)).status).toBe(200);
    const holding = new PaddleEventWorker({
      getDb: async () => db, workerId: "queue-live-owner",
      processEvent: async (...args) => {
        calls.push(args[1].event.event_id);
        entered.resolve();
        await release.promise;
        return queued.processEvent(...args);
      },
    });
    live = holding.runOnce();
    await Promise.race([entered.promise, live.then(() => { throw new Error("fixture live lease did not enter processor"); })]);
    expect((await paddleQueueFixtureStates(ids))[a1]).toMatchObject({ state: "processing", lease_owner: "queue-live-owner" });
    expect((await Promise.all([
      deliver(a0, "subscription.updated", hostedAt(70), oldA, undefined, queued.app),
      deliver(b1, "subscription.created", hostedAt(72), b, undefined, queued.app),
    ])).map((response) => response.status)).toEqual([200, 200]);
    const readers = [];
    for (const id of ["queue-live-reader-1", "queue-live-reader-2"]) {
      const session = await openPaddleQueueFixtureConnection();
      workers.push(session);
      const process = createPaddleEventProcessor(async () => session, {
        alert: async () => {}, alertChargeback: async () => {}, alertAdjustment: async () => {}, alertPendingClaim: async () => {},
      });
      readers.push(new PaddleEventWorker({
        getDb: async () => session, workerId: id,
        processEvent: async (...args) => {
          calls.push(args[1].event.event_id);
          return process(...args);
        },
      }));
    }
    const outcomes = await Promise.all(readers.map((reader) => reader.runOnce()));
    const during = await paddleQueueFixtureStates(ids);
    release.resolve();
    expect(await live).toBe("processed");
    for (let i = 0; i < 2; i += 1) await readers[0]!.runOnce();
    const ended = await paddleQueueFixtureStates(ids);
    expect((await subscriptionSnapshot(a.id))).toMatchObject({ seat_quantity: 4 });
    expect(ended[a0]).toMatchObject({ state: "processed", attempt_count: 1 });
    expect(calls.filter((id) => id === b1)).toHaveLength(1);
    expect(outcomes.sort()).toEqual(["idle", "processed"]);
    expect(during[a0]).toMatchObject({ state: "pending", attempt_count: 0 });
    expect(during[b1]).toMatchObject({ state: "processed", attempt_count: 1 });
  } finally {
    release.resolve();
    await live?.catch(() => undefined);
    await Promise.all(workers.map((session) => session.close()));
    await clearPaddleQueueFixtureEvents(ids);
  }
}, 20_000);

localTest("付款队列 lane：过期租约只接管一次，另一订阅可在接管处理期间取得", async () => {
  const ids = ["evt_lane_expired_a1", "evt_lane_expired_a2", "evt_lane_expired_b1"];
  const [a1, a2, b1] = ids;
  const a = hostedData("sub_queue_lane_expired_a", 3);
  const b = hostedData("sub_queue_lane_expired_b", 3);
  const queued = createQueuedPaddleHarness();
  const firstReplacement = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const opened: Surreal[] = [];
  const running: Promise<unknown>[] = [];
  const calls: string[] = [];
  try {
    expect((await Promise.all([
      deliver(a1, "subscription.created", hostedAt(80), a, undefined, queued.app),
      deliver(a2, "subscription.updated", hostedAt(82), a, undefined, queued.app),
      deliver(b1, "subscription.created", hostedAt(81), b, undefined, queued.app),
    ])).map((response) => response.status)).toEqual([200, 200, 200]);
    await db.query(`
      UPDATE billing_event_state SET state = "processing", lease_owner = "fixture-expired-worker",
        lease_expires_at = time::now() - 1ms, attempt_count = 1, fencing_token = 7 WHERE event_id = $eventId;
    `, { eventId: a1 }).collect();
    for (const id of ["queue-replacement-1", "queue-replacement-2"]) {
      const session = await openPaddleQueueFixtureConnection();
      opened.push(session);
      const process = createPaddleEventProcessor(async () => session, {
        alert: async () => {}, alertChargeback: async () => {}, alertAdjustment: async () => {}, alertPendingClaim: async () => {},
      });
      const worker = new PaddleEventWorker({
        getDb: async () => session, workerId: id,
        processEvent: async (...args) => {
          const eventId = args[1].event.event_id;
          calls.push(eventId);
          if (eventId === a1) {
            firstReplacement.resolve();
            await release.promise;
          }
          return process(...args);
        },
      });
      const promise = worker.runOnce();
      void promise.catch(() => undefined);
      running.push(promise);
    }
    await Promise.race([firstReplacement.promise, Promise.all(running).then(() => {
      throw new Error("fixture expired lease was not taken over");
    })]);
    const otherOutcome = await Promise.race(running);
    const during = await paddleQueueFixtureStates(ids);
    release.resolve();
    await Promise.all(running);
    const drain = new PaddleEventWorker({ getDb: async () => db, processEvent: queued.processEvent });
    for (let i = 0; i < 2; i += 1) await drain.runOnce();

    expect(calls.filter((id) => id === a1)).toHaveLength(1);
    expect(during[a1]).toMatchObject({ state: "processing", attempt_count: 2, fencing_token: 8 });
    expect(during[a1]?.lease_owner).not.toBe("fixture-expired-worker");
    expect(during[a2]).toMatchObject({ state: "pending", attempt_count: 0 });
    expect(during[b1]).toMatchObject({ state: "processed", attempt_count: 1 });
    expect(otherOutcome).toBe("processed");
  } finally {
    release.resolve();
    await Promise.allSettled(running);
    await Promise.all(opened.map((session) => session.close()));
    await clearPaddleQueueFixtureEvents(ids);
  }
}, 20_000);

localTest("付款队列 lane：首购较早交易按同一 transaction_id 挡住关联订阅而不挡旁路", async () => {
  const ids = ["evt_lane_alias_tx", "evt_lane_alias_sub", "evt_lane_alias_other",
    "evt_lane_alias_later_tx", "evt_lane_alias_later_sub", "evt_lane_alias_later_other"];
  const [txEvent, subEvent, otherEvent, laterTx, laterSub, laterOther] = ids;
  const sub = hostedData("sub_queue_lane_alias", 3);
  const other = hostedData("sub_queue_lane_alias_other", 3);
  const txn = {
    id: "txn_queue_lane_alias", status: "paid", subscription_id: null, customer_id: sub.customer_id, currency_code: "USD",
  };
  const queued = createQueuedPaddleHarness();
  let retryId: string | undefined = txEvent;
  const worker = new PaddleEventWorker({
    getDb: async () => db, baseRetryMs: 30_000,
    processEvent: async (...args) => {
      if (args[1].event.event_id === retryId) throw new Error("fixture paid transaction retry");
      return queued.processEvent(...args);
    },
  });
  try {
    // 先接到订阅通知，再接到实际更早且当时还没有订阅编号的付款通知。
    expect((await deliver(subEvent, "subscription.created", hostedAt(91), {
      ...sub, transaction_id: txn.id,
    }, undefined, queued.app)).status).toBe(200);
    expect((await deliver(txEvent, "transaction.paid", hostedAt(90), txn, undefined, queued.app)).status).toBe(200);
    expect((await deliver(otherEvent, "subscription.created", hostedAt(92), other, undefined, queued.app)).status).toBe(200);
    expect(await worker.runOnce()).toBe("retry_scheduled");
    const sideOutcome = await worker.runOnce();
    const before = await paddleQueueFixtureStates(ids);
    retryId = undefined;
    await expirePaddleQueueFixtureRetry(txEvent);
    for (let i = 0; i < 3; i += 1) await worker.runOnce();
    const after = await paddleQueueFixtureStates(ids);
    expect(before[subEvent]).toMatchObject({ state: "pending", attempt_count: 0 });
    expect(before[otherEvent]).toMatchObject({ state: "processed", attempt_count: 1 });
    expect(after[txEvent]).toMatchObject({ state: "processed", attempt_count: 2 });
    expect(after[subEvent]).toMatchObject({ state: "processed", attempt_count: 1 });
    expect(sideOutcome).toBe("processed");

    expect((await Promise.all([
      deliver(laterTx, "transaction.updated", hostedAt(96), txn, undefined, queued.app),
      deliver(laterSub, "subscription.activated", hostedAt(97), sub, undefined, queued.app),
      deliver(laterOther, "subscription.updated", hostedAt(98), other, undefined, queued.app),
    ])).map((response) => response.status)).toEqual([200, 200, 200]);
    retryId = laterTx;
    expect(await worker.runOnce()).toBe("retry_scheduled");
    expect(await worker.runOnce()).toBe("processed");
    const linked = await paddleQueueFixtureStates(ids);
    expect(linked[laterSub]).toMatchObject({ state: "pending", attempt_count: 0 });
    expect(linked[laterOther]).toMatchObject({ state: "processed", attempt_count: 1 });
    retryId = undefined;
    await expirePaddleQueueFixtureRetry(laterTx);
    expect(await worker.runOnce()).toBe("processed");
    expect(await worker.runOnce()).toBe("processed");
  } finally {
    await clearPaddleQueueFixtureEvents(ids);
  }
}, 20_000);


type PaddleQueueExplain = {
  operator: string;
  attributes?: { index?: string };
  metrics?: { output_rows?: number; records_fetched?: number };
  children?: PaddleQueueExplain[];
  total_rows?: number;
};

function summarizePaddleQueuePlan(plan: PaddleQueueExplain) {
  const scans: { operator: string; index?: string; rows?: number; fetched?: number }[] = [];
  function visit(node: PaddleQueueExplain) {
    if (node.attributes?.index || /TableScan/.test(node.operator)) {
      scans.push({ operator: node.operator, index: node.attributes?.index, rows: node.metrics?.output_rows,
        fetched: node.metrics?.records_fetched });
    }
    for (const child of node.children ?? []) visit(child);
  }
  visit(plan);
  return { resultRows: plan.total_rows, scans };
}

localTest("付款队列 lane：空轮和不可领取轮均只发一次查询，领取不增加读回次数", async () => {
  const [oldest, later, other] = ["evt_lane_plan_oldest", "evt_lane_plan_later", "evt_lane_plan_other"];
  const historyIds = Array.from({ length: 96 }, (_, i) => `evt_lane_plan_history_${i}`);
  const ids = [oldest, later, other, ...historyIds];
  const a = hostedData("sub_queue_lane_plan_a", 3);
  const b = hostedData("sub_queue_lane_plan_b", 3);
  const queued = createQueuedPaddleHarness();
  let queries = 0;
  const measured = {
    query: ((...args: Parameters<Surreal["query"]>) => {
      queries += 1;
      return db.query(...args);
    }) as Surreal["query"],
    beginTransaction: db.beginTransaction.bind(db),
  };
  const worker = new PaddleEventWorker({ getDb: async () => measured, processEvent: queued.processEvent });
  const claimAt = DateTime.now();
  try {
    const terminal = historyIds.map((id) => ({
      id: new RecordId("billing_event", id), event_id: id, event_type: "subscription.updated",
      environment: "sandbox", occurred_at: claimAt, notification_id: `ntf_${id}`, data: a,
    }));
    await db.query(`
      INSERT INTO billing_event $terminal RETURN NONE;
      INSERT INTO billing_event_state $stateRows RETURN NONE;
    `, {
      terminal,
      stateRows: terminal.map((event) => ({
        id: new RecordId("billing_event_state", ["sandbox", event.event_id]),
        billing_event: event.id, event_id: event.event_id, event_type: event.event_type,
        environment: event.environment, occurred_at: event.occurred_at, state: "processed",
        attempt_count: 1, fencing_token: 1,
      })),
    }).collect();
    expect(await worker.runOnce()).toBe("idle");
    expect(queries).toBe(1);
    const [legacyPlan, emptyPlan] = await db.query<[PaddleQueueExplain, PaddleQueueExplain]>(`
      SELECT * FROM billing_event_state WHERE state INSIDE ["pending", "processing", "failed"]
        ORDER BY occurred_at ASC, event_id ASC LIMIT 1 EXPLAIN FULL;
      ${SELECT_PADDLE_EVENT_CANDIDATE} EXPLAIN FULL;
    `, { claimAt }).collect();

    expect((await Promise.all([
      deliver(oldest, "subscription.created", hostedAt(93), a, undefined, queued.app),
      deliver(later, "subscription.updated", hostedAt(94), a, undefined, queued.app),
    ])).map((response) => response.status)).toEqual([200, 200]);
    await db.query(`
      UPDATE billing_event_state SET state = "failed", next_attempt_at = time::now() + 1m
        WHERE event_id = $oldest;
    `, { oldest }).collect();
    expect(await worker.runOnce()).toBe("idle");
    expect(queries).toBe(2);
    expect((await deliver(other, "subscription.created", hostedAt(95), b, undefined, queued.app)).status).toBe(200);
    const [workPlan, lanePlan] = await db.query<[PaddleQueueExplain, PaddleQueueExplain]>(`
      ${SELECT_PADDLE_EVENT_CANDIDATE} EXPLAIN FULL;
      SELECT VALUE id FROM billing_event_state WITH INDEX billing_event_state_order_subscription
        WHERE order_subscription = $lane
          AND state INSIDE ["pending", "processing", "failed"] AND occurred_at < $before
        LIMIT 1 EXPLAIN FULL;
    `, {
      claimAt,
      lane: new RecordId("paddle_event_lane", ["sandbox", "subscription", a.id]),
      before: new DateTime(hostedAt(94)),
    }).collect();
    const legacyIdle = summarizePaddleQueuePlan(legacyPlan);
    const fixedIdle = summarizePaddleQueuePlan(emptyPlan);
    const mixed = summarizePaddleQueuePlan(workPlan);
    const laneOrdered = summarizePaddleQueuePlan(lanePlan);
    console.info("[paddle-event-queue-plan]", { legacyIdle, fixedIdle, mixed, laneOrdered });
    expect(legacyIdle.scans.map((scan) => scan.index)).toEqual(Array(3).fill("billing_event_state_ready"));
    expect(fixedIdle.scans.map((scan) => scan.index)).toEqual(legacyIdle.scans.map((scan) => scan.index));
    expect(fixedIdle.scans.map((scan) => scan.rows)).toEqual([0, 0, 0]);
    expect(mixed.resultRows).toBe(1);
    expect(laneOrdered.scans.map((scan) => scan.index)).toEqual(["billing_event_state_order_subscription"]);
    expect(await worker.runOnce()).toBe("processed");
    // 一次领取、一次读取载荷、一次结算；投影自身的业务查询不计入领取。
    expect(queries).toBe(5);
    expect((await paddleQueueFixtureStates([oldest, later, other]))[other]).toMatchObject({ state: "processed", attempt_count: 1 });
  } finally {
    await clearPaddleQueueFixtureEvents(ids);
  }
}, 20_000);

localTest("付款队列 lane：升级保留旧接收和活租约，重新执行迁移也不丢工作", async () => {
  const database = "paddle_queue_order_upgrade_fixture";
  const session = await db.forkSession();
  let phase = "define legacy database";
  let testFailure: { error: unknown } | undefined;
  const applyFixtureMigration = async (name: string, statement: string, version: number) => {
    phase = name;
    // 与正式系统迁移同一条执行路径：按语句／事务单位对可重试冲突做有限退避。
    await runMigrationSqlWithConflictRetry(
      { query: (sql, params) => session.query(sql, params).collect() },
      statement,
      version,
    );
  };
  try {
    await db.query("DEFINE DATABASE paddle_queue_order_upgrade_fixture;").collect();
    phase = "scope legacy database";
    await session.use({ namespace, database });
    const sql = (name: string) => readFile(new URL(`../../../shared/sql/system/${name}`, import.meta.url), "utf8");
    for (const name of ["053-paddle-billing-webhook.surql", "089-paddle-event-processing.surql"]) {
      await applyFixtureMigration(name, await sql(name), Number(name.slice(0, 3)));
    }
    const queued = createPaddleWebhookRoutes({
      environment: "sandbox", secret, persist: createPaddleEventInbox(async () => session),
    });
    const a = "evt_lane_upgrade_old_active";
    const b = "evt_lane_upgrade_other";
    phase = "seed legacy inbox";
    expect((await deliver(a, "subscription.created", hostedAt(101), hostedData("sub_queue_upgrade_a", 3), undefined, queued)).status).toBe(200);
    expect((await deliver(b, "subscription.created", hostedAt(102), hostedData("sub_queue_upgrade_b", 3), undefined, queued)).status).toBe(200);
    phase = "seed legacy lease";
    await session.query(`
      UPDATE billing_event_state SET state = "processing", lease_owner = "fixture-old-origin",
        lease_expires_at = time::now() + 1m, attempt_count = 3, fencing_token = 9 WHERE event_id = $a;
    `, { a }).collect();
    // 旧库可能保有指向不存在收件的占位状态。升级不能因该行停止，也不能改它的租约/重试。
    phase = "seed orphan legacy receipt";
    const missing = "evt_lane_upgrade_missing_receipt";
    await session.query(`
      CREATE billing_event_state:fixture_missing_receipt SET billing_event = billing_event:fixture_missing_receipt,
        event_id = $missing, event_type = "transaction.completed", environment = "sandbox", occurred_at = time::now(),
        state = "failed", next_attempt_at = time::now() + 1m, attempt_count = 2, fencing_token = 5;
    `, { missing }).collect();
    const migration = await sql("101-paddle-event-queue-lanes.surql");
    await applyFixtureMigration("apply 101", migration, 101);
    await applyFixtureMigration("replay 101", migration, 101);

    phase = "claim and verify upgraded rows";
    const calls: string[] = [];
    const worker = new PaddleEventWorker({
      getDb: async () => session,
      processEvent: async (_environment, event) => {
        calls.push(event.event.event_id);
        return { billingCountryQueued: false };
      },
    });
    expect(await worker.runOnce()).toBe("processed");
    expect(calls).toEqual([b]);
    const [rows] = await session.query<[(PaddleQueueFixtureState & { order_subscription?: RecordId })[]]>(`
      SELECT event_id, state, attempt_count, lease_owner, fencing_token, order_subscription
        FROM billing_event_state WHERE event_id INSIDE [$a,$b,$missing] ORDER BY event_id;
    `, { a, b, missing }).collect();
    expect(rows.find((row) => row.event_id === a)).toMatchObject({
      state: "processing", lease_owner: "fixture-old-origin", attempt_count: 3, fencing_token: 9,
      order_subscription: expect.any(RecordId),
    });
    const settled = rows.find((row) => row.event_id === b);
    expect(settled).toMatchObject({ state: "processed", attempt_count: 1 });
    expect(settled?.order_subscription).toBeUndefined();
    const preserved = rows.find((row) => row.event_id === missing);
    expect(preserved).toMatchObject({ state: "failed", attempt_count: 2, fencing_token: 5 });
    expect(preserved?.order_subscription).toBeUndefined();
  } catch (error) {
    testFailure = { error };
    console.error("[paddle-event-queue-upgrade-fixture]", { phase });
  }
  try {
    await session.closeSession();
    await db.query("REMOVE DATABASE IF EXISTS paddle_queue_order_upgrade_fixture;").collect();
  } catch (error) {
    console.error("[paddle-event-queue-upgrade-fixture]", {
      phase: "cleanup", errorType: error instanceof Error ? error.name : "unknown",
    });
    testFailure ??= { error };
  }
  if (testFailure) throw testFailure.error;
}, 20_000);
