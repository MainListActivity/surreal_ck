import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { DateTime, Surreal } from "surrealdb";
import { ensureSystemSchema } from "../db/system-schema";
import { createPaddleWebhookRoutes } from "../routes/paddle-webhook";
import { createPaddleEventStore } from "./paddle-store";
import { loadRecordedPaddleEventIds } from "./paddle-reconciliation";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const localTest = test.skipIf(!enabled);
const namespace = `paddle_billing_${crypto.randomUUID().replaceAll("-", "")}`;
const db = new Surreal();
const secret = "fixture-paddle-webhook";
const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist: createPaddleEventStore(async () => db) });

beforeAll(async () => {
  if (!enabled) return;
  await db.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
    authentication: {
      username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
      password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
    },
  });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect();
  await db.use({ namespace });
  await ensureSystemSchema(db, { namespace });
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

function deliver(eventId: string, type: string, occurred: string, data: Record<string, unknown>, notificationId = `ntf_${eventId}`) {
  const body = JSON.stringify({
    event_id: eventId, event_type: type, occurred_at: occurred, notification_id: notificationId, data,
  });
  const ts = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
  return app.request("/api/billing/paddle/webhook", {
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
