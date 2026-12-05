import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { submitCredential } from "@surreal-ck/shared/delivery-credential-upload";
import { DeliveryCredentialVault } from "@surreal-ck/shared/delivery-credential-vault";
import { deliveryControlPaths, type DeliveryOrderView, type DeliveryUploadTicket } from "@surreal-ck/shared/delivery-order";
import { createDeliveryControlClient, createDeliveryUploadHandler } from "@surreal-ck/shared/delivery-upload-service";
import { Hono, type MiddlewareHandler } from "hono";
import { Surreal } from "surrealdb";
import { createPaddleEventStore } from "../billing/paddle-store";
import { ensureSystemSchema } from "../db/system-schema";
import type { AppBindings } from "../hono-types";
import { createDeliveryOrderRoutes } from "../routes/delivery-orders";
import { createPaddleWebhookRoutes } from "../routes/paddle-webhook";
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

function deliver(eventId: string, transactionId: string, occurredAt = "2026-12-03T00:00:00Z") {
  return deliverEvent(eventId, "transaction.completed", occurredAt, {
    id: transactionId, status: "completed", customer_id: `ctm_${"a".repeat(26)}`, currency_code: "USD",
    items: [{ quantity: 1, price: { billing_cycle: null, custom_data: { plan_code: "pc_license_usd" } } }],
    custom_data: { plan_code: "pc_license_usd", terms_version: "2026-12-01" },
    details: { totals: { total: "990000", tax: "0", fee: null } },
    address: { country_code: "US" },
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
