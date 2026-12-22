// Opt-in release rehearsal for migration 102. This script only accepts a disposable TiKV fixture on loopback.
// The old process loads the real cc84a8c2 API routes, Paddle inbox and payment worker; IdP and provider are local fixtures.
import { createHash, createHmac } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono, type MiddlewareHandler } from "hono";
import { RecordId, Surreal, type DateTime } from "surrealdb";
import { ensureSystemSchema } from "../src/db/system-schema";
import type { PaddleCheckoutMigrationStep } from "../src/db/paddle-checkout-migration";
import { seedQuotaPlans } from "../src/db/quota-plan-seed";
import type { AppBindings } from "../src/hono-types";
import { applySystemFixtureSchema } from "./memory-surreal-fork";

const base = "cc84a8c2702ef6729e10d0d42d470ea7c301d2eb";
const fixtureHttp = process.env.SURREAL_PROVISIONING_TIKV_HTTP;
const legacyDir = process.env.PADDLE_LEGACY_CHECKOUT_BASE_DIR;
if (!fixtureHttp || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(fixtureHttp) || !legacyDir) {
  throw new Error("use an isolated loopback TiKV fixture and the pinned legacy checkout worktree");
}
const rpc = fixtureHttp.replace(/^http:/u, "ws:") + "/rpc";
const legacyRoot = legacyDir;
const secret = "paddle-migration-matrix-fixture-signature";
const email = "migration-matrix@example.test";
const customer = "ctm_0123456789abcdefghijklmnop";
const price = "pri_0123456789abcdefghijklmnop";
const plan = "team_usd_monthly";
const noAlert = async () => {};
const iso = (ms: number) => new Date(ms).toISOString();
// The same per-round UUID namespace is available to the seed and the legacy child.
const fixtureSubjectPrefix = (namespace: string) => `${namespace}:`;
const readyPath = "/__fixture/metrics";
type Sample = { began: number; ended: number; result: string };
type Metrics = { checkout: Sample[]; paymentWorker: Sample[] };

async function attach(namespace: string, database = "_system", Client = Surreal) {
  if (!/^paddle_102_matrix_[a-f0-9_]+$/u.test(namespace)) throw new Error("invalid isolated namespace");
  const db = new Client();
  await db.connect(rpc, { authentication: { username: "root", password: "root" }, reconnect: false });
  await db.use({ namespace, database });
  return db;
}

