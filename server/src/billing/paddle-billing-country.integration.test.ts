import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { DateTime, RecordId, Surreal } from "surrealdb";
import { ensureSystemSchema } from "../db/system-schema";
import { backfillPaddleBillingCountries } from "./paddle-billing-country";
import { createPaddleEventStore, parsePaddleEvent } from "./paddle-store";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const localTest = test.skipIf(!enabled);
const namespace = `paddle_country_${crypto.randomUUID().replaceAll("-", "")}`;
const db = new Surreal();
const getDb = async () => db;
const store = createPaddleEventStore(getDb);
const sandbox = { environment: "sandbox", apiKey: "fixture" } as const;
const paidAt = "2026-12-04T10:00:00.000001Z";
const signal = () => AbortSignal.timeout(5_000);
const log = () => {};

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

async function deliver(eventId: string, eventType: string, occurredAt: string, data: Record<string, unknown>) {
  const parsed = parsePaddleEvent({
    event_id: eventId, event_type: eventType, occurred_at: occurredAt, notification_id: `ntf_${eventId}`, data,
  });
  if (!parsed) throw new Error("fixture event invalid");
  return await store("sandbox", parsed, signal());
}

function addressResponse(customerId: string, addressId: string, country: string, updatedAt = "2026-12-04T09:59:00Z") {
  return Response.json({
    data: {
      id: addressId, customer_id: customerId, country_code: country, status: "active",
      created_at: "2026-12-04T09:58:00Z", updated_at: updatedAt,
    },
    meta: { request_id: "fixture" },
  });
}

async function countries(transactionId: string, subscriptionId?: string) {
  const [transaction, subscription] = await db.query<[string | undefined, string | undefined]>(`
    RETURN $transaction.billing_country;
    RETURN $subscription.billing_country;
  `, {
    transaction: new RecordId("billing_transaction", ["sandbox", transactionId]),
    subscription: subscriptionId ? new RecordId("billing_subscription", ["sandbox", subscriptionId]) : undefined,
  }).collect();
  return { transaction, subscription };
}

async function task(eventId: string) {
  const [rows] = await db.query<[{ at?: DateTime; attempts?: number }[]]>(
    "SELECT billing_country_lookup_at AS at, billing_country_lookup_attempts AS attempts FROM billing_event WHERE event_id = $eventId;",
    { eventId },
  ).collect();
  return rows[0];
}

localTest("付款通知入库后排队，后台按 address_id 回填交易与关联订阅，重复执行幂等", async () => {
  const subscription = { id: "sub_country", status: "active", customer_id: "ctm_country", address_id: "add_country" };
  expect(await deliver("evt_country_sub", "subscription.created", "2026-12-04T09:59:30Z", subscription))
    .toEqual({ billingCountryQueued: false });
  const transaction = {
    id: "txn_country", status: "completed", customer_id: "ctm_country", address_id: "add_country",
    subscription_id: "sub_country",
  };
  expect(await deliver("evt_country_paid", "transaction.completed", paidAt, transaction))
    .toEqual({ billingCountryQueued: true });
  expect(await countries("txn_country", "sub_country")).toEqual({ transaction: undefined, subscription: undefined });

  const fetcher = mock(async (url: URL, init: RequestInit) => {
    expect(url.href).toBe("https://sandbox-api.paddle.com/customers/ctm_country/addresses/add_country");
    expect(init.method).toBe("GET");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fixture");
    return addressResponse("ctm_country", "add_country", "DE");
  });
  expect(await backfillPaddleBillingCountries(sandbox, signal(), { fetcher, getDb, log })).toBeGreaterThan(0);
  expect(await countries("txn_country", "sub_country")).toEqual({ transaction: "DE", subscription: "DE" });
  expect(await task("evt_country_paid")).toEqual({});

  await backfillPaddleBillingCountries(sandbox, signal(), { fetcher, getDb, log });
  expect(fetcher).toHaveBeenCalledTimes(1);
  // 重复投递不再排队，后续通知不清空已回填的国家。
  expect(await deliver("evt_country_paid", "transaction.completed", paidAt, transaction))
    .toEqual({ billingCountryQueued: true });
  await deliver("evt_country_sub_updated", "subscription.updated", "2026-12-04T11:00:00Z", subscription);
  expect(await task("evt_country_paid")).toEqual({});
  expect(await countries("txn_country", "sub_country")).toEqual({ transaction: "DE", subscription: "DE" });
});

