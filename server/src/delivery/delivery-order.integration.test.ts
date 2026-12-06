import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { submitCredential } from "@surreal-ck/shared/delivery-credential-upload";
import { DeliveryCredentialVault } from "@surreal-ck/shared/delivery-credential-vault";
import { deliveryControlPaths, type DeliveryOrderView, type DeliveryUploadTicket } from "@surreal-ck/shared/delivery-order";
import { upgradeReport } from "@surreal-ck/shared/delivery-upgrade";
import { createDeliveryControlClient, createDeliveryUploadHandler } from "@surreal-ck/shared/delivery-upload-service";
import { Hono, type MiddlewareHandler } from "hono";
import { DateTime, RecordId, Surreal } from "surrealdb";
import type { PaddleFetcher } from "../billing/paddle-api";
import { createPaddleEventStore } from "../billing/paddle-store";
import { ensureSystemSchema } from "../db/system-schema";
import type { AppBindings } from "../hono-types";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { createDeliveryOrderRoutes } from "../routes/delivery-orders";
import { createPaddleWebhookRoutes } from "../routes/paddle-webhook";
import { sendDueLicenseReminders } from "./license-reminders";
import { DeliveryOrderStore } from "./order-store";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const localTest = test.skipIf(!enabled);
const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const username = process.env.LOCAL_SURREAL_ROOT_USER ?? "root";
const password = process.env.LOCAL_SURREAL_ROOT_PASS ?? "root";
const namespace = `delivery_${crypto.randomUUID().replaceAll("-", "")}`;
const db = new Surreal();
const secret = "fixture-paddle-webhook";
const controlToken = randomBytes(32).toString("hex");
const LEASE_MS = 600;
const SENTINEL = `sentinel-secret-${randomBytes(12).toString("hex")}`;
const logs: string[] = [];
let vaultRoot = "";
let vault: DeliveryCredentialVault;

const store = new DeliveryOrderStore("sandbox", async () => db, LEASE_MS);
const webhook = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist: createPaddleEventStore(async () => db) });
const asUser: () => MiddlewareHandler<AppBindings> = () => async (c, next) => {
  const subject = c.req.header("X-Test-User");
  if (!subject) return c.json({ error: { code: "unauthorized" } }, 401);
  c.set("user", { subject, rawToken: "fixture", raw: { sub: subject } });
  await next();
};
const app = new Hono<AppBindings>().route("/", createDeliveryOrderRoutes({
  store, uploadUrl: "https://deliver.test", requireUser: asUser,
  controlTokenSha256: createHash("sha256").update(controlToken).digest("hex"),
}));
app.onError((error, c) => {
  const status = (error as { status?: number }).status ?? 500;
  return c.json({ error: { code: (error as { code?: string }).code ?? "error", message: error.message } }, status as 400);
});
const control = createDeliveryControlClient({
  baseUrl: "http://app.test", token: controlToken,
  fetch: ((input: RequestInfo | URL, init?: RequestInit) => app.request(input instanceof Request ? input : String(input), init)) as typeof fetch,
});
let upload: (request: Request) => Promise<Response>;
const originalConsole = { ...console };

beforeAll(async () => {
  if (!enabled) return;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    console[level] = (...args: unknown[]) => {
      logs.push(args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
      originalConsole[level](...args);
    };
  }
  vaultRoot = await mkdtemp(join(tmpdir(), "delivery-vault-"));
  vault = new DeliveryCredentialVault(vaultRoot);
  upload = createDeliveryUploadHandler({ vault, control, allowedOrigin: "https://app.test" });
  await db.connect(url, { authentication: { username, password } });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect();
  await db.use({ namespace });
  await ensureSystemSchema(db, { namespace });
}, 30_000);

