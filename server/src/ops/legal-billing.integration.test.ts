import { afterAll, beforeAll, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { DateTime, RecordId, Surreal } from "surrealdb";
import { createPaddleEventStore, parsePaddleEvent } from "../billing/paddle-store";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { ensureSystemSchema } from "../db/system-schema";
import { env, overrideEnv } from "../env";
import { handleError } from "../middleware/error";
import { createOpsLegalBillingRoutes } from "../routes/ops-legal-billing";
import { createPlatformOperatorCapabilityReader, requirePlatformOperator } from "./operator-auth";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const localTest = test.skipIf(!enabled);
const namespace = `ops_legal_billing_${crypto.randomUUID().replaceAll("-", "")}`;
const db = new Surreal();
const day = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * day).toISOString();
const audience = "ops-legal-billing-fixture";
const tokens: Record<"operator" | "agent" | "other" | "customer", string> = { operator: "", agent: "", other: "", customer: "" };
let jwks: ReturnType<typeof Bun.serve> | undefined;
const originalEnv = { ...env };
const app = createOpsLegalBillingRoutes({
  getDb: async () => db,
  requireOperator: (capability) => requirePlatformOperator(capability, {
    reader: createPlatformOperatorCapabilityReader(db),
    tokenActivityChecker: async () => true,
  }),
}).onError(handleError);

beforeAll(async () => {
  if (!enabled) return;
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const key = { ...await exportJWK(publicKey), kid: "legal-billing" };
  jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [key] }) });
  const issuer = `${jwks.url.origin}/issuer`;
  overrideEnv({ OIDC_ISSUER: issuer, OIDC_JWKS_URL: `${jwks.url.origin}/jwks`, OIDC_OPS_AUDIENCE: audience });
  for (const name of ["operator", "agent", "other", "customer"] as const) {
    tokens[name] = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: key.kid })
      .setSubject(name).setIssuer(issuer).setAudience(name === "customer" ? "customer-fixture" : audience)
      .setExpirationTime("5m").sign(privateKey);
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
  await seedQuotaPlans({ namespace, getDbSession: async () => db });
  await db.query(`
    CREATE platform_operator:operator SET subject = "operator", kind = "human", status = "active";
    CREATE platform_operator:agent SET subject = "agent", kind = "agent", status = "active";
    CREATE platform_operator:other SET subject = "other", kind = "human", status = "active";
    CREATE paddle_hosted_product_price:["sandbox", "pri_fixture"] SET
      price_code = "team_usd_monthly", product_revision = product_plan_revision:hosted_team_v1;
    CREATE paddle_hosted_product_price:["production", "pri_reviewfixture"] SET
      price_code = "team_usd_monthly", product_revision = product_plan_revision:hosted_team_v1;
    FOR $capability IN ["privacy.manage", "retention.manage", "billing.paddle.claim"] {
      CREATE platform_operator_capability SET operator = platform_operator:operator,
        capability = $capability, status = "active", granted_by_subject = "fixture";
      CREATE platform_operator_capability SET operator = platform_operator:agent,
        capability = $capability, status = "active", granted_by_subject = "fixture";
    };
    CREATE platform_operator_capability SET operator = platform_operator:other,
      capability = "quota.read", status = "active", granted_by_subject = "fixture";
  `).collect();
}, 30_000);