localTest("Paddle 暂时失败时退避重试，到期后成功回填；晚到的订阅继承交易国家", async () => {
  const transaction = {
    id: "txn_retry_country", status: "paid", customer_id: "ctm_retry", address_id: "add_retry",
    subscription_id: "sub_late",
  };
  await deliver("evt_retry_paid", "transaction.paid", paidAt, transaction);
  const now = Date.parse("2026-12-04T10:01:00Z");
  await db.query(
    'UPDATE billing_event SET billing_country_lookup_at = $at WHERE event_id = "evt_retry_paid" RETURN NONE;',
    { at: new DateTime(new Date(now - 1_000)) },
  ).collect();
  let status = 503;
  const fetcher = mock(async () => status === 200
    ? addressResponse("ctm_retry", "add_retry", "US")
    : new Response(null, { status }));
  await backfillPaddleBillingCountries(sandbox, signal(), { fetcher, getDb, log, now: () => now });
  const pending = await task("evt_retry_paid");
  expect(pending?.attempts).toBe(1);
  expect(pending?.at?.toDate().getTime()).toBe(now + 60_000);
  expect(await countries("txn_retry_country")).toEqual({ transaction: undefined, subscription: undefined });

  await backfillPaddleBillingCountries(sandbox, signal(), { fetcher, getDb, log, now: () => now + 30_000 });
  expect(fetcher).toHaveBeenCalledTimes(1);

  status = 200;
  await backfillPaddleBillingCountries(sandbox, signal(), { fetcher, getDb, log, now: () => now + 60_000 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(await task("evt_retry_paid")).toEqual({});

  await deliver("evt_late_sub", "subscription.activated", "2026-12-04T10:02:00Z", {
    id: "sub_late", status: "active", customer_id: "ctm_retry", address_id: "add_retry",
  });
  expect(await countries("txn_retry_country", "sub_late")).toEqual({ transaction: "US", subscription: "US" });
});

localTest("通知自带国家时不调用 API；地址付款后被修改或不存在时放弃并保留空值", async () => {
  await deliver("evt_embedded_sub", "subscription.created", "2026-12-04T09:59:00Z", { id: "sub_embedded", status: "active" });
  await deliver("evt_embedded_paid", "transaction.completed", paidAt, {
    id: "txn_embedded", status: "completed", subscription_id: "sub_embedded", address: { country_code: "FR" },
  });
  await deliver("evt_moved_paid", "transaction.completed", paidAt, {
    id: "txn_moved", status: "completed", customer_id: "ctm_moved", address_id: "add_moved",
  });
  await deliver("evt_missing_paid", "transaction.completed", paidAt, {
    id: "txn_missing", status: "completed", customer_id: "ctm_missing", address_id: "add_missing",
  });
  const logged = mock(() => {});
  const fetcher = mock(async (url: URL) => url.pathname.includes("ctm_moved")
    ? addressResponse("ctm_moved", "add_moved", "GB", "2026-12-04T10:30:00Z")
    : new Response(null, { status: 404 }));
  await backfillPaddleBillingCountries(sandbox, signal(), { fetcher, getDb, log: logged });

  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(logged).toHaveBeenCalledTimes(2);
  expect(await countries("txn_embedded", "sub_embedded")).toEqual({ transaction: "FR", subscription: "FR" });
  expect(await countries("txn_moved")).toEqual({ transaction: undefined, subscription: undefined });
  expect(await countries("txn_missing")).toEqual({ transaction: undefined, subscription: undefined });
  for (const eventId of ["evt_embedded_paid", "evt_moved_paid", "evt_missing_paid"]) {
    expect(await task(eventId)).toEqual({});
  }
});

localTest("迁移把已入库、缺国家的付款通知排入回填队列", async () => {
  await db.query(`
    CREATE billing_event CONTENT {
      event_id: "evt_legacy_paid", event_type: "transaction.completed", occurred_at: d"2026-12-04T08:00:00Z",
      notification_id: "ntf_legacy", environment: "sandbox",
      data: { id: "txn_legacy", status: "completed", customer_id: "ctm_legacy", address_id: "add_legacy" },
    } RETURN NONE;
    UPSERT billing_transaction:["sandbox", "txn_legacy"] CONTENT {
      transaction_id: "txn_legacy", environment: "sandbox", status: "completed", occurred_at: d"2026-12-04T08:00:00Z",
    } RETURN NONE;
  `).collect();
  const migration = await Bun.file(new URL("../../../shared/sql/system/057-paddle-billing-country.surql", import.meta.url)).text();
  await db.query(migration).collect();
  expect((await task("evt_legacy_paid"))?.at).toBeInstanceOf(DateTime);
  const fetcher = mock(async () => addressResponse("ctm_legacy", "add_legacy", "CN", "2026-12-04T07:00:00Z"));
  await backfillPaddleBillingCountries(sandbox, signal(), { fetcher, getDb, log });
  expect(await countries("txn_legacy")).toEqual({ transaction: "CN", subscription: undefined });
});