afterAll(async () => {
  if (!enabled) return;
  Object.assign(console, originalConsole);
  await rm(vaultRoot, { recursive: true, force: true });
  try {
    if (db.isConnected) await db.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`).collect();
  } finally {
    await db.close();
  }
});

const txnId = () => `txn_${randomBytes(13).toString("hex")}`;
const paddleCustomer = `ctm_${"a".repeat(26)}`;

function deliver(eventId: string, transactionId: string, occurredAt = "2026-12-03T00:00:00Z", currency = "USD") {
  const plan = `pc_license_${currency.toLowerCase()}`;
  return deliverEvent(eventId, "transaction.completed", occurredAt, {
    id: transactionId, status: "completed", customer_id: paddleCustomer, currency_code: currency,
    items: [{ quantity: 1, price: { billing_cycle: null, custom_data: { plan_code: plan } } }],
    custom_data: { plan_code: plan, terms_version: "2026-12-01" },
    details: { totals: { total: "990000", tax: "0", fee: null } },
    address: { country_code: "US" },
  });
}

function renewal(transactionId: string, eventId: string, {
  customData, paidAt, occurredAt = paidAt, currency = "USD", customerId = paddleCustomer,
}: { customData: Record<string, unknown> | null; paidAt: string; occurredAt?: string; currency?: "USD" | "CNY"; customerId?: string }) {
  const cny = currency === "CNY";
  return deliverEvent(eventId, "transaction.completed", occurredAt, {
    id: transactionId, status: "completed", customer_id: customerId, currency_code: currency,
    origin: cny ? "api" : "subscription_recurring", subscription_id: cny ? null : `sub_${"b".repeat(26)}`,
    items: [{ quantity: 1, price: {
      type: "standard", unit_price: { currency_code: currency },
      billing_cycle: cny ? null : { interval: "year", frequency: 1 },
      custom_data: { plan_code: cny ? "pc_support_cny_once" : "pc_support_usd_annual" },
    } }],
    custom_data: customData,
    payments: [{ status: "error", captured_at: null }, { status: "captured", captured_at: paidAt }],
  });
}

function deliverEvent(eventId: string, eventType: string, occurredAt: string, data: Record<string, unknown>) {
  const body = JSON.stringify({
    event_id: eventId, event_type: eventType, occurred_at: occurredAt, notification_id: `ntf_${eventId}`, data,
  });
  const ts = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
  return webhook.request("/api/billing/paddle/webhook", {
    method: "POST", headers: { "Paddle-Signature": `ts=${ts};h1=${digest}`, "Content-Type": "application/json" }, body,
  });
}

async function customer<T>(path: string, method = "GET", body?: unknown, user = "user-a"): Promise<T> {
  const response = await app.request(`/api/delivery/orders/${path}`, {
    method, headers: { "X-Test-User": user, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  expect(text).not.toContain(SENTINEL);
  if (!response.ok) throw new Error(`${response.status} ${text}`);
  return JSON.parse(text) as T;
}

const browserFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  upload(new Request(input instanceof Request ? input : String(input), init))) as typeof fetch;

/** 付款 → 认领 → 选云 → 浏览器加密上传凭证，返回凭证编号。 */
async function paidWithCredentials(id: string): Promise<string> {
  expect((await deliver(`evt_${id}`, id)).status).toBe(200);
  await customer<DeliveryOrderView>(`${id}/claim`, "POST", {});
  await customer<DeliveryOrderView>(`${id}/cloud`, "PUT", { cloud: { provider: "aws", region: "us-east-1", size: "S" } });
  const ticket = await customer<DeliveryUploadTicket>(`${id}/upload`, "POST");
  await submitCredential(ticket, { access_key_id: "AKIAFIXTURE", secret_access_key: SENTINEL }, browserFetch);
  expect(await control.authorizeUpload(id, ticket.credentialId, ticket.token)).toBeNull();
  expect(await control.acceptUpload(id, ticket.credentialId, ticket.token)).toBe(false);
  expect((await customer<DeliveryOrderView>(id)).preflightPending).toBe(true);
  return ticket.credentialId;
}

async function consented(id: string): Promise<string> {
  const credentialId = await paidWithCredentials(id);
  const preflight = await control.claim({ preflightOnly: true, orderId: id });
  expect(preflight?.stage).toBe("preflight");
  expect(new TextDecoder().decode(await vault.decrypt(credentialId))).toContain(SENTINEL);
  expect(await control.checkpoint(id, preflight!.leaseId, {
    kind: "plan", plan: {
      resources: [{ kind: "server", quantity: 1 }, { kind: "disk", quantity: 1 }],
      inbound: [{ protocol: "tcp", from: 443, to: 443, source: "0.0.0.0/0" }],
      monthlyCost: { currency: "USD", minorUnits: 12_000 },
    },
  })).toBe("plan_ready");
  const view = await customer<DeliveryOrderView>(id);
  const confirmed = await customer<DeliveryOrderView>(`${id}/consent`, "POST", {
    planHash: view.planHash, termsVersion: view.terms.version, termsHash: view.terms.hash,
  });
  expect(confirmed.state).toBe("consent_given");
  return credentialId;
}

async function dumpSystemDatabase(): Promise<string> {
  const [info] = await db.query<[{ tables: Record<string, string> }]>("INFO FOR DB;").collect();
  const rows: unknown[] = [];
  for (const table of Object.keys(info.tables)) {
    const [records] = await db.query<[unknown[]]>(`SELECT * FROM type::table($table);`, { table }).collect();
    rows.push(records);
  }
  return JSON.stringify({ info, rows });
}

localTest("交付向导与 worker 通过 #453 假主机完成重新授权、维护窗口升级和验收收尾", async () => {
  const id = txnId();
  await consented(id);
  for (const [stage, state] of [["provisioning", "deploying"], ["deploying", "handover"], ["handover", "completed"]] as const) {
    const lease = await control.claim({ orderId: id });
    expect(lease?.stage).toBe(stage);
    expect(await control.checkpoint(id, lease!.leaseId, { kind: "advance" })).toBe(state);
  }
  const http = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: createDeliveryOrderRoutes({
      store: new DeliveryOrderStore("sandbox", async () => db),
      uploadUrl: "https://deliver.test", requireUser: asUser,
      controlTokenSha256: createHash("sha256").update(controlToken).digest("hex"),
    }).fetch,
  });
  try {
    const fixture = fileURLToPath(new URL("../../../deployer/acceptance/delivery-upgrade-fixture.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, "--no-env-file", "run", fixture, http.url.origin, id], {
      env: { PATH: process.env.PATH, DELIVERY_FIXTURE_TOKEN: controlToken }, stdout: "pipe", stderr: "pipe",
    });
    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`升级干跑失败（${code}）\n${errors}`);
    const { report, events } = JSON.parse(output) as { report: unknown; events: string[] };
    expect(upgradeReport.parse(report)).toMatchObject({
      status: "upgraded", cleanup: { publicKeyRemoved: true, port22Closed: true, localKeyErased: true },
    });
    expect(events).toEqual(["artifact", "verified-backup", "switch-images", "health", "administrator", "revoke-key", "close-22"]);
    await expect(customer(`${id}/upgrade/book`, "POST", {}, "user-b")).rejects.toThrow("404");
    expect((await customer<DeliveryOrderView>(id)).upgrade?.state).toBe("upgraded");
  } finally {
    await http.stop(true);
  }
}, 30_000);

localTest("重放同一 webhook 与同一交易的后续通知都只产生一张交付订单", async () => {
  const id = txnId();
  expect((await deliver("evt_replay_a", id)).status).toBe(200);
  expect((await deliver("evt_replay_a", id)).status).toBe(200);
  expect((await deliver("evt_replay_b", id, "2026-12-03T00:05:00Z")).status).toBe(200);
  const [orders] = await db.query<[{ state: string; payment_status: string }[]]>(
    "SELECT state, payment_status FROM delivery_order WHERE provider_order_id = $id;", { id },
  ).collect();
  expect(orders).toEqual([{ state: "paid", payment_status: "paid" }]);
  expect(await customer<DeliveryOrderView>(`${id}/claim`, "POST", {})).toMatchObject({ state: "paid", billingCountry: "US" });
  await expect(customer(id, "GET", undefined, "user-b")).rejects.toThrow("404");
});

localTest("更新探针只向交付服务报告当前环境中未过期的交付或升级租约", async () => {
  const response = await app.request(deliveryControlPaths.activity, { method: "POST" });
  expect(response.status).toBe(401);
  const transaction = txnId();
  expect((await deliver(`evt_${transaction}`, transaction)).status).toBe(200);
  const id = new RecordId("delivery_order", ["sandbox", transaction]);
  const past = new DateTime(new Date(Date.now() - 60_000));
  const future = new DateTime(new Date(Date.now() + 60_000));
  const otherEnvironment = new DeliveryOrderStore("production", async () => db);
  for (const [delivery, upgrade, active] of [
    [past, past, false],
    [future, past, true],
    [past, future, true],
    [past, past, false],
  ] as const) {
    await db.query("UPDATE $id SET lease_until = $delivery, upgrade_lease_until = $upgrade;", {
      id, delivery, upgrade,
    }).collect();
    expect(await control.hasActiveLease()).toBe(active);
    expect(await otherEnvironment.hasActiveLease()).toBe(false);
  }
});

localTest("交付控制面仅向已认证的交付服务提供最小签发付款事实", async () => {
  const id = txnId();
  expect(await control.licensePayment(id)).toBeNull();
  expect((await deliver(`evt_first_${id}`, id)).status).toBe(200);
  expect((await deliver(`evt_replayed_${id}`, id, "2026-12-04T01:02:03Z")).status).toBe(200);
  const path = deliveryControlPaths.licensePayment(id);
  expect((await app.request(path, { method: "POST", headers: { "X-Test-User": "user-a" } })).status).toBe(401);
  expect(await control.licensePayment(id)).toEqual({
    orderId: id, environment: "sandbox", licensee: `ctm_${"a".repeat(26)}`, paidAt: "2026-12-03T00:00:00.000Z",
  });
});

localTest("退款后拒绝首次及原账号重复认领，已认领账号仍可查看订单", async () => {
  for (const claimed of [false, true]) {
    const id = txnId();
    const claim = () => customer<DeliveryOrderView>(`${id}/claim`, "POST", {});
    expect((await deliver(`evt_paid_${id}`, id)).status).toBe(200);
    if (claimed) {
      const paid = await claim();
      expect(paid.paymentStatus).toBe("paid");
      expect(await claim()).toEqual(paid);
    }

    expect((await deliverEvent(`evt_refund_${id}`, "adjustment.updated", "2026-12-04T00:00:00Z", {
      id: `adj_${id}`, transaction_id: id, action: "refund", status: "approved",
    })).status).toBe(200);
    await expect(claim()).rejects.toThrow(/^409 .*"code":"delivery-order-conflict"/u);
    const order = await store.get(id);
    if (!order) throw new Error("测试订单不存在");
    expect(order.payment_status).toBe("reversed");
    expect(order.account).toBe(claimed ? "user-a" : undefined);
    expect(await store.bind(order, "user-a", "US")).toBeUndefined();
    if (claimed) expect((await customer<DeliveryOrderView>(id)).paymentStatus).toBe("reversed");
  }
});

localTest("退款、拒付和提前收到的冲正均阻止签发，重放付款不会放行", async () => {
  for (const action of ["refund", "chargeback", "chargeback_warning"] as const) {
    const id = txnId();
    if (action !== "chargeback_warning") {
      expect((await deliver(`evt_paid_${id}`, id)).status).toBe(200);
      expect(await control.licensePayment(id)).not.toBeNull();
    }
    expect((await deliverEvent(`evt_reversed_${id}`, "adjustment.updated", "2026-12-04T00:00:00Z", {
      id: `adj_${id}`, transaction_id: id, action, status: "approved",
    })).status).toBe(200);
    expect((await deliver(`evt_completed_${id}`, id)).status).toBe(200);
    expect(await control.licensePayment(id)).toBeNull();
  }
});

type LicenseProjection = { license_id: string; license_updates_until: string; payment_status: string };

async function licenseProjection(orderId: string) {
  const [license] = await db.query<[LicenseProjection]>(
    "SELECT license_id, license_updates_until, payment_status FROM ONLY $id;",
    { id: new RecordId("delivery_order", ["sandbox", orderId]) },
  ).collect();
  return license;
}

localTest("订阅按实际扣款的 UTC 日期续费；重复通知、重复领取与回执只延长一次", async () => {
  const orderId = txnId();
  const transactionId = txnId();
  const licenseId = `lic_${createHash("sha256").update(JSON.stringify(["sandbox", orderId])).digest("hex")}`;
  expect((await deliver(`evt_original_${orderId}`, orderId, "2024-02-29T22:00:00Z")).status).toBe(200);
  expect(await licenseProjection(orderId)).toEqual({
    license_id: licenseId, license_updates_until: "2025-02-28", payment_status: "paid",
  });
  const input = {
    customData: { delivery_order_id: orderId, license_id: licenseId },
    paidAt: "2025-03-01T00:30:00+01:00", occurredAt: "2025-03-01T00:00:01Z",
  };
  const eventId = `evt_paid_${transactionId}`;
  for (const event of [eventId, eventId, `evt_replayed_${transactionId}`]) {
    expect((await renewal(transactionId, event, input)).status).toBe(200);
  }
  const [events] = await db.query<[string[]]>(
    "SELECT VALUE event_id FROM billing_event WHERE event_id = $eventId;", { eventId },
  ).collect();
  expect(events).toEqual([eventId]);
  expect((await app.request(deliveryControlPaths.claimLicenseRenewal, { method: "POST" })).status).toBe(401);

  const jobs = await Promise.all([control.claimLicenseRenewal(), control.claimLicenseRenewal()]);
  const job = { orderId, licenseId, transactionId, updatesUntil: "2026-02-28" };
  expect(jobs.filter((row) => row !== null)).toEqual([job]);
  expect((await licenseProjection(orderId)).license_updates_until).toBe("2025-02-28");
  const ref = { transactionId, updatesUntil: job.updatesUntil };
  expect(await control.licensePayment(orderId, ref)).toMatchObject({ orderId, licensee: paddleCustomer });
  expect(await control.licensePayment(orderId, { ...ref, updatesUntil: "2027-02-28" })).toBeNull();
  await db.query("UPDATE $id SET retry_at = time::now() - 1s;", {
    id: new RecordId("delivery_license_renewal", ["sandbox", transactionId]),
  }).collect();
  expect(await control.claimLicenseRenewal()).toEqual(job);
  expect(await control.finishLicenseRenewal(ref, true)).toBe(true);
  expect(await control.finishLicenseRenewal(ref, true)).toBe(true);
  expect(await control.claimLicenseRenewal()).toBeNull();
  expect(await licenseProjection(orderId)).toEqual({
    license_id: licenseId, license_updates_until: "2026-02-28", payment_status: "paid",
  });
});

localTest("CNY 可单独用许可证 ID 绑定，补缴按付款日顺延一年", async () => {
  const orderId = txnId();
  const transactionId = txnId();
  expect((await deliver(`evt_original_${orderId}`, orderId, "2024-01-15T00:00:00Z", "CNY")).status).toBe(200);
  const { license_id: licenseId } = await licenseProjection(orderId);
  expect((await renewal(transactionId, `evt_paid_${transactionId}`, {
    customData: { license_id: licenseId }, paidAt: "2028-02-29T14:00:00Z", currency: "CNY",
  })).status).toBe(200);
  expect(await control.claimLicenseRenewal()).toEqual({ orderId, licenseId, transactionId, updatesUntil: "2029-02-28" });
  expect(await control.finishLicenseRenewal({ transactionId, updatesUntil: "2029-02-28" }, true)).toBe(true);
  expect((await licenseProjection(orderId)).license_updates_until).toBe("2029-02-28");
});

localTest("缺失绑定、交付订单与许可证不匹配或 Paddle 客户不匹配时登记待人工复核", async () => {
  const orderId = txnId();
  expect((await deliver(`evt_original_${orderId}`, orderId)).status).toBe(200);
  for (const [data, customerId, reason] of [
    [null, paddleCustomer, "missing_binding"],
    [{ delivery_order_id: orderId, license_id: `lic_${"0".repeat(64)}` }, paddleCustomer, "binding_mismatch"],
    [{ delivery_order_id: orderId }, `ctm_${"b".repeat(26)}`, "binding_mismatch"],
  ] as const) {
    const transactionId = txnId();
    expect((await renewal(transactionId, `evt_paid_${transactionId}`, {
      customData: data, paidAt: "2027-11-28T14:00:00Z", customerId,
    })).status).toBe(200);
    const [row] = await db.query<[{ status: string; review_reason: string; order?: RecordId }]>(
      "SELECT status, review_reason, order FROM ONLY $id;",
      { id: new RecordId("delivery_license_renewal", ["sandbox", transactionId]) },
    ).collect();
    expect(row.status).toBe("review");
    expect(row.review_reason).toBe(reason);
    expect(row.order).toBeUndefined();
  }
  expect(await control.claimLicenseRenewal()).toBeNull();
  expect((await licenseProjection(orderId)).license_updates_until).toBe("2027-12-03");
});

localTest("续费退款和拒付登记后保留已签发日期；签发前冲正停止本次续费", async () => {
  const orderId = txnId();
  expect((await deliver(`evt_original_${orderId}`, orderId)).status).toBe(200);
  const paid = (transactionId: string) => renewal(transactionId, `evt_paid_${transactionId}`, {
    customData: { delivery_order_id: orderId }, paidAt: "2027-12-01T12:00:00Z",
  });
  const adjust = (transactionId: string, action: "refund" | "chargeback") =>
    deliverEvent(`evt_adjusted_${transactionId}`, "adjustment.updated", "2027-12-07T00:00:00Z", {
      id: `adj_${transactionId}`, transaction_id: transactionId, action, status: "approved",
    });
  const signed = txnId();
  expect((await paid(signed)).status).toBe(200);
  expect(await control.claimLicenseRenewal()).toMatchObject({ transactionId: signed, updatesUntil: "2028-12-03" });
  expect(await control.finishLicenseRenewal({ transactionId: signed, updatesUntil: "2028-12-03" }, true)).toBe(true);
  expect((await adjust(signed, "refund")).status).toBe(200);
  const [row] = await db.query<[{ status: string; reversed_at: DateTime }]>(
    "SELECT status, reversed_at FROM ONLY $id;", { id: new RecordId("delivery_license_renewal", ["sandbox", signed]) },
  ).collect();
  expect(row.status).toBe("signed");
  expect(row.reversed_at.toISOString()).toBe("2027-12-07T00:00:00.000Z");

  const reserved = txnId();
  expect((await paid(reserved)).status).toBe(200);
  const ref = { transactionId: reserved, updatesUntil: "2029-12-03" };
  expect(await control.claimLicenseRenewal()).toMatchObject(ref);
  expect((await adjust(reserved, "chargeback")).status).toBe(200);
  expect(await control.licensePayment(orderId, ref)).toBeNull();
  expect(await control.finishLicenseRenewal(ref, false)).toBe(true);

  const early = txnId();
  expect((await adjust(early, "refund")).status).toBe(200);
  expect((await paid(early)).status).toBe(200);
  expect(await control.claimLicenseRenewal()).toBeNull();
  expect(await licenseProjection(orderId)).toMatchObject({ license_updates_until: "2028-12-03", payment_status: "paid" });
  expect(await control.licensePayment(orderId)).not.toBeNull();
});

localTest("CNY 到期前 30 天和 7 天记录 info 告警，重跑复用同一付款链接", async () => {
  const orderId = txnId();
  const transactionId = txnId();
  const priceId = `pri_${"a".repeat(26)}`;
  const checkoutUrl = `https://payments.example.test/pricing/?_ptxn=${transactionId}`;
  expect((await deliver(`evt_original_${orderId}`, orderId, "2025-12-30T00:00:00Z", "CNY")).status).toBe(200);
  const { license_id: licenseId } = await licenseProjection(orderId);
  let transactions = 0;
  const fetcher: PaddleFetcher = async (url, init) => {
    expect(url.origin).toBe("https://sandbox-api.paddle.com");
    if (url.pathname === "/prices") {
      expect(url.searchParams.get("recurring")).toBe("false");
      return Response.json({
        data: [{
          id: priceId, status: "active", type: "standard", billing_cycle: null,
          unit_price: { currency_code: "CNY" }, custom_data: { plan_code: "pc_support_cny_once" },
        }],
        meta: { pagination: { has_more: false } },
      });
    }
    expect(url.pathname).toBe("/transactions");
    expect(JSON.parse(String(init.body))).toEqual({
      collection_mode: "automatic", currency_code: "CNY", customer_id: paddleCustomer,
      items: [{ price_id: priceId, quantity: 1 }],
      custom_data: {
        plan_code: "pc_support_cny_once", delivery_order_id: orderId, license_id: licenseId,
        renewal_for_updates_until: "2026-12-30",
      },
    });
    transactions++;
    return Response.json({
      data: { id: transactionId, status: "draft", customer_id: paddleCustomer, checkout: { url: checkoutUrl } },
    }, { status: 201 });
  };
  const alerts: OpsAlert[] = [];
  const errors: string[] = [];
  const sweep = (date: string) => sendDueLicenseReminders(
    { environment: "sandbox", apiKey: "fixture" }, new AbortController().signal, {
      fetcher, getDb: async () => db, now: () => Date.parse(date),
      sender: { name: "company", async send(alert) { alerts.push(alert); } },
      onError: (reason) => errors.push(reason),
    },
  );
  await sweep("2026-11-29T23:59:59Z");
  expect(alerts).toHaveLength(0);
  await Promise.all([sweep("2026-11-30T00:00:00Z"), sweep("2026-11-30T00:00:00Z")]);
  await sweep("2026-12-22T23:59:59Z");
  expect(alerts).toHaveLength(1);
  await sweep("2026-12-23T00:00:00Z");
  await sweep("2026-12-23T00:01:00Z");
  expect(errors).toEqual([]);
  expect(transactions).toBe(1);
  expect(alerts.map((alert) => [alert.severity, alert.detail?.days_before, alert.detail?.checkout_url]))
    .toEqual([["info", 30, checkoutUrl], ["info", 7, checkoutUrl]]);
  const [row] = await db.query<[{ checkout_url: string; notified_30_at?: DateTime; notified_7_at?: DateTime }]>(
    "SELECT checkout_url, notified_30_at, notified_7_at FROM ONLY $id;",
    { id: new RecordId("delivery_license_reminder", ["sandbox", orderId, "2026-12-30"]) },
  ).collect();
  expect(row.checkout_url).toBe(checkoutUrl);
  expect(row.notified_30_at).toBeDefined();
  expect(row.notified_7_at).toBeDefined();

  const otherTransaction = txnId();
  expect((await renewal(otherTransaction, `evt_paid_${otherTransaction}`, {
    customData: { delivery_order_id: orderId }, paidAt: "2026-12-26T08:00:00Z", currency: "CNY",
  })).status).toBe(200);
  expect((await renewal(transactionId, `evt_paid_${transactionId}`, {
    customData: { delivery_order_id: orderId, license_id: licenseId, renewal_for_updates_until: "2026-12-30" },
    paidAt: "2026-12-27T08:00:00Z", currency: "CNY",
  })).status).toBe(200);
  const ref = { transactionId: otherTransaction, updatesUntil: "2027-12-30" };
  expect(await control.claimLicenseRenewal()).toMatchObject(ref);
  expect(await control.claimLicenseRenewal()).toBeNull();
  expect(await control.finishLicenseRenewal(ref, true)).toBe(true);
  expect(await control.claimLicenseRenewal()).toBeNull();
  const [stale] = await db.query<[{ status: string; review_reason: string }]>(
    "SELECT status, review_reason FROM ONLY $id;",
    { id: new RecordId("delivery_license_renewal", ["sandbox", transactionId]) },
  ).collect();
  expect(stale).toEqual({ status: "review", review_reason: "checkout_term_changed" });
  expect((await licenseProjection(orderId)).license_updates_until).toBe("2027-12-30");
});

localTest("061 迁移为旧交付订单回填首签 ID 和升级截止日，重复执行保留已续日期", async () => {
  const readMigration = (name: string) => readFile(new URL(`../../../shared/sql/system/${name}`, import.meta.url), "utf8");
  const migrations = await Promise.all([
    readMigration("053-paddle-billing-webhook.surql"), readMigration("060-delivery-order.surql"),
    readMigration("061-delivery-license-renewal.surql"),
  ]);
  const [billingSql, orderSql, renewalSql] = migrations;
  await db.query("DEFINE DATABASE legacy_delivery;").collect();
  await db.use({ database: "legacy_delivery" });
  try {
    await db.query(billingSql + orderSql).collect();
    const orderId = txnId();
    const legacyOrders = [orderId, txnId()].map((id) => ({
      id: new RecordId("delivery_order", ["sandbox", id]),
      provider_order_id: id, environment: "sandbox", paddle_customer_id: paddleCustomer,
      plan_code: "pc_license_usd", payment_status: "paid", state: "paid", paid_at: new DateTime("2024-02-29T23:59:59Z"),
    }));
    await db.query("INSERT INTO delivery_order $orders;", { orders: legacyOrders }).collect();
    await db.query(renewalSql).collect();
    const licenseId = `lic_${createHash("sha256").update(JSON.stringify(["sandbox", orderId])).digest("hex")}`;
    expect(await licenseProjection(orderId)).toMatchObject({ license_id: licenseId, license_updates_until: "2025-02-28" });
    await db.query('UPDATE delivery_order SET license_updates_until = "2026-02-28";').collect();
    await db.query(renewalSql).collect();
    expect((await licenseProjection(orderId)).license_updates_until).toBe("2026-02-28");
  } finally {
    await db.use({ database: "_system" });
  }
});

localTest("凭证明文与可解密材料不进入主应用、数据库与日志；订单结束即擦除", async () => {
  const id = txnId();
  const credentialId = await consented(id);
  for (const stage of ["provisioning", "deploying", "handover"] as const) {
    const lease = await control.claim({ orderId: id });
    expect(lease?.stage).toBe(stage);
    await control.checkpoint(id, lease!.leaseId, { kind: "advance", resources: [{ kind: "server", id: `i-${stage}` }] });
  }
  expect((await customer<DeliveryOrderView>(id)).state).toBe("completed");

  const dump = await dumpSystemDatabase();
  for (const forbidden of [SENTINEL, "AGE-SECRET-KEY", "age-encryption.org", "AKIAFIXTURE"]) {
    expect(dump).not.toContain(forbidden);
    expect(logs.join("\n")).not.toContain(forbidden);
  }
  expect(dump).toContain(credentialId);

  expect(await vault.sweep(control)).toContain(credentialId);
  expect(await readdir(vaultRoot)).not.toContain(credentialId);
  await expect(vault.decrypt(credentialId)).rejects.toThrow();
});

localTest("72 小时未确认的凭证被擦除，预检不再领取", async () => {
  const id = txnId();
  const credentialId = await paidWithCredentials(id);
  expect(await vault.sweep(control)).not.toContain(credentialId);
  await db.query(`UPDATE type::record("delivery_order", ["sandbox", $id]) SET credentials_deadline = time::now() - 1s;`, { id }).collect();
  expect((await customer<DeliveryOrderView>(id)).credentialsExpired).toBe(true);
  expect(await control.claim({ preflightOnly: true, orderId: id })).toBeNull();
  expect(await vault.sweep(control)).toContain(credentialId);
  expect(await vault.list()).not.toContain(credentialId);
});

async function crashDuring(id: string, stage: string) {
  const worker = Bun.spawn(["bun", "--preload", "./test/setup-env.ts", "./test/delivery-crash-worker.ts"], {
    cwd: join(import.meta.dir, "../.."),
    env: {
      ...process.env, CRASH_DB_URL: url, CRASH_DB_USER: username, CRASH_DB_PASS: password, CRASH_NAMESPACE: namespace,
      CRASH_ORDER: id, CRASH_STAGE: stage, CRASH_LEASE_MS: String(LEASE_MS),
    },
    stdout: "pipe", stderr: "inherit",
  });
  expect(await worker.exited).not.toBe(0);
  expect(worker.signalCode).toBe("SIGKILL");
  const held = JSON.parse(await new Response(worker.stdout).text()) as { stage: string; checkpoint: number };
  expect(held).toMatchObject({ stage, checkpoint: 1 });
  expect(await control.claim({ orderId: id })).toBeNull();
  await Bun.sleep(LEASE_MS + 100);
  const resumed = await control.claim({ orderId: id });
  expect(resumed).toMatchObject({ stage, checkpoint: 1 });
  expect(resumed!.resources).toContainEqual({ kind: "server", id: `${stage}-1` });
  return resumed!;
}

localTest("每个执行态被杀进程后都从检查点继续", async () => {
  const id = txnId();
  await consented(id);
  for (const stage of ["provisioning", "deploying"] as const) {
    const lease = await crashDuring(id, stage);
    await control.checkpoint(id, lease.leaseId, { kind: "advance" });
  }
  const handover = await crashDuring(id, "handover");
  expect(await control.checkpoint(id, handover.leaseId, { kind: "failed", code: "adapter_failed" })).toBe("failed");
  expect((await customer<DeliveryOrderView>(`${id}/recover`, "POST", { mode: "rollback" })).state).toBe("rolling_back");
  const rollback = await crashDuring(id, "rolling_back");
  expect(rollback.resources.map((resource) => resource.id)).toEqual(
    expect.arrayContaining(["provisioning-1", "deploying-1", "handover-1", "rolling_back-1"]),
  );
  expect(await control.checkpoint(id, rollback.leaseId, { kind: "advance" })).toBe("rolled_back");
}, 30_000);