async function legacyProcess(namespace: string, port: number) {
  const load = (file: string) => import(pathToFileURL(resolve(legacyRoot, "server/src", file)).href);
  const checkout: typeof import("../src/billing/paddle-checkout") = await load("billing/paddle-checkout.ts");
  const routes: typeof import("../src/routes/paddle-checkout") = await load("routes/paddle-checkout.ts");
  const webhook: typeof import("../src/routes/paddle-webhook") = await load("routes/paddle-webhook.ts");
  const store: typeof import("../src/billing/paddle-store") = await load("billing/paddle-store.ts");
  const payment: typeof import("../src/billing/paddle-event-worker") = await load("billing/paddle-event-worker.ts");
  const errors: typeof import("../src/middleware/error") = await load("middleware/error.ts");
  const sweeps: typeof import("../src/quota/sweeps") = await load("quota/sweeps.ts");
  const sdk: typeof import("surrealdb") = await import(pathToFileURL(resolve(legacyRoot,
    "server/node_modules/surrealdb/dist/surrealdb.mjs")).href);
  const legacyDb = () => attach(namespace, "_system", sdk.Surreal);
  const [checkoutDb, inboxDb, workerDb] = await Promise.all([legacyDb(), legacyDb(), legacyDb()]);
  const requireUser = (): MiddlewareHandler<AppBindings> => async (ctx, next) => {
    const slug = ctx.req.param("slug");
    if (!slug?.startsWith("matrix_")) throw new Error("not a synthetic workspace");
    ctx.set("user", { subject: fixtureSubjectPrefix(namespace) + slug, email, rawToken: "synthetic", raw: { email_verified: true } });
    await next();
  };
  const worker = new payment.PaddleEventWorker({
    getDb: async () => workerDb, baseRetryMs: 1_000, alert: noAlert,
    processEvent: store.createPaddleEventProcessor(async () => workerDb, {
      alert: noAlert, alertPendingClaim: noAlert, alertAdjustment: noAlert, alertChargeback: noAlert,
    }),
  });
  const metrics: Metrics = { checkout: [], paymentWorker: [] };
  const app = new Hono<AppBindings>().onError(errors.handleError);
  app.get(readyPath, ctx => ctx.json(metrics));
  app.use("/api/workspaces/:slug/billing/checkout", async (ctx, next) => {
    const began = Date.now();
    try { await next(); }
    finally {
      if (ctx.req.method === "POST") metrics.checkout.push({ began, ended: Date.now(), result: String(ctx.res.status) });
    }
  });
  app.route("/", routes.createPaddleCheckoutRoutes(checkout.createPaddleCheckoutService({
    environment: "sandbox", enabled: true, getDb: async () => checkoutDb,
    resolveCustomer: async () => customer,
  }), requireUser));
  const persist = store.createPaddleEventInbox(async () => inboxDb);
  app.route("/", webhook.createPaddleWebhookRoutes({
    environment: "sandbox", secret,
    persist: async (environment, event, signal) => {
      try { return await persist(environment, event, signal); }
      catch (error) {
        const cause = error instanceof Error ? error : undefined;
        console.error("[matrix-legacy-inbox-error]", {
          eventType: event.event.event_type, name: cause?.name,
          kind: cause && Reflect.get(cause, "details")?.kind,
          // This child only handles local synthetic payloads. Never print SQL or case tokens.
          reason: cause?.message.replace(/(?:https?:\/\/|workspace_claim_token|[A-Za-z0-9_-]{42,})[^\s]*/gu, "[redacted]").slice(0, 320),
        });
        throw error;
      }
    },
    recordOutcome: () => {}, requestBillingCountry: () => {},
  }));
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort());
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
  let inflight: Promise<unknown> | undefined;
  const loop = sweeps.startQuotaLoop({
    name: "paddle-events", intervalMs: 250, adaptiveIdleBackoff: true, startOffsetMs: 80, startJitterMs: 20,
    isIdle: result => result === "idle",
    runOnce: () => {
      const began = Date.now();
      inflight = worker.runOnce().then(result => {
        metrics.paymentWorker.push({ began, result, ended: Date.now() });
        return result;
      }, (error: unknown) => {
        metrics.paymentWorker.push({ began, ended: Date.now(), result: "exception" });
        throw error;
      });
      return inflight;
    },
    onError: error => console.error("[matrix-legacy-worker]", { name: error instanceof Error ? error.name : typeof error }),
  });
  try {
    if (!controller.signal.aborted) await new Promise<void>(resolve => {
      controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally {
    loop.stop();
    await server.stop(true);
    await inflight?.catch(() => undefined);
    await Promise.all([checkoutDb.close(), inboxDb.close(), workerDb.close()]);
  }
}

async function prepare(namespace: string, db: Surreal) {
  await db.query("DEFINE DATABASE IF NOT EXISTS _system;").collect();
  await applySystemFixtureSchema(db, { throughVersion: 101 });
  await db.query("UPSERT _system_schema_version:current CONTENT { version: 101, applied_at: time::now() };").collect();
  await seedQuotaPlans({ namespace, getDbSession: async () => ({ query: (sql, p) => db.query(sql, p).collect() }) });
  await db.query(`
    CREATE ONLY type::record("paddle_hosted_product_price", ["sandbox", $price]) SET
      price_code = $plan, product_revision = product_plan_revision:hosted_team_v1;
    FOR $key IN $subKeys {
      LET $ws = type::record("workspace", $key);
      LET $account = type::record("billing_account", $key);
      CREATE ONLY $ws SET slug=$key, db_name="ws_"+$key, name=$key, owner_subject=$subjectPrefix + $key, status="active";
      CREATE ONLY $account SET account_key=$key, name=$key, kind="team", status="active";
      CREATE ONLY type::record("billing_subscription", ["sandbox", $key]) SET
        subscription_id = $key, environment = "sandbox", status = "active", occurred_at = time::now(),
        customer_id = $customer, quota_state = "claimed", quota_claim = {
          workspace: $ws, billing_account: $account, customer_id: $customer,
          claimed_by_subject: $subjectPrefix + $key, claimed_at: time::now()
        };
    };
    FOR $key IN ["matrix_before", "matrix_buy", "matrix_paid"] {
      LET $w = type::record("workspace", $key);
      LET $a = type::record("billing_account", $key);
      CREATE ONLY $w SET slug=$key, db_name="ws_"+$key, name=$key, owner_subject=$subjectPrefix + $key, status="active";
      CREATE ONLY $a SET account_key=$key, name=$key, kind="team", status="active";
      CREATE billing_account_member SET billing_account=$a, subject=$subjectPrefix + $key, role="owner", status="active";
      CREATE user_workspace_index SET workspace=$w, subject=$subjectPrefix + $key, email=$email, db_name="ws_"+$key, role="admin";
    };
    FOR $key IN $claimKeys {
      CREATE ONLY type::record("paddle_checkout_claim", $key) SET workspace=type::record("workspace",$key),
        billing_account=type::record("billing_account",$key), subject=$subjectPrefix + $key, customer_id=$customer,
        environment="sandbox", issued_at=time::now()-2h, expires_at=time::now()-1h;
    };
  `, { price, plan, email, customer, subjectPrefix: fixtureSubjectPrefix(namespace),
    subKeys: Array.from({ length: 17 }, (_, i) => `matrix_existing_${i}`),
    claimKeys: Array.from({ length: 5 }, (_, i) => `matrix_existing_${i}`) }).collect();
}

function reservePort() {
  const lease = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = lease.port;
  lease.stop(true);
  return port;
}

async function makeRound(round: number, baselineOnly: boolean) {
  const namespace = `paddle_102_matrix_${crypto.randomUUID().replaceAll("-", "")}_${round.toString(16)}`;
  const db = await attach(namespace);
  const stepReports: PaddleCheckoutMigrationStep[] = [];
  let child: Bun.Subprocess | undefined;
  const stop = async () => {
    if (!child || child.exitCode !== null) return;
    child.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([child.exited, new Promise(resolve => {
        timer = setTimeout(() => { child?.kill("SIGKILL"); resolve(undefined); }, 5_000);
      })]);
      await child.exited;
    } finally { clearTimeout(timer); }
  };
  try {
    const prepareStarted = Date.now();
    console.info(`[paddle-102-matrix-phase] round=${round} phase=prepare started=${iso(prepareStarted)}`);
    await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect();
    await prepare(namespace, db);
    console.info(`[paddle-102-matrix-phase] round=${round} phase=prepare ms=${Date.now() - prepareStarted}`);
    const port = reservePort();
    const origin = `http://127.0.0.1:${port}`;
    const current = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init,
      signal: AbortSignal.timeout(10_000) });
    child = Bun.spawn([process.execPath, "--no-env-file", "--preload",
      getPreload(), import.meta.path, "legacy", namespace, String(port)],
    { env: { ...process.env, SURREAL_PROVISIONING_TIKV_HTTP: fixtureHttp! },
      stdout: "ignore", stderr: "inherit" });
    const [ready] = await until(async () => {
      if (child?.exitCode !== null) throw new Error("actual old backend exited before ready");
      const res = await current(readyPath).catch(() => undefined);
      return res?.ok ? [true] : undefined;
    });
    if (!ready) throw new Error("missing old server");
    const order = (slug: string) => current(`/api/workspaces/${slug}/billing/checkout`, { method: "POST" });
    const buy = async (slug: string) => {
      const started = Date.now();
      const res = await order(slug);
      await res.arrayBuffer(); // Never log the old checkout URL or even the synthetic token.
      return { started, elapsedMs: Date.now() - started, status: res.status };
    };
    const baseline = await buy("matrix_before");
    if (baseline.status !== 201) throw new Error(`old normal checkout failed before migration: ${baseline.status}`);
    await db.query("DELETE paddle_checkout_claim WHERE workspace = workspace:matrix_before;").collect();
    // The sixth claim is an authentic old-backend receipt, not a fabricated account binding.
    // Its token stays in this lab process and is passed only to the synthetic, signed callbacks.
    const checkoutForPaid = await order("matrix_paid");
    if (checkoutForPaid.status !== 201) throw new Error(`old issue for synthetic payment failed: ${checkoutForPaid.status}`);
    const paidBody = await checkoutForPaid.json() as { checkoutUrl: string };
    const token = new URLSearchParams(new URL(paidBody.checkoutUrl).hash.slice(1)).get("workspace_checkout");
    if (!token) throw new Error("legacy issuer did not return its synthetic purchase claim");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const [originalSubscriptions, originalClaims] = await db.query<[RecordId[], RecordId[]]>(`
      SELECT VALUE id FROM billing_subscription;
      SELECT VALUE id FROM paddle_checkout_claim;
    `).collect();
    if (originalSubscriptions.length !== 17 || originalClaims.length !== 6) {
      throw new Error(`wrong pre-102 stock counts: ${originalSubscriptions.length} subscriptions, ${originalClaims.length} claims`);
    }
    const originalCount = async () => {
      const [subs, claims] = await db.query<[RecordId[], RecordId[]]>(`
        SELECT VALUE id FROM billing_subscription;
        SELECT VALUE id FROM paddle_checkout_claim;
      `).collect();
      const retained = (records: RecordId[], originals: RecordId[]) => {
        const observed = new Set(records.map(String));
        return originals.filter(id => observed.has(String(id))).length;
      };
      return [retained(subs, originalSubscriptions), retained(claims, originalClaims)];
    };
    await Bun.sleep(25);
    const capture = Date.now() - 10;
    const transaction = `txn_matrix${round.toString().padStart(20, "0")}`;
    const subscription = `sub_matrix${round.toString().padStart(20, "0")}`;
    const subEvent = `evt_matrix_sub_${round}`;
    const txnEvent = `evt_matrix_txn_${round}`;
    const renewalEvent = `evt_matrix_renewal_${round}`;
    const items = [{ quantity: 3, recurring: true, price: { id: price, type: "standard",
      billing_cycle: { interval: "month", frequency: 1 }, custom_data: { plan_code: plan },
      unit_price:{amount:"4900",currency_code:"USD"}, tax_mode:"external" } }];
    const custom_data = { plan_code: plan, workspace_claim_token: token };
    const send = async (event_id: string, event_type: string, data: unknown, when: number) => {
      const body = JSON.stringify({ event_id, event_type, occurred_at: iso(when), notification_id: `ntf_${event_id}`, data });
      const now = Math.floor(Date.now() / 1_000);
      const signature = createHmac("sha256", secret).update(`${now}:${body}`).digest("hex");
      const res = await current("/api/billing/paddle/webhook", { method: "POST", body,
        headers: { "Paddle-Signature": `ts=${now};h1=${signature}`, "Content-Type": "application/json" } });
      await res.arrayBuffer();
      return res.status;
    };
    const began = Date.now();
    console.info(`[paddle-102-matrix-phase] round=${round} phase=${baselineOnly ? "control" : "migration"} started=${iso(began)}`);
    let ended = 0;
    const apply = baselineOnly ? Bun.sleep(2_500).then(() => ({ fromVersion: 101, toVersion: 101, appliedVersions: [] }))
      : ensureSystemSchema({ use: scope => db.use(scope), query: (sql,p) => db.query(sql,p).collect() },
        { namespace, onPaddleCheckoutMigrationStep: s => stepReports.push(s) });
    const migration = apply.then(result => { ended = Date.now(); return result; });
    async function samePurchase() {
      const created = await send(subEvent, "subscription.created", { id: subscription, customer_id: customer, currency_code: "USD",
        status: "active", transaction_id: transaction, items, custom_data,
        current_billing_period: { starts_at:iso(capture), ends_at:iso(capture + 30 * 86_400_000) } }, capture);
      const paid = await send(txnEvent, "transaction.completed", { id:transaction, subscription_id:subscription, customer_id:customer,
        currency_code:"USD", origin:"web", collection_mode:"automatic", status:"completed", items, custom_data,
        payments: [{status:"captured",captured_at:iso(capture)}], details: {totals:{currency_code:"USD",subtotal:"14700",tax:"1305",total:"16005",grand_total:"16005",
          discount:"0",credit:"0",balance:"0"}} }, capture + 1);
      return [created, paid];
    }
    const [result, oldBuy, [purchaseEvents, renewal]] = await Promise.all([
      migration, buy("matrix_buy"), Promise.all([
        samePurchase(),
        send(renewalEvent, "transaction.completed", { id: `txn_renewal${round.toString().padStart(19,"0")}`,
          subscription_id:"matrix_existing_10", customer_id:customer, currency_code:"USD", origin:"subscription_recurring",
          collection_mode:"automatic", status:"completed", items,
          custom_data:{plan_code:plan}, details:{totals:{total:"16005",grand_total:"16005"}} }, capture + 2),
      ]),
    ]);
    const oldEvents = [...purchaseEvents, renewal];
    if (!baselineOnly && (result.fromVersion !== 101 || result.toVersion !== 102 || String(result.appliedVersions) !== "102")) {
      throw new Error("exact migration 102 did not checkpoint");
    }
    if (oldBuy.status !== 201 || oldEvents.some(status => status !== 200)) {
      throw new Error(`old HTTP failed during migration: ${oldBuy.status}/${oldEvents}`);
    }
    const states = await until(async () => {
      const [rows] = await db.query<[{ state: string; attempt_count: number; processed_at?: DateTime }[]]>(
        "SELECT state, attempt_count, processed_at FROM billing_event_state WHERE event_id IN $events;",
        { events: [subEvent, txnEvent, renewalEvent] },
      ).collect();
      if (rows.some(row => row.state === "terminal_failed")) throw new Error("old payment reached terminal failure");
      return rows.length === 3 && rows.every(row => row.state === "processed") ? rows : undefined;
    });
    const [grant, checkoutRows, seats, claimRead] = await db.query<[
      { quota_state?: string; hosted_price_code?: string; seat_quantity?: number }, { issued_at: DateTime }[], number[],
      { consumed?: boolean; valid?: boolean },
    ]>(`
      SELECT quota_state, hosted_price_code, seat_quantity FROM ONLY $sub;
      SELECT issued_at FROM paddle_checkout_claim WHERE workspace = workspace:matrix_buy;
      SELECT VALUE seat_quantity FROM quota_subscription_item WHERE active_workspace = workspace:matrix_paid AND subscription.source = "provider";
      SELECT consumed_by != NONE AS consumed, expires_at > time::now() AS valid FROM ONLY $claim;
    `, { sub: new RecordId("billing_subscription", ["sandbox",subscription]), claim: new RecordId("paddle_checkout_claim", tokenHash) }).collect();
    const stats = await (await current(readyPath)).json() as Metrics;
    const inside = (sample: Sample) => sample.began < ended && sample.ended >= began;
    const oldWork = stats.paymentWorker.filter(inside);
    const issued = checkoutRows[0]?.issued_at.toDate().getTime();
    const workerOverlap = oldWork.some(sample => sample.result === "processed");
    const checkoutOverlap = checkoutRows.length === 1 && issued !== undefined && issued >= began && issued <= ended
      && stats.checkout.some(inside);
    const oldStock = await originalCount();
    if (!workerOverlap || !checkoutOverlap || oldWork.some(s => ["exception","terminal_failed","lease_lost"].includes(s.result))
      || grant.quota_state !== "claimed" || String(seats) !== "3" || String(oldStock) !== "17,6") {
      throw new Error("missing overlap, grant or preserved stock: " + JSON.stringify({
        workerOverlap, checkoutOverlap, workerResults: oldWork.map(x=>x.result), grant, seats, claimRead, oldStock, oldEvents,
      }));
    }
    const row = {
      round, ...(baselineOnly ? { baselineOnly, controlMs: ended - began } : { migrationMs: ended - began }), migrationRetries: stepReports.reduce((s, stage) => s + Math.max(0, stage.attempts - 1), 0),
      migrationStages: stepReports,
      oldCheckoutBaselineMs: baseline.elapsedMs, oldCheckoutDuringMs: oldBuy.elapsedMs,
      oldCheckoutStatus: oldBuy.status, webhookHttp: oldEvents, workerOverlap, checkoutOverlap,
      oldWebhookRetries: states.reduce((sum, entry) => sum + Math.max(0, entry.attempt_count - 1), 0),
      oldWorkerMs: oldWork.filter(s => s.result === "processed").map(s => s.ended - s.began),
      preservedSubscriptions: 17, preservedClaims: 6, entitlement: grant.quota_state,
    };
    console.info("[paddle-102-matrix] " + JSON.stringify(row));
    return row;
  } finally {
    await stop();
    await db.close();
  }
}