afterAll(async () => {
  if (!enabled) return;
  try {
    if (db.isConnected) await db.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`).collect();
  } finally {
    await db.close();
    jwks?.stop(true);
    overrideEnv(originalEnv);
  }
});

async function createWorkspace(key: string) {
  const id = new RecordId("workspace", key);
  await db.query(`CREATE $id SET db_name = $database, owner_subject = "fixture-owner",
    slug = $key, name = $key, status = "active";`, { id, database: `ws_${key}`, key }).collect();
  return id;
}

localTest("托管登记按 30 天窗口预览，保全可独立设置，拆除中拒绝更改", async () => {
  const eligible = await createWorkspace("retention_eligible");
  const held = await createWorkspace("retention_held");
  const missing = await createWorkspace("retention_missing");
  const purging = await createWorkspace("retention_purging");
  const testWorkspace = await createWorkspace("retention_test");
  const recent = await createWorkspace("retention_recent");
  const renewed = await createWorkspace("retention_renewed");
  const endedAt = daysAgo(31);
  await db.query(`
    UPDATE [$missing, $purging, $testWorkspace, $recent, $renewed] SET
      hosted_subscription_ended_at = IF id = $recent { $recentEnd } ELSE { $endedAt },
      hosted_export_handoff_ref = "handoff-fixture";
    UPDATE $missing SET hosted_export_handoff_ref = NONE;
    UPDATE $purging SET hosted_purge_started_at = time::now(), status = "archived";
    UPDATE $testWorkspace SET test_origin = "fixture", test_expires_at = time::now() + 1d;
    CREATE billing_account:retention SET account_key = "retention", name = "retention", kind = "team", status = "active";
    CREATE quota_subscription:retention SET billing_account = billing_account:retention,
      source = "manual", status = "active", revision = 1, correlation_id = "retention-fixture";
    CREATE quota_subscription_item SET workspace = $renewed, subscription = quota_subscription:retention,
      plan_revision = quota_plan_revision:max_v4, status = "scheduled", revision = 1,
      effective_from = time::now() + 1d, correlation_id = "retention-fixture";
  `, { missing, purging, testWorkspace, recent, renewed, endedAt: new DateTime(endedAt), recentEnd: new DateTime(daysAgo(9.5)) }).collect();

  const workspaces = "/hosted-retention/workspaces";
  const lookup = async (id: RecordId) => {
    const result = await request(`${workspaces}?q=${encodeURIComponent(String(id))}`);
    expect(result.status).toBe(200);
    return (await result.json()).items[0];
  };
  const update = async (id: RecordId, change: object) => {
    const { updatedAt } = await lookup(id);
    return request(workspaces, { workspaceId: String(id), expectedUpdatedAt: updatedAt, ...change });
  };
  expect((await request(`${workspaces}?q=retention`, undefined, "other")).status).toBe(403);
  const registration = { action: "register", endedAt, exportHandoffRef: "handoff-42", confirmed: true };
  const firstVersion = (await lookup(eligible)).updatedAt;
  expect((await update(eligible, { ...registration, exportHandoffRef: " " })).status).toBe(400);
  const registered = await update(eligible, registration);
  expect(registered.status).toBe(200);
  expect((await registered.json()).item).toMatchObject({ endedAt, daysUntilDelete: 0, exportHandoffRef: "handoff-42" });
  expect((await update(held, { action: "set_hold", hold: true })).status).toBe(200);
  expect((await update(held, registration)).status).toBe(200);
  expect((await update(purging, { action: "set_hold", hold: true })).status).toBe(409);
  expect((await request(workspaces, { workspaceId: String(eligible), expectedUpdatedAt: firstVersion, action: "clear" })).status).toBe(409);
  expect(await lookup(recent)).toMatchObject({ daysUntilDelete: 21 });
  expect(await lookup(testWorkspace)).toBeUndefined();

  const previewResponse = await request("/hosted-retention/dry-run");
  expect(previewResponse.status).toBe(200);
  expect(await previewResponse.json()).toMatchObject({
    candidates: [
      { id: String(eligible), daysUntilDelete: 0, purgeStarted: false },
      { id: String(purging), daysUntilDelete: 0, purgeStarted: true },
    ],
    missingExportHandoff: 1,
  });
  expect(await lookup(eligible)).toMatchObject({ status: "active", purgeStarted: false });
  const cleared = await update(held, { action: "clear" });
  expect(cleared.status).toBe(200);
  expect((await cleared.json()).item).toMatchObject({ endedAt: null, exportHandoffRef: null, hold: true });
  const [audits] = await db.query<[string[]]>(`
    SELECT VALUE action FROM ops_legal_billing_audit WHERE target = $held ORDER BY occurred_at;
  `, { held }).collect();
  expect(audits).toEqual(["hosted.hold_set", "hosted.registered", "hosted.cleared"]);
});

function request(path: string, body?: object, actor: keyof typeof tokens = "operator") {
  return app.request(`/api/ops${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${tokens[actor]}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

localTest("登记按截止日列出，逾期案件答复后可登记关联申诉并保留审计", async () => {
  const path = "/privacy-requests";
  const originalInput = { caseKey: crypto.randomUUID(), kind: "access", jurisdiction: "oregon", receivedAt: daysAgo(46) };
  const otherInput = { caseKey: crypto.randomUUID(), kind: "export", jurisdiction: "unknown", receivedAt: daysAgo(2) };
  expect((await request(path, originalInput, "other")).status).toBe(403);
  expect((await request(path, undefined, "agent")).status).toBe(403);
  expect((await request(path, undefined, "customer")).status).toBe(401);
  expect((await request(path, { ...originalInput, requestText: "fixture" })).status).toBe(400);
  expect((await request(path, otherInput)).status).toBe(201);
  const created = await request(path, originalInput);
  expect(created.status).toBe(201);
  const original = (await created.json()).item;
  expect((await request(path, originalInput)).status).toBe(201);

  const queue = await request(path);
  expect(queue.headers.get("cache-control")).toBe("no-store");
  expect((await queue.json()).items).toMatchObject([
    { id: original.id, kind: "access", dueAt: new Date(Date.parse(originalInput.receivedAt) + 45 * day).toISOString(), overdue: true },
    { kind: "export", dueAt: new Date(Date.parse(otherInput.receivedAt) + 28 * day).toISOString(), overdue: false },
  ]);
  const appeal = { caseKey: crypto.randomUUID(), kind: "appeal", jurisdiction: "oregon", originalRequestId: original.id, receivedAt: daysAgo(1) };
  expect((await request(path, appeal)).status).toBe(409);

  const response = { id: original.id, decision: "denied", respondedAt: daysAgo(3), responseSummaryRef: "reply-42" };
  expect((await request(`${path}/respond`, { ...response, responseSummaryRef: "https://example.test/fixture" })).status).toBe(400);
  expect((await request(`${path}/respond`, response)).status).toBe(200);
  expect((await request(`${path}/respond`, { ...response, decision: "fulfilled" })).status).toBe(409);
  expect((await request(path, appeal)).status).toBe(201);
  expect((await (await request(path)).json()).items).toMatchObject([
    { kind: "export" }, { kind: "appeal", originalRequestId: original.id },
  ]);
  expect((await (await request(`${path}?includeResponded=true`)).json()).items[0]).toMatchObject({
    id: original.id, decision: "denied", respondedAt: response.respondedAt, responseSummaryRef: "reply-42", overdue: false,
  });
  const [audits] = await db.query<[{ action: string; actor_subject: string }[]]>(`
    SELECT action, actor_subject FROM ops_legal_billing_audit WHERE target = type::record($id) ORDER BY occurred_at;
  `, { id: original.id }).collect();
  expect(audits).toEqual([
    { action: "privacy.registered", actor_subject: "operator" },
    { action: "privacy.responded", actor_subject: "operator" },
  ]);
});

localTest("待认领只展示沙箱账单事实，认领原子写入分配与操作者审计", async () => {
  const workspace = await createWorkspace("claim_fixture");
  const billingAccount = new RecordId("billing_account", "claim_fixture");
  await db.query(`CREATE $billingAccount SET account_key = "claim-fixture", name = "测试计费账户",
    kind = "team", status = "active";`, { billingAccount }).collect();
  const persist = createPaddleEventStore(async () => db);
  for (const environment of ["sandbox", "production"] as const) {
    const event = parsePaddleEvent({
      event_id: `evt_${environment}_fixture`, notification_id: `ntf_${environment}_fixture`,
      event_type: "subscription.created", occurred_at: daysAgo(1),
      data: {
        id: "sub_claimfixture", status: "active", customer_id: "ctm_claimfixture", currency_code: "USD",
        custom_data: { plan_code: "business_usd_monthly", email: "hidden@example.test" },
        current_billing_period: { starts_at: daysAgo(2), ends_at: daysAgo(-28) },
        items: [{ quantity: 7, recurring: true, price: {
          id: "pri_fixture", type: "standard", custom_data: { plan_code: "team_usd_monthly" },
          billing_cycle: { interval: "month", frequency: 1 },
        } }],
      },
    });
    if (!event) throw new Error("invalid fixture subscription");
    await persist(environment, event);
  }

  const pending = "/paddle/pending-claims";
  overrideEnv({ PADDLE_ENVIRONMENT: "production", PADDLE_LIVE_AUTO_PROVISION: "off" });
  expect((await request(pending)).status).toBe(409);
  overrideEnv({ PADDLE_ENVIRONMENT: "sandbox" });
  expect((await request(pending, undefined, "other")).status).toBe(403);
  const list = await request(pending);
  expect(list.status).toBe(200);
  expect(await list.json()).toEqual({ items: [{
    subscriptionId: "sub_claimfixture", customerId: "ctm_claimfixture", planCode: "team_usd_monthly",
    seatQuantity: 7, status: "active", quotaState: "pending_claim",
  }], nextOffset: null });
  expect(await (await request("/paddle/claim-targets?kind=workspace&q=claim_fixture")).json()).toEqual({
    items: [{ id: String(workspace), key: "claim_fixture", name: "claim_fixture" }],
  });
  expect(await (await request("/paddle/claim-targets?kind=billing_account&q=claim-fixture")).json()).toEqual({
    items: [{ id: String(billingAccount), key: "claim-fixture", name: "测试计费账户" }],
  });

  const input = { subscriptionId: "sub_claimfixture", customerId: "ctm_claimfixture",
    workspaceId: String(workspace), billingAccountId: String(billingAccount), confirmed: true };
  expect((await request("/paddle/claims", { ...input, customerId: "ctm_wrong" })).status).toBe(409);
  await db.query(`DEFINE EVENT fixture_reject_audit ON TABLE ops_legal_billing_audit
    WHEN $after.action = "paddle.claimed" THEN { THROW "fixture audit failure"; };`).collect();
  try {
    expect((await request("/paddle/claims", input)).status).toBe(503);
    expect((await (await request(pending)).json()).items).toHaveLength(1);
  } finally {
    await db.query("REMOVE EVENT fixture_reject_audit ON TABLE ops_legal_billing_audit;").collect();
  }
  const claim = await request("/paddle/claims", input);
  expect(claim.status).toBe(200);
  expect(await claim.json()).toEqual({ result: "claimed" });
  expect((await request("/paddle/claims", input)).status).toBe(200);
  expect((await (await request(pending)).json()).items).toEqual([]);
  const [items, audits] = await db.query<[unknown[], unknown[]]>(`
    SELECT status, seat_quantity, plan_revision FROM quota_subscription_item WHERE workspace = $workspace;
    SELECT actor_subject, workspace, billing_account, result FROM ops_legal_billing_audit WHERE action = "paddle.claimed";
  `, { workspace }).collect();
  expect(items).toEqual([{ status: "active", seat_quantity: 7, plan_revision: new RecordId("quota_plan_revision", "max_v4") }]);
  expect(audits).toEqual([{ actor_subject: "operator", workspace, billing_account: billingAccount, result: "claimed" }]);
});

localTest("正式订阅首笔金额不符在运营队列复核，真人确认后沿用认领和审计", async () => {
  const workspace = await createWorkspace("live_review");
  const billingAccount = new RecordId("billing_account", "live_review");
  await db.query(`CREATE $billingAccount SET account_key = "live-review", name = "正式复核账户",
    kind = "team", status = "active";`, { billingAccount }).collect();
  const persist = createPaddleEventStore(async () => db, { liveAutoProvision: "on", alert: async () => {} });
  const subscriptionId = "sub_reviewfixture";
  const customerId = "ctm_reviewfixture";
  const transactionId = "txn_reviewfixture";
  const offer = {
    customer_id: customerId, currency_code: "USD", custom_data: { plan_code: "team_usd_monthly" },
    items: [{ quantity: 3, recurring: true, price: {
      id: "pri_reviewfixture", type: "standard", custom_data: { plan_code: "team_usd_monthly" },
      billing_cycle: { interval: "month", frequency: 1 }, unit_price: { amount: "4900", currency_code: "USD" }, tax_mode: "external",
    } }],
  };
  const subscription = parsePaddleEvent({
    event_id: "evt_reviewsub", notification_id: "ntf_reviewsub", event_type: "subscription.created", occurred_at: daysAgo(1),
    data: {
      ...offer, id: subscriptionId, transaction_id: transactionId, status: "active",
      current_billing_period: { starts_at: daysAgo(2), ends_at: daysAgo(-28) },
    },
  });
  const payment = parsePaddleEvent({
    event_id: "evt_reviewtxn", notification_id: "ntf_reviewtxn", event_type: "transaction.completed", occurred_at: daysAgo(1),
    data: {
      ...offer, id: transactionId, subscription_id: subscriptionId, status: "completed",
      details: { totals: { currency_code: "USD", subtotal: "14700", tax: "0", total: "14600", grand_total: "14600", discount: "100", credit: "0", balance: "0" } },
    },
  });
  if (!subscription || !payment) throw new Error("invalid fixture payment");
  await persist("production", subscription);
  await persist("production", payment);

  overrideEnv({ PADDLE_ENVIRONMENT: "production", PADDLE_LIVE_AUTO_PROVISION: "on" });
  const pending = "/paddle/pending-claims";
  expect(await (await request(pending)).json()).toEqual({ items: [{
    subscriptionId, customerId, planCode: "team_usd_monthly", seatQuantity: 3, status: "active",
    quotaState: "review_required", reviewReason: "amount_mismatch",
  }], nextOffset: null });
  const input = { subscriptionId, customerId, workspaceId: String(workspace), billingAccountId: String(billingAccount), confirmed: true };
  expect((await request("/paddle/claims", input, "agent")).status).toBe(403);
  expect(await (await request("/paddle/claims", input)).json()).toEqual({ result: "claimed" });
  expect(await (await request("/paddle/claims", input)).json()).toEqual({ result: "claimed" });
  expect((await (await request(pending)).json()).items).toEqual([]);
  const [items, actors, grantedAt] = await db.query<[unknown[], string[], DateTime | undefined]>(`
    SELECT seat_quantity, status FROM quota_subscription_item WHERE workspace = $workspace;
    SELECT VALUE actor_subject FROM ops_legal_billing_audit WHERE target = $subscription;
    SELECT VALUE paddle_live_granted_at FROM ONLY $billingAccount;
  `, { workspace, subscription: new RecordId("billing_subscription", ["production", subscriptionId]), billingAccount }).collect();
  expect(items).toEqual([{ seat_quantity: 3, status: "active" }]);
  expect(actors).toEqual(["operator"]);
  expect(grantedAt).toBeUndefined();
});