function getPreload() { return resolve(import.meta.dir, "setup-env.ts"); }
async function until<T>(probe: () => Promise<T | undefined>): Promise<T> {
  const finish = Date.now() + 15_000;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await Bun.sleep(100);
  } while (Date.now() < finish);
  throw new Error("bounded wait for the isolated migration fixture expired");
}

if (process.argv[2] === "legacy") {
  await legacyProcess(process.argv[3]!, Number(process.argv[4]));
} else {
  const actual = Bun.spawnSync(["git", "-C", legacyRoot, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  if (actual.exitCode || actual.stdout.toString().trim() !== base) throw new Error("the old backend worktree SHA is wrong");
  const rounds = Number(process.env.PADDLE_MIGRATION_ROUNDS ?? "10");
  const firstRound = Number(process.env.PADDLE_MIGRATION_FIRST_ROUND ?? "1");
  if (!Number.isInteger(rounds) || rounds < 1 || !Number.isInteger(firstRound) || firstRound < 1 || firstRound + rounds > 11) {
    throw new Error("choose one to ten consecutive independent rounds");
  }
  const measurements = [];
  const baselineOnly = process.env.PADDLE_MIGRATION_BASELINE === "1";
  for (let i = firstRound; i < firstRound + rounds; i++) measurements.push(await makeRound(i, baselineOnly));
  const durations = measurements.flatMap(row => "migrationMs" in row && row.migrationMs !== undefined ? [row.migrationMs] : []);
  console.info("[paddle-102-matrix-summary] " + JSON.stringify({
    rounds: measurements.length, sha: base, baselineOnly,
    maxMigrationMs: durations.length ? Math.max(...durations) : null,
    maxOldCheckoutDuringMs: Math.max(...measurements.map(row => row.oldCheckoutDuringMs)),
    migrationRetries: measurements.reduce((sum, row) => sum + row.migrationRetries, 0),
  }));
}
