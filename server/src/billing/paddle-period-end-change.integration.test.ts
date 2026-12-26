import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { DateTime, RecordId, StringRecordId, Surreal } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import { ensureSystemSchema } from "../db/system-schema";
import { createPaddleEventInbox, createPaddleEventStore, type PaddleEvent } from "./paddle-store";
import { createPaddleWebhookRoutes, PADDLE_WEBHOOK_PATH } from "../routes/paddle-webhook";
import { claimPaddlePurchase } from "./paddle-claim";
import {
  createPaddlePeriodEndChanges,
  periodEndChangeInFlight,
  runPaddlePeriodEndChangeSweep,
  schedulePaddlePeriodEndChange,
} from "./paddle-period-end-change";
import { recurringHostedPrices } from "./paddle-live-payment";
import { PaddleEventWorker } from "./paddle-event-worker";
import { createSandboxSubscriptionChanges } from "./paddle-subscription-change";
import type { PaddleFetcher } from "./paddle-api";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { runSandboxChargeAudit } from "./paddle-sandbox-charge-audit";
import { auditId, type ChargeReview } from "./paddle-sandbox-charge-audit-store";

const enabled = process.env.RUN_LOCAL_SURREALDB_TESTS === "1";
const localTest = test.skipIf(!enabled);
const namespace = `paddle_period_end_${crypto.randomUUID().replaceAll("-", "")}`;
const db = new Surreal();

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
  await db.use({ database: "_system" });
  await seedQuotaPlans({ namespace, getDbSession: async () => db });
  await seedPriceFixtures();
}, 45_000);

afterAll(async () => {
  if (!enabled) return;
  try {
    if (db.isConnected) await db.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`).collect();
  } finally {
    await db.close();
  }
});

const asDateTime = (date: Date) => new DateTime(date.toISOString());
const rowId = (subscriptionId: string) => new RecordId("paddle_period_end_change", subscriptionId);
const workspaceId = (key: string) => new StringRecordId(`workspace:${key}`);
const billingAccountId = (key: string) => new StringRecordId(`billing_account:${key}`);

type ChangeOptions = {
  subscriptionId: string;
  key: string;
  state?: "pending" | "executing" | "retryable" | "applied" | "canceled" | "failed" | "missed";
  attempts?: number;
  clock: Date;
  executeOffsetMs?: number;
  effectiveOffsetMs?: number;
  cancelOffsetMs?: number;
  nextAttemptOffsetMs?: number;
  lastAttemptOffsetMs?: number;
  targetSeats?: number;
  oldSeats?: number;
  oldPlan?: string;
  targetPlan?: string;
  oldPrice?: string;
  targetPrice?: string;
  updatedOffsetMs?: number;
  effectiveProjection?: boolean;
};

async function seedChange(options: ChangeOptions, system = db) {
  const effectiveAt = new Date(options.clock.getTime() + (options.effectiveOffsetMs ?? 24 * 60 * 60_000));
  const executeAt = new Date(options.clock.getTime() + (options.executeOffsetMs ?? -60_000));
  const cancelDeadlineAt = new Date(options.clock.getTime() + (options.cancelOffsetMs ?? 35 * 60_000));
  const lastAttemptAt = options.lastAttemptOffsetMs === undefined
    ? undefined : new Date(options.clock.getTime() + options.lastAttemptOffsetMs);
  const nextAttemptAt = options.nextAttemptOffsetMs === undefined
    ? undefined : new Date(options.clock.getTime() + options.nextAttemptOffsetMs);
  const updatedAt = options.updatedOffsetMs === undefined
    ? options.clock : new Date(options.clock.getTime() + options.updatedOffsetMs);
  const row = {
    subscription_id: options.subscriptionId,
    environment: "sandbox",
    workspace: workspaceId(options.key),
    subject: `subject:${options.key}`,
    customer_id: "ctm_ffffffffffffffffffffffffff",
    verified_email: "fixture@qa.maplayer.top",
    old_plan: options.oldPlan ?? "business_usd_monthly",
    old_price: options.oldPrice ?? "pri_" + "b".repeat(26),
    old_seats: options.oldSeats ?? 4,
    target_plan: options.targetPlan ?? "team_usd_monthly",
    target_price: options.targetPrice ?? "pri_" + "t".repeat(26),
    target_seats: options.targetSeats ?? 3,
    effective_at: asDateTime(effectiveAt),
    execute_at: asDateTime(executeAt),
    cancel_deadline_at: asDateTime(cancelDeadlineAt),
    requested_by: `subject:${options.key}`,
    state: options.state ?? "pending",
    attempts: options.attempts ?? 0,
    ...(nextAttemptAt ? { next_attempt_at: asDateTime(nextAttemptAt) } : {}),
    ...(lastAttemptAt ? { last_attempt_at: asDateTime(lastAttemptAt) } : {}),
    created_at: asDateTime(new Date(options.clock.getTime() - 10_000)),
    ...(options.effectiveProjection ? { effective_projection_at: asDateTime(effectiveAt) } : {}),
    change_history: [],
    updated_at: asDateTime(updatedAt),
  };
  await system.query(`CREATE $id CONTENT $row;`, { id: rowId(options.subscriptionId), row });
  return { ...row, id: rowId(options.subscriptionId), effectiveAt, executeAt, cancelDeadlineAt };
}

async function seedWorkspace(key: string, memberCount = 0, system = db) {
  const workspace = workspaceId(key);
  const billingAccount = billingAccountId(key);
  const database = `ws_${key.replaceAll("-", "_")}`;
  await system.query(`
    CREATE $workspace CONTENT {
      db_name: $database, owner_subject: $owner, slug: $key, name: $key, status: "active"
    };
    CREATE $billing CONTENT {
      account_key: $key, name: $key, kind: "personal", status: "active"
    };
  `, { workspace, billing: billingAccount, database, owner: `subject:${key}`, key });
  for (let index = 0; index < memberCount; index += 1) {
    const id = new StringRecordId(`user_workspace_index:${key}_member_${index}`);
    await system.query(`
      CREATE $id CONTENT {
        workspace: $workspace, subject: $subject, email: $email, db_name: $database,
        role: "participant", disabled_at: NONE
      };
    `, {
      id, workspace, database, subject: `member:${key}:${index}`,
      email: `${key}-member-${index}@qa.maplayer.top`,
    });
  }
  return { workspace, billingAccount, database };
}

const priceIds = {
  team_usd_monthly: "pri_" + "t".repeat(26),
  business_usd_monthly: "pri_" + "b".repeat(26),
} as const;

async function seedPriceFixtures(system = db) {
  await system.query(`
    UPSERT $business CONTENT { price_code: "business_usd_monthly", product_revision: product_plan_revision:hosted_business_v1 };
    UPSERT $team CONTENT { price_code: "team_usd_monthly", product_revision: product_plan_revision:hosted_team_v1 };
  `, {
    business: new RecordId("paddle_hosted_product_price", ["sandbox", priceIds.business_usd_monthly]),
    team: new RecordId("paddle_hosted_product_price", ["sandbox", priceIds.team_usd_monthly]),
  });
}

function providerSubscription(options: {
  subscriptionId: string;
  customerId?: string;
  planCode: keyof typeof priceIds;
  seats: number;
  clock: Date;
  status?: "active" | "past_due" | "paused" | "canceled" | "trialing";
  scheduledChange?: { action: "pause" | "cancel"; effective_at: string } | null;
}) {
  const catalog = recurringHostedPrices.find((item) => item.plan_code === options.planCode);
  if (!catalog?.billing_cycle) throw new Error(`missing catalog ${options.planCode}`);
  const starts = new Date(options.clock.getTime() - 60 * 60_000);
  const ends = new Date(options.clock.getTime() + 24 * 60 * 60_000);
  return {
    id: options.subscriptionId,
    status: options.status ?? "active",
    customer_id: options.customerId ?? "ctm_ffffffffffffffffffffffffff",
    collection_mode: "automatic",
    currency_code: "USD",
    updated_at: new Date(options.clock.getTime() - 10_000).toISOString(),
    next_billed_at: ends.toISOString(),
    scheduled_change: options.scheduledChange ?? null,
    current_billing_period: { starts_at: starts.toISOString(), ends_at: ends.toISOString() },
    items: [{
      quantity: options.seats,
      recurring: true,
      price: {
        id: priceIds[options.planCode],
        type: "standard",
        status: "active",
        tax_mode: catalog.tax_mode,
        unit_price: catalog.unit_price,
        custom_data: { plan_code: catalog.plan_code },
        billing_cycle: catalog.billing_cycle,
        quantity: catalog.quantity,
      },
    }],
  };
}

function providerFetcher(initial: ReturnType<typeof providerSubscription>, mode: "success" | "fail" | "permission_denied" = "success") {
  let current = initial;
  let patchCalls = 0;
  const fetcher: PaddleFetcher = async (url, init) => {
    if (url.pathname.endsWith(`/customers/${initial.customer_id}`)) {
      return Response.json({ data: { id: initial.customer_id, email: "fixture@qa.maplayer.top", status: "active" } });
    }
    if (!url.pathname.endsWith(`/subscriptions/${initial.id}`)) {
      return new Response("not found", { status: 404 });
    }
    if (init.method === "PATCH") {
      patchCalls += 1;
      if (mode === "permission_denied") {
        return new Response(JSON.stringify({ error: { code: "permission_denied" } }), {
          status: 403, headers: { "content-type": "application/json" },
        });
      }
      if (mode === "fail") return new Response("provider unavailable", { status: 503 });
      const body = JSON.parse(String(init.body)) as { items?: [{ price_id?: string; quantity?: number }] };
      const item = body.items?.[0];
      const targetPlan = item?.price_id === priceIds.team_usd_monthly ? "team_usd_monthly" : "business_usd_monthly";
      current = providerSubscription({
        subscriptionId: initial.id,
        customerId: initial.customer_id,
        planCode: targetPlan,
        seats: item?.quantity ?? 3,
        clock: initial.current_billing_period?.starts_at ? new Date(initial.current_billing_period.starts_at) : new Date(),
      });
      return Response.json({ data: current });
    }
    return Response.json({ data: current });
  };
  return { fetcher, patchCalls: () => patchCalls };
}

function mutableProviderFetcher(getCurrent: () => ReturnType<typeof providerSubscription>): PaddleFetcher {
  return async (url, init) => {
    const current = getCurrent();
    if (url.pathname.endsWith(`/customers/${current.customer_id}`)) {
      return Response.json({ data: { id: current.customer_id, email: "fixture@qa.maplayer.top", status: "active" } });
    }
    if (!url.pathname.endsWith(`/subscriptions/${current.id}`)) return new Response("not found", { status: 404 });
    if (init.method === "PATCH") throw new Error("unexpected Paddle write");
    return Response.json({ data: current });
  };
}

async function runSweep(
  now: () => Date,
  fetcher: PaddleFetcher,
  alert: (item: OpsAlert) => Promise<void> = async () => {},
) {
  return await runPaddlePeriodEndChangeSweep({
    config: { environment: "sandbox", apiKey: "pdl_sdbx_apikey_fixture" },
    getDb: async () => db,
    fetcher,
    now,
    alert,
  });
}


localTest("pending 预约读到新的 next_billed_at 后重算 effective/execute/cancel", async () => {
  const key = `next_billed_refresh_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date("2027-01-19T00:00:00.000Z");
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  let current = providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock });
  const row = await seedChange({
    subscriptionId, key, clock, executeOffsetMs: 22 * 60 * 60_000,
    effectiveOffsetMs: 24 * 60 * 60_000, cancelOffsetMs: 23 * 60 * 60_000 + 25 * 60_000,
  });
  const fetcher = mutableProviderFetcher(() => current);
  await runSweep(() => clock, fetcher);
  const changedAt = new Date(clock.getTime() + 6 * 60 * 60_000);
  current = {
    ...current,
    updated_at: new Date(clock.getTime() + 1_000).toISOString(),
    next_billed_at: changedAt.toISOString(),
    current_billing_period: { ...current.current_billing_period, ends_at: changedAt.toISOString() },
  };
  await runSweep(() => clock, fetcher);
  const [stored] = await db.query<[{
    state?: string; effective_at?: DateTime; execute_at?: DateTime; cancel_deadline_at?: DateTime;
  } | undefined]>("SELECT state, effective_at, execute_at, cancel_deadline_at FROM ONLY $id;", { id: row.id }).collect();
  expect(stored?.state).toBe("pending");
  expect(stored?.effective_at?.toDate().getTime()).toBe(changedAt.getTime());
  expect(stored?.execute_at?.toDate().getTime()).toBe(changedAt.getTime() - 2 * 60 * 60_000);
  expect(stored?.cancel_deadline_at?.toDate().getTime()).toBe(changedAt.getTime() - 35 * 60_000);
});

localTest("pending 预约读到来不及安全执行的 next_billed_at 标记 missed 并告警", async () => {
  const key = `next_billed_too_soon_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date("2027-01-19T00:00:00.000Z");
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  let current = providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock });
  const row = await seedChange({
    subscriptionId, key, clock, executeOffsetMs: 22 * 60 * 60_000,
    effectiveOffsetMs: 24 * 60 * 60_000, cancelOffsetMs: 23 * 60 * 60_000 + 25 * 60_000,
  });
  const alerts: OpsAlert[] = [];
  const changedAt = new Date(clock.getTime() + 32 * 60_000);
  current = {
    ...current,
    updated_at: new Date(clock.getTime() + 1_000).toISOString(),
    next_billed_at: changedAt.toISOString(),
    current_billing_period: { ...current.current_billing_period, ends_at: changedAt.toISOString() },
  };
  await runSweep(() => clock, mutableProviderFetcher(() => current), async (alert) => { alerts.push(alert); });
  const [stored] = await db.query<[{
    state?: string; last_error?: string;
  } | undefined]>("SELECT state, last_error FROM ONLY $id;", { id: row.id }).collect();
  expect(stored).toMatchObject({ state: "missed", last_error: "execution-window-missed" });
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.key).toContain("execution-window-missed");
});

localTest("executing 或 applied 预约不因新的 next_billed_at 重算时间", async () => {
  const clock = new Date("2027-01-19T00:00:00.000Z");
  const rows: Array<{ id: RecordId; state: string; effectiveAt: Date; executeAt: Date; cancelDeadlineAt: Date }> = [];
  for (const state of ["executing", "applied"] as const) {
    const key = `next_billed_immutable_${state}_${crypto.randomUUID().slice(0, 8)}`;
    await seedWorkspace(key);
    const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
    const row = await seedChange({
      subscriptionId, key, clock, state, executeOffsetMs: 22 * 60 * 60_000,
      effectiveOffsetMs: 24 * 60 * 60_000, cancelOffsetMs: 23 * 60 * 60_000 + 25 * 60_000,
    });
    rows.push({ id: row.id, state, effectiveAt: row.effectiveAt, executeAt: row.executeAt, cancelDeadlineAt: row.cancelDeadlineAt });
  }
  const fetcher: PaddleFetcher = async () => { throw new Error("provider must not be called for executing/applied rows"); };
  await runSweep(() => clock, fetcher);
  for (const row of rows) {
    const [stored] = await db.query<[{
      state?: string; effective_at?: DateTime; execute_at?: DateTime; cancel_deadline_at?: DateTime;
    } | undefined]>("SELECT state, effective_at, execute_at, cancel_deadline_at FROM ONLY $id;", { id: row.id }).collect();
    expect(stored?.state).toBe(row.state);
    expect(stored?.effective_at?.toDate().getTime()).toBe(row.effectiveAt.getTime());
    expect(stored?.execute_at?.toDate().getTime()).toBe(row.executeAt.getTime());
    expect(stored?.cancel_deadline_at?.toDate().getTime()).toBe(row.cancelDeadlineAt.getTime());
  }
});

localTest("重复或乱序 webhook 不会把期末预约时间回滚", async () => {
  const key = `next_billed_webhook_order_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date("2027-01-19T00:00:00.000Z");
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const initial = providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock });
  const changedAt = new Date(clock.getTime() + 6 * 60 * 60_000);
  const newer = {
    ...initial,
    updated_at: new Date(clock.getTime() + 1_000).toISOString(),
    next_billed_at: changedAt.toISOString(),
    current_billing_period: { ...initial.current_billing_period, ends_at: changedAt.toISOString() },
  };
  const eventStore = createPaddleEventStore(async () => db, { alert: async () => {} });
  const event = (eventId: string, occurredAt: Date, data: Record<string, unknown>) => ({
    event: {
      event_id: eventId, event_type: "subscription.updated",
      occurred_at: asDateTime(occurredAt), notification_id: `ntf_${eventId}`, data,
    },
    state: { kind: "subscription", data },
  }) as unknown as PaddleEvent;
  await eventStore("sandbox", event("evt_next_new", new Date(clock.getTime() + 1_000), newer));
  await eventStore("sandbox", event("evt_next_new", new Date(clock.getTime() + 1_000), newer));
  await eventStore("sandbox", event("evt_next_old", new Date(clock.getTime() - 1_000), initial));
  const [snapshot] = await db.query<[{
    current_period_end?: DateTime; occurred_at?: DateTime;
  } | undefined]>(
    "SELECT current_period_end, occurred_at FROM ONLY $id;",
    { id: new RecordId("billing_subscription", ["sandbox", subscriptionId]) },
  ).collect();
  expect(snapshot?.current_period_end?.toDate().getTime()).toBe(changedAt.getTime());
  const row = await seedChange({
    subscriptionId, key, clock, executeOffsetMs: 22 * 60 * 60_000,
    effectiveOffsetMs: 24 * 60 * 60_000, cancelOffsetMs: 23 * 60 * 60_000 + 25 * 60_000,
  });
  await runSweep(() => clock, mutableProviderFetcher(() => newer));
  const [stored] = await db.query<[{
    effective_at?: DateTime; execute_at?: DateTime; cancel_deadline_at?: DateTime;
  } | undefined]>("SELECT effective_at, execute_at, cancel_deadline_at FROM ONLY $id;", { id: row.id }).collect();
  expect(stored?.effective_at?.toDate().getTime()).toBe(changedAt.getTime());
  expect(stored?.execute_at?.toDate().getTime()).toBe(changedAt.getTime() - 2 * 60 * 60_000);
  expect(stored?.cancel_deadline_at?.toDate().getTime()).toBe(changedAt.getTime() - 35 * 60 * 1_000);
});

localTest("期末提前到达的套餐/席位 webhook 不提前切权益，但取消标记必须保留", async () => {
  const key = `early_webhook_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date();
  const ids = await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const businessId = priceIds.business_usd_monthly;
  const teamId = priceIds.team_usd_monthly;
  const initial = providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock });
  const eventStore = createPaddleEventStore(async () => db, { alert: async () => {} });
  const event = (occurredAt: Date, data: Record<string, unknown>) => ({
    event: {
      event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.updated",
      occurred_at: asDateTime(occurredAt), notification_id: `ntf_${crypto.randomUUID()}`, data,
    },
    state: { kind: "subscription", data },
  }) as unknown as PaddleEvent;
  await eventStore("sandbox", event( new Date(clock.getTime() - 5_000), initial as unknown as Record<string, unknown>));
  const target = await claimPaddlePurchase(db, "sandbox", {
    customerId: initial.customer_id,
    workspace: ids.workspace,
    billingAccount: ids.billingAccount,
    actorSubject: `subject:${key}`,
    subscriptionId,
  });
  expect(target).toBe("claimed");
  const pending = await seedChange({ subscriptionId, key, clock, oldPlan: "business_usd_monthly", targetPlan: "team_usd_monthly", oldPrice: businessId, targetPrice: teamId });
  const early = providerSubscription({
    subscriptionId, planCode: "team_usd_monthly", seats: 4, clock,
    scheduledChange: { action: "cancel", effective_at: pending.effectiveAt.toISOString() },
  });
  await eventStore("sandbox", event(new Date(clock.getTime() + 1_000), early as unknown as Record<string, unknown>));
  const [source, itemPlan] = await db.query<[
    { cancel_at_period_end?: boolean; cancel_at?: DateTime } | undefined,
    string | undefined,
  ]>(`
    SELECT cancel_at_period_end, cancel_at FROM ONLY quota_subscription
      WHERE source = "provider" AND provider_subscription_id = $subscriptionId;
    SELECT VALUE product_plan_revision.plan.plan_key FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { subscriptionId, workspace: ids.workspace }).collect();
  expect(source).toMatchObject({ cancel_at_period_end: true, cancel_at: expect.any(DateTime) });
  expect(itemPlan).toBe("hosted_business");
});

localTest("连续三次 provider 失败达到上限并告警，首次失败不因 NaN 中断 sweep", async () => {
  const key = `retry_${crypto.randomUUID().slice(0, 8)}`;
  const clock0 = new Date();
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const row = await seedChange({ subscriptionId, key, clock: clock0, executeOffsetMs: -60_000 });
  const alerts: OpsAlert[] = [];
  const allAlerts: OpsAlert[] = [];
  const collectAlert = async (alert: OpsAlert) => {
    allAlerts.push(alert);
    if (alert.key.includes(subscriptionId)) alerts.push(alert);
  };
  const provider = providerFetcher(providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock: clock0 }), "permission_denied");
  let now = clock0;
  await runSweep(() => now, provider.fetcher, collectAlert);
  now = new Date(clock0.getTime() + 61_000);
  await runSweep(() => now, provider.fetcher, collectAlert);
  now = new Date(clock0.getTime() + 361_000);
  await runSweep(() => now, provider.fetcher, collectAlert);
  const [stored] = await db.query<[{ state: string; attempts: number; last_error?: string } | undefined]>(
    "SELECT state, attempts, last_error FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(stored).toMatchObject({ state: "failed", attempts: 3 });
  expect(stored?.last_error).toBeTruthy();
  expect(allAlerts.length).toBeGreaterThanOrEqual(alerts.length);
  expect(alerts).toHaveLength(1);
});

localTest("进程重启后回收 stale executing，读回 provider 已应用状态并标记 applied", async () => {
  const key = `executing_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date();
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const provider = providerFetcher(providerSubscription({ subscriptionId, planCode: "team_usd_monthly", seats: 3, clock }));
  const row = await seedChange({
    subscriptionId, key, clock, state: "executing", attempts: 1,
    lastAttemptOffsetMs: -11 * 60_000, updatedOffsetMs: -11 * 60_000,
  });
  const connection = new Surreal();
  await connection.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
    authentication: {
      username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
      password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
    },
  });
  await connection.use({ namespace });
  await connection.use({ database: "_system" });
  try {
    const result = await runPaddlePeriodEndChangeSweep({
      config: { environment: "sandbox", apiKey: "pdl_sdbx_apikey_fixture" },
      getDb: async () => connection,
      fetcher: provider.fetcher,
      now: () => clock,
    });
    expect(result.applied).toBe(1);
    const [after] = await connection.query<[{ state: string; attempts: number } | undefined]>(
      "SELECT state, attempts FROM ONLY $id;", { id: row.id },
    ).collect();
    expect(after).toMatchObject({ state: "applied", attempts: 1 });
  } finally {
    await connection.close();
  }
});

localTest("未超时 executing 不会被重启回收", async () => {
  const key = `executing_fresh_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date();
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const row = await seedChange({
    subscriptionId, key, clock, state: "executing", attempts: 1,
    lastAttemptOffsetMs: -11 * 60_000,
  });
  const provider = providerFetcher(providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock }));
  await runSweep(() => clock, provider.fetcher);
  const [stored] = await db.query<[{ state: string; attempts: number } | undefined]>(
    "SELECT state, attempts FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(stored).toMatchObject({ state: "executing", attempts: 1 });
  expect(provider.patchCalls()).toBe(0);
});

localTest("executing 期间再次预约被拒绝并保持 executing", async () => {
  const key = `executing_schedule_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date();
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const row = await seedChange({ subscriptionId, key, clock, state: "executing", attempts: 1, lastAttemptOffsetMs: -60_000 });
  const replacement = {
    id: undefined,
    subscription_id: subscriptionId,
    environment: "sandbox" as const,
    workspace: workspaceId(key),
    subject: `subject:${key}`,
    customer_id: "ctm_ffffffffffffffffffffffffff",
    verified_email: `${key}@qa.maplayer.top`,
    old_plan: "business_usd_monthly",
    old_price: priceIds.business_usd_monthly,
    old_seats: 4,
    target_plan: "team_usd_monthly",
    target_price: priceIds.team_usd_monthly,
    target_seats: 3,
    effective_at: asDateTime(new Date(clock.getTime() + 24 * 60 * 60_000)),
    execute_at: asDateTime(new Date(clock.getTime() - 60_000)),
    cancel_deadline_at: asDateTime(new Date(clock.getTime() + 35 * 60_000)),
    requested_by: `subject:${key}`,
  };
  let returned: boolean | undefined;
  try {
    returned = await schedulePaddlePeriodEndChange(db, replacement);
  } catch {
    // A conflict response is also an acceptable failure-closed result.
  }
  expect(returned).not.toBe(true);
  const [state] = await db.query<[{ state: string; attempts: number } | undefined]>(
    "SELECT state, attempts FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(state).toMatchObject({ state: "executing", attempts: 1 });
});

localTest("执行前重新核对成员数，目标席位不足时不调用 Paddle 并告警", async () => {
  const key = `members_over_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date();
  await seedWorkspace(key, 4);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const provider = providerFetcher(providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock }));
  const row = await seedChange({ subscriptionId, key, clock, targetSeats: 3 });
  const alerts: OpsAlert[] = [];
  const result = await runSweep(() => clock, provider.fetcher, async (alert) => { alerts.push(alert); });
  expect(result.applied).toBe(0);
  expect(provider.patchCalls()).toBe(0);
  expect(alerts.length).toBeGreaterThanOrEqual(1);
  const [state] = await db.query<[{ state?: string } | undefined]>(
    "SELECT state FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(state?.state).not.toBe("applied");
});


localTest("applied 到期后没有新 webhook 也会补投影，重复 sweep 不重复改权益", async () => {
  const key = `due_projection_${crypto.randomUUID().slice(0, 8)}`;
  const clock0 = new Date();
  const ids = await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const eventStore = createPaddleEventStore(async () => db, { alert: async () => {} });
  const event = (occurredAt: Date, data: Record<string, unknown>) => ({
    event: {
      event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.updated",
      occurred_at: asDateTime(occurredAt), notification_id: `ntf_${crypto.randomUUID()}`, data,
    },
    state: { kind: "subscription", data },
  }) as unknown as PaddleEvent;
  const initial = providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock: clock0 });
  await eventStore("sandbox", event(new Date(clock0.getTime() - 5_000), initial as unknown as Record<string, unknown>));
  expect(await claimPaddlePurchase(db, "sandbox", {
    customerId: initial.customer_id,
    workspace: ids.workspace,
    billingAccount: ids.billingAccount,
    actorSubject: `subject:${key}`,
    subscriptionId,
  })).toBe("claimed");
  const row = await seedChange({
    subscriptionId, key, clock: clock0, state: "applied", effectiveOffsetMs: 3_000,
    oldPlan: "business_usd_monthly", targetPlan: "team_usd_monthly",
    oldPrice: priceIds.business_usd_monthly, targetPrice: priceIds.team_usd_monthly,
  });
  const earlyTarget = providerSubscription({ subscriptionId, planCode: "team_usd_monthly", seats: 4, clock: clock0 });
  await eventStore("sandbox", event(new Date(clock0.getTime() + 1_000), earlyTarget as unknown as Record<string, unknown>));
  const [beforeState] = await db.query<[{ state?: string; effective_projection_at?: DateTime } | undefined]>(
    "SELECT state, effective_projection_at FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(beforeState?.state).toBe("applied");
  expect(periodEndChangeInFlight(beforeState ?? {})).toBe(true);
  const [before] = await db.query<[{ plan?: string; seats?: number; revision?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity, revision: revision } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  expect(before).toMatchObject({ plan: "hosted_business", seats: 4 });
  const provider = providerFetcher(earlyTarget).fetcher;
  const alerts: OpsAlert[] = [];
  const collectAlert = async (item: OpsAlert) => { alerts.push(item); };
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  const afterEffective = new Date();
  await runSweep(() => afterEffective, provider, collectAlert);
  const [projected] = await db.query<[{ plan?: string; seats?: number; revision?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity, revision: revision } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  expect(projected).toMatchObject({ plan: "hosted_team", seats: 3 });
  const firstRevision = projected?.revision;
  const [marker] = await db.query<[DateTime[]]>(
    "SELECT VALUE effective_projection_at FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(marker).toBeInstanceOf(DateTime);
  const [afterState] = await db.query<[{ state?: string; effective_projection_at?: DateTime } | undefined]>(
    "SELECT state, effective_projection_at FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(afterState?.state).toBe("applied");
  expect(periodEndChangeInFlight(afterState ?? {})).toBe(false);
  const firstAlertCount = alerts.length;
  await runSweep(() => afterEffective, provider, collectAlert);
  expect(alerts).toHaveLength(firstAlertCount);
  expect(alerts).toHaveLength(0);
  const [repeat] = await db.query<[{ plan?: string; seats?: number; revision?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity, revision: revision } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  expect(repeat).toMatchObject({ plan: "hosted_team", seats: 3, revision: firstRevision });
});

localTest("首轮期末变更生效后，下一账期仍可预约新的席位调整", async () => {
  const key = `next_cycle_${crypto.randomUUID().slice(0, 8)}`;
  const clock = new Date();
  await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  await seedChange({
    subscriptionId, key, clock, state: "applied", effectiveOffsetMs: -60_000,
    oldPlan: "team_usd_monthly", targetPlan: "team_usd_monthly",
    oldPrice: priceIds.team_usd_monthly, targetPrice: priceIds.team_usd_monthly,
    oldSeats: 4, targetSeats: 3, effectiveProjection: true,
  });
  const nextEffective = new Date(clock.getTime() + 24 * 60 * 60_000);
  const scheduled = await schedulePaddlePeriodEndChange(db, {
    subscription_id: subscriptionId,
    environment: "sandbox",
    workspace: workspaceId(key),
    subject: `subject:${key}`,
    customer_id: "ctm_ffffffffffffffffffffffffff",
    verified_email: "fixture@qa.maplayer.top",
    old_plan: "team_usd_monthly",
    old_price: priceIds.team_usd_monthly,
    old_seats: 3,
    target_plan: "team_usd_monthly",
    target_price: priceIds.team_usd_monthly,
    target_seats: 3,
    effective_at: asDateTime(nextEffective),
    execute_at: asDateTime(new Date(clock.getTime() + 22 * 60 * 60_000)),
    cancel_deadline_at: asDateTime(new Date(nextEffective.getTime() - 35 * 60_000)),
    requested_by: `subject:${key}`,
  });
  expect(scheduled).toBe(true);
  const [row] = await db.query<[{ state: string; target_seats: number } | undefined]>(
    "SELECT state, target_seats FROM ONLY $id;", { id: rowId(subscriptionId) },
  ).collect();
  expect(row).toMatchObject({ state: "pending", target_seats: 3 });
});

localTest("第三次 PATCH 超时且读回失败时，提前到达的目标 webhook 仍不能提前切权益", async () => {
  const key = `unknown_third_${crypto.randomUUID().slice(0, 8)}`;
  const clock0 = new Date();
  const ids = await seedWorkspace(key);
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const eventStore = createPaddleEventStore(async () => db, { alert: async () => {} });
  const event = (occurredAt: Date, data: Record<string, unknown>) => ({
    event: {
      event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.updated",
      occurred_at: asDateTime(occurredAt), notification_id: `ntf_${crypto.randomUUID()}`, data,
    },
    state: { kind: "subscription", data },
  }) as unknown as PaddleEvent;
  const initial = providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock: clock0 });
  await eventStore("sandbox", event(new Date(clock0.getTime() - 5_000), initial as unknown as Record<string, unknown>));
  expect(await claimPaddlePurchase(db, "sandbox", {
    customerId: initial.customer_id,
    workspace: ids.workspace,
    billingAccount: ids.billingAccount,
    actorSubject: `subject:${key}`,
    subscriptionId,
  })).toBe("claimed");
  const row = await seedChange({
    subscriptionId, key, clock: clock0, attempts: 2,
    oldPlan: "business_usd_monthly", targetPlan: "team_usd_monthly",
    oldPrice: priceIds.business_usd_monthly, targetPrice: priceIds.team_usd_monthly,
  });
  const earlyTarget = providerSubscription({ subscriptionId, planCode: "team_usd_monthly", seats: 4, clock: clock0 });
  await eventStore("sandbox", event(new Date(clock0.getTime() + 1_000), earlyTarget as unknown as Record<string, unknown>));
  const [before] = await db.query<[{ plan?: string; seats?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  expect(before).toMatchObject({ plan: "hosted_business", seats: 4 });
  let patchCalls = 0;
  const failingFetcher: PaddleFetcher = async (url, init) => {
    if (url.pathname.endsWith(`/customers/${initial.customer_id}`)) {
      return Response.json({ data: { id: initial.customer_id, email: "fixture@qa.maplayer.top", status: "active" } });
    }
    if (!url.pathname.endsWith(`/subscriptions/${initial.id}`)) return new Response("not found", { status: 404 });
    if (init.method === "PATCH") {
      patchCalls += 1;
      return new Response("provider timeout", { status: 504 });
    }
    if (patchCalls > 0) throw new Error("provider readback timeout");
    return Response.json({ data: initial });
  };
  const alerts: OpsAlert[] = [];
  await runSweep(() => new Date(clock0.getTime() + 500), failingFetcher, async (alert) => { alerts.push(alert); });
  expect(patchCalls).toBe(1);
  const [after] = await db.query<[{ state: string; attempts: number } | undefined]>(
    "SELECT state, attempts FROM ONLY $id;", { id: row.id },
  ).collect();
  // An unknown provider result is not safe to mark failed/applied. Keep the row
  // executing so the stale-recovery path can re-read the provider before deciding.
  expect(after).toMatchObject({ state: "executing" });
  const [unchanged] = await db.query<[{ plan?: string; seats?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  expect(unchanged).toMatchObject({ plan: "hosted_business", seats: 4 });

  // The provider target was observed before effective_at, so the fallback
  // projection may switch only once the application-owned effective time arrives.
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  await runSweep(() => new Date(), failingFetcher);
  const [afterEffective] = await db.query<[{ plan?: string; seats?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  // A failed readback leaves the result unknown: do not project or claim the target.
  expect(afterEffective).toMatchObject({ plan: "hosted_business", seats: 4 });
});
localTest("quota item 被其他授权来源取代时，期末行只收尾为 canceled，第二次 sweep 不再处理或告警", async () => {
  const key = `superseded_owner_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  const row = await seedChange({
    subscriptionId: fixture.initial.id,
    key,
    clock: fixture.clock,
    state: "applied",
    effectiveOffsetMs: -60_000,
    oldPlan: "business_usd_monthly",
    targetPlan: "team_usd_monthly",
    oldPrice: priceIds.business_usd_monthly,
    targetPrice: priceIds.team_usd_monthly,
    oldSeats: 4,
    targetSeats: 3,
  });
  const replacement = new RecordId("quota_subscription", ["manual", key]);
  await db.query(`
    CREATE $replacement CONTENT {
      billing_account: $account, source: "manual", status: "active",
      revision: 1, provider: "manual", provider_customer_id: NONE,
      provider_subscription_id: NONE, correlation_id: $correlation
    };
    UPDATE quota_subscription_item SET subscription = $replacement
      WHERE active_workspace = $workspace AND status = "active";
  `, {
    replacement,
    account: fixture.ids.billingAccount,
    workspace: fixture.ids.workspace,
    correlation: `manual:${key}`,
  }).collect();

  const alerts: OpsAlert[] = [];
  const alert = async (item: OpsAlert) => { alerts.push(item); };
  const ownAlerts = () => alerts.filter((item) => item.key.includes(row.subscription_id));
  const provider = providerFetcher(providerSubscription({
    subscriptionId: fixture.initial.id,
    customerId: fixture.initial.customer_id,
    planCode: "business_usd_monthly",
    seats: 4,
    clock: fixture.clock,
  }));
  const first = await runSweep(() => new Date(), provider.fetcher, alert);
  const [closed] = await db.query<[{ state?: string; last_error?: string } | undefined]>(
    "SELECT state, last_error FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(first.applied).toBe(0);
  expect(closed).toMatchObject({ state: "canceled", last_error: "provider-entitlement-superseded" });
  expect(ownAlerts()).toHaveLength(0);

  const second = await runSweep(() => new Date(), provider.fetcher, alert);
  expect(second).toMatchObject({ scanned: 0, applied: 0, failed: 0, missed: 0 });
  expect(ownAlerts()).toHaveLength(0);
});

localTest("不同管理员 subject 和同 subject 错邮箱都不能越权操作沙盒订阅", async () => {
  const key = `scope_subject_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  const otherSubject = `subject:other_${key}`;
  const otherEmail = `other_${key}@qa.maplayer.top`;
  await db.query(`
    CREATE $index CONTENT {
      workspace: $workspace, subject: $subject, email: $email, db_name: $database,
      role: "admin", disabled_at: NONE
    };
  `, {
    index: new StringRecordId(`user_workspace_index:${key}_other`),
    workspace: fixture.ids.workspace,
    subject: otherSubject,
    email: otherEmail,
    database: fixture.ids.database,
  }).collect();
  await fixture.workspaceSession.query(
    "CREATE user CONTENT { subject: $subject, kind: \"human\", is_admin: true, disabled_at: NONE };",
    { subject: otherSubject },
  ).collect();

  let providerCalls = 0;
  const fetcher: PaddleFetcher = async () => {
    providerCalls += 1;
    throw new Error("provider must not be called after scope denial");
  };
  const signal = new AbortController().signal;
  const baseConfig = {
    PADDLE_ENVIRONMENT: "sandbox" as const,
    PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
    TEST_KIT_PROTECTED_EMAILS: [] as string[],
  };
  const otherService = createSandboxSubscriptionChanges({
    config: { ...baseConfig, PADDLE_SANDBOX_CHANGE_QA_SCOPE: `${otherSubject}:${key}` },
    fetcher,
    getDb: async (database: string) => database === fixture.ids.database
      ? fixture.workspaceSession
      : db,
  });
  await expect(otherService.preview(
    key,
    { subject: otherSubject, email: otherEmail, raw: { email_verified: true }, rawToken: "fixture" },
    { kind: "seats", seats: 5 },
    signal,
  )).rejects.toMatchObject({ status: 403, code: "paddle-change-forbidden" });

  const wrongEmailService = createSandboxSubscriptionChanges({
    config: { ...baseConfig, PADDLE_SANDBOX_CHANGE_QA_SCOPE: `${fixture.subject}:${key}` },
    fetcher,
    getDb: async (database: string) => database === fixture.ids.database
      ? fixture.workspaceSession
      : db,
  });
  await expect(wrongEmailService.preview(
    key,
    { subject: fixture.subject, email: `spoofed_${key}@qa.maplayer.top`, raw: { email_verified: true }, rawToken: "fixture" },
    { kind: "seats", seats: 5 },
    signal,
  )).rejects.toMatchObject({ status: 403, code: "paddle-change-forbidden" });
  expect(providerCalls).toBe(0);
});

// Quality-gate marker: real-fork coverage is opt-in via RUN_LOCAL_SURREALDB_TESTS=1.


async function seedScopedBillingFixture(key: string, planCode: keyof typeof priceIds = "business_usd_monthly", seats = 4) {
  const ids = await seedWorkspace(key);
  const subject = `subject:${key}`;
  const email = `${key}@qa.maplayer.top`;
  const origin = `test-kit:${key}`;
  const expiresAt = new Date(Date.now() + 24 * 60 * 60_000);
  await db.query(`
    UPDATE $workspace MERGE { owner_subject: $subject, test_origin: $origin, test_expires_at: $expires };
    CREATE $testSubject CONTENT { subject: $subject, email: $email, origin: $origin, expires_at: $expires };
    CREATE $index CONTENT {
      workspace: $workspace, subject: $subject, email: $email, db_name: $database,
      role: "admin", disabled_at: NONE
    };
    CREATE $member CONTENT {
      billing_account: $billing, subject: $subject, role: "owner", status: "active"
    };
  `, {
    workspace: ids.workspace,
    subject,
    origin,
    expires: asDateTime(expiresAt),
    testSubject: new RecordId("test_subject", subject),
    index: new StringRecordId(`user_workspace_index:${key}_owner`),
    member: new StringRecordId(`billing_account_member:${key}_owner`),
    billing: ids.billingAccount,
    database: ids.database,
    email,
  }).collect();
  const workspaceSession = await db.forkSession();
  await workspaceSession.use({ namespace, database: ids.database });
  await workspaceSession.query(
    `CREATE user CONTENT { subject: $subject, kind: "human", is_admin: true, disabled_at: NONE };`,
    { subject },
  ).collect();
  const clock = new Date();
  // Each scoped fixture gets a unique customer so workspacePortalCustomer's
  // customer-wide isolation check cannot see another test's subscription.
  const customerId = `ctm_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const initial = providerSubscription({ customerId, subscriptionId: `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`, planCode, seats, clock });
  const eventStore = createPaddleEventStore(async () => db, { alert: async () => {} });
  const initialEvent = {
    event: {
      event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.updated",
      occurred_at: asDateTime(new Date(clock.getTime() - 5_000)),
      notification_id: `ntf_${crypto.randomUUID()}`, data: initial,
    },
    state: { kind: "subscription", data: initial },
  } as unknown as PaddleEvent;
  await eventStore("sandbox", initialEvent);
  expect(await claimPaddlePurchase(db, "sandbox", {
    customerId: initial.customer_id,
    workspace: ids.workspace,
    billingAccount: ids.billingAccount,
    actorSubject: subject,
    subscriptionId: initial.id,
  })).toBe("claimed");
  // Keep the scoped test fixture explicit about the same claim fields the portal
  // authorization reads. This is fixture setup only; production claim code is
  // exercised by the call above.
  const billing = new RecordId("billing_subscription", ["sandbox", initial.id]);
  const quota = new RecordId("quota_subscription", ["paddle", "sandbox", initial.id]);
  await db.query(`
    UPDATE $billing MERGE {
      customer_id: $customer,
      quota_claim: { workspace: $workspace, billing_account: $billingAccount, customer_id: $customer, claimed_by_subject: $subject },
      status: "active", hosted_price_code: $plan, hosted_price_id: $price, seat_quantity: $seats, latest_event_id: $eventId
    };
    UPDATE $quota MERGE {
      billing_account: $billingAccount, status: "active", provider: "paddle:sandbox",
      provider_customer_id: $customer, provider_subscription_id: $subscription
    };
  `, {
    billing, quota, workspace: ids.workspace, billingAccount: ids.billingAccount, customer: initial.customer_id,
    subject, plan: planCode, price: priceIds[planCode], seats, eventId: initialEvent.event.event_id, subscription: initial.id,
  }).collect();
  const [itemRows] = await db.query<[RecordId[]]>(`
    SELECT VALUE id FROM quota_subscription_item
      WHERE active_workspace = $workspace LIMIT 1;
  `, { workspace: ids.workspace }).collect();
  const itemId = itemRows?.[0];
  if (!itemId) throw new Error("period-end fixture missing quota_subscription_item");
  await db.query(`
    UPDATE $item MERGE {
      subscription: $quota, workspace: $workspace,
      plan_revision: $planRevision, product_plan_revision: $productRevision,
      status: "active", revision: 1, seat_quantity: $seats,
      effective_from: $effectiveFrom, effective_until: $effectiveUntil
    };
  `, {
    item: itemId, quota, workspace: ids.workspace,
    planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
    productRevision: new RecordId("product_plan_revision", planCode === "business_usd_monthly" ? "hosted_business_v1" : "hosted_team_v1"),
    seats, effectiveFrom: asDateTime(new Date(initial.current_billing_period.starts_at)),
    effectiveUntil: asDateTime(new Date(initial.current_billing_period.ends_at)),
  }).collect();
  return { ids, subject, email, origin, expiresAt, clock, initial, eventStore, workspaceSession };
}

async function drainPaddleEvents(alert: (item: OpsAlert) => Promise<void> = async () => {}) {
  const worker = new PaddleEventWorker({ getDb: async () => db, alert });
  for (let count = 0; count < 24; count += 1) {
    if (await worker.runOnce() === "idle") break;
  }
}


async function setupSeatChangeGuardFixture(key: string, confirmedMinor = "76") {
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  const user = { subject: fixture.subject, email: fixture.email, raw: { email_verified: true }, rawToken: "fixture" };
  const config = {
    PADDLE_ENVIRONMENT: "sandbox" as const,
    PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
    PADDLE_SANDBOX_CHANGE_QA_SCOPE: `${fixture.subject}:${key}`,
    TEST_KIT_PROTECTED_EMAILS: [] as string[],
  };
  const getDb = async (database: string) => database === fixture.ids.database ? fixture.workspaceSession : db;
  const signal = new AbortController().signal;
  let current = fixture.initial;
  let patchCalls = 0;
  let writeGate: (() => Promise<void>) | undefined;
  let immediateReadGate: (() => Promise<void>) | undefined;
  let periodEndReadGate: (() => Promise<void>) | undefined;
  const gateway: PaddleFetcher = async (url, init) => {
    if (url.pathname.startsWith("/customers/")) {
      return Response.json({ data: { id: fixture.initial.customer_id, email: fixture.email, status: "active" } });
    }
    if (url.pathname.startsWith("/prices/")) return Response.json({ data: fixture.initial.items[0]!.price });
    if (init.method === "GET") return Response.json({ data: current });
    const { items } = JSON.parse(String(init.body));
    const target = { ...current, items: [{ ...current.items[0]!, quantity: items[0].quantity }] };
    if (url.pathname.endsWith("/preview")) return Response.json({ data: {
      ...target, id: undefined,
      immediate_transaction: { details: { totals: { currency_code: "USD", grand_total: confirmedMinor, credit_to_balance: "0" } } },
      next_transaction: { details: { totals: { currency_code: "USD", grand_total: "30000", credit_to_balance: "0" } } },
      recurring_transaction_details: { totals: { currency_code: "USD", total: "30000" } },
    } });
    patchCalls++;
    await writeGate?.();
    current = target;
    return Response.json({ data: current });
  };
  const immediate = createSandboxSubscriptionChanges({
    config, getDb, alert: async () => {},
    fetcher: async (url, init) => {
      if (init.method === "GET" && url.pathname === `/subscriptions/${fixture.initial.id}`) await immediateReadGate?.();
      return gateway(url, init);
    },
  });
  const periodEnd = createPaddlePeriodEndChanges({
    config, getDb,
    fetcher: async (url, init) => {
      if (init.method === "GET" && url.pathname === `/subscriptions/${fixture.initial.id}`) await periodEndReadGate?.();
      return gateway(url, init);
    },
  });
  const secret = "fixture-paddle-webhook-signing-secret";
  const inbox = createPaddleWebhookRoutes({
    environment: "sandbox", secret, persist: createPaddleEventInbox(async () => db),
  });
  return {
    fixture, signal, key, user, immediate, periodEnd,
    previewAdd: () => immediate.preview(key, user, { kind: "seats", seats: 5 }, signal),
    previewSix: () => immediate.preview(key, user, { kind: "seats", seats: 6 }, signal),
    finishAdd: (quoteId: string) => immediate.confirm(key, user, quoteId, signal),
    schedule: () => periodEnd.schedule(key, user, { kind: "seats", seats: 3 }, signal),
    pauseProviderWrite: (gate: () => Promise<void>) => { writeGate = gate; },
    pauseImmediateRead: (gate: () => Promise<void>) => { immediateReadGate = gate; },
    pausePeriodEndRead: (gate: () => Promise<void>) => { periodEndReadGate = gate; },
    patchCalls: () => patchCalls,
    signedCompletion: async () => {
      const ts = Math.floor(Date.now() / 1_000);
      const body = JSON.stringify({
        event_id: `evt_${crypto.randomUUID()}`, notification_id: `ntf_${crypto.randomUUID()}`,
        event_type: "subscription.updated", occurred_at: new Date().toISOString(), data: current,
      });
      const mac = createHmac("sha256", secret).update(ts + ":" + body).digest("hex");
      return inbox.request(PADDLE_WEBHOOK_PATH, {
        method: "POST", body, headers: { "Paddle-Signature": `ts=${ts};h1=${mac}`, "Content-Type": "application/json" },
      });
    },
  };
}


localTest("真库点锁验证不存在的对方记录，交叉写入不能都提交", async () => {
  const key = crypto.randomUUID();
  await db.query("DEFINE TABLE IF NOT EXISTS paddle_change_serial_fixture SCHEMALESS PERMISSIONS NONE;").collect();
  const leftId = new RecordId("paddle_change_serial_fixture", [key, "attempt"]);
  const rightId = new RecordId("paddle_change_serial_fixture", [key, "booking"]);
  const [left, right] = await Promise.all([db.beginTransaction(), db.beginTransaction()]);
  try {
    const pin = "SELECT * FROM ONLY $id FOR UPDATE;";
    const [beforeLeft] = await left.query<[unknown]>(pin, { id: rightId }).collect();
    const [beforeRight] = await right.query<[unknown]>(pin, { id: leftId }).collect();
    expect(beforeLeft == null).toBe(true);
    expect(beforeRight == null).toBe(true);
    const write = "CREATE $id SET marked = true;";
    await left.query(write, { id: leftId }).collect();
    await right.query(write, { id: rightId }).collect();
    await left.commit();
    await expect(right.commit()).rejects.toThrow(/conflict/i);
    const [savedWinner, savedLoser] = await db.query<[unknown, unknown]>(
      "SELECT VALUE marked FROM ONLY $leftId; SELECT VALUE marked FROM ONLY $rightId;", { leftId, rightId },
    ).collect();
    expect(savedWinner).toBe(true);
    expect(savedLoser == null).toBe(true);
  } finally {
    await Promise.allSettled([left.cancel(), right.cancel()]);
  }
}, 20_000);


localTest("沙盒核对用真实 fork 持久记录两金额、等待捕获、并行两轮只认领一次公司告警", async () => {
  const t = await setupSeatChangeGuardFixture(`charge_audit_${crypto.randomUUID().slice(0, 8)}`, "5300");
  const quote = await t.previewAdd();
  expect(await t.finishAdd(quote.quoteId)).toEqual({ state: "accepted" });
  const id = auditId(quote.quoteId);
  const read = async () => (await db.query<[ChargeReview & { alert_state: string }]>(
    "SELECT * FROM ONLY $id;", { id },
  ).collect())[0];
  const saved = await read();
  expect(saved).toMatchObject({ confirmed_minor: "5300", currency: "USD", state: "pending", alert_state: "none" });
  let clock = new Date(saved.window_end.toDate().getTime() - 1);
  const { initial } = t.fixture;
  let completed = false;
  let reads = 0;
  const sent: OpsAlert[] = [];
  const run = () => runSandboxChargeAudit({
    config: { environment: "sandbox", apiKey: "pdl_sdbx_apikey_fixture" },
    now: () => clock,
    getDb: async () => db,
    company: { name: "fixture", async send(event) { sent.push(event); } },
    fetcher: async (url, request) => {
      expect(url.pathname).toBe("/transactions");
      expect(request.method).toBe("GET");
      expect(url.searchParams.get("subscription_id")).toBe(initial.id);
      reads++;
      return Response.json({ data: [{
        id: "txn_" + "a".repeat(26), origin: "subscription_update", subscription_id: initial.id,
        customer_id: initial.customer_id, status: completed ? "completed" : "paid",
        collection_mode: "automatic", currency_code: "USD",
        created_at: new Date(saved.window_start.toDate().getTime() + 100).toISOString(),
        details: { totals: { currency_code: "USD", credit: "0", grand_total: "5301", balance: "0" } },
        payments: completed ? [{
          payment_attempt_id: "fixture-payment", status: "captured", amount: "5301",
          captured_at: new Date(clock.getTime() - 100).toISOString(),
        }] : [],
      }], meta: { pagination: { has_more: false, next: null } } });
    },
  });
  await run();
  expect(reads).toBe(0);
  clock = new Date(saved.window_end.toDate().getTime() + 1);
  await run();
  expect(reads).toBe(1);
  expect(sent).toHaveLength(0);
  expect(await read()).toMatchObject({ state: "pending", reason: "not-completed", alert_state: "none" });
  completed = true;
  clock = new Date(clock.getTime() + 5_001);
  await Promise.all([run(), run()]);
  await run();
  expect(reads).toBe(2);
  const done = await read();
  expect(done).toMatchObject({ confirmed_minor: "5300", captured_minor: "5301", state: "overcharge", alert_state: "sent" });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    key: `paddle-sandbox-charge-audit:${done.reference}`, severity: "warning",
    detail: { environment: "sandbox", count: 1 },
  });
  expect(JSON.stringify(sent[0])).not.toContain(initial.id);
  expect(t.patchCalls()).toBe(1);
}, 20_000);


localTest("归属有多笔或已超时只写低级未能核对，告警送出结果未知时不盲发", async () => {
  for (const timedOut of [false, true]) {
    const t = await setupSeatChangeGuardFixture(`charge_review_${timedOut ? "timeout" : "ambiguous"}_${crypto.randomUUID().slice(0, 8)}`);
    const quote = await t.previewAdd();
    expect(await t.finishAdd(quote.quoteId)).toEqual({ state: "accepted" });
    const id = auditId(quote.quoteId);
    const read = async () => (await db.query<[ChargeReview & { alert_state: string }]>(
      "SELECT * FROM ONLY $id;", { id },
    ).collect())[0];
    const ref = await read();
    const latest = timedOut ? new Date(ref.deadline.toDate().getTime() + 1) : new Date(ref.window_end.toDate().getTime() + 1);
    let api = 0;
    const sent: OpsAlert[] = [];
    const run = () => runSandboxChargeAudit({
      config: { environment: "sandbox", apiKey: "pdl_sdbx_apikey_fixture" },
      now: () => latest, getDb: async () => db,
      company: { name: "fixture", async send(event) {
        sent.push(event);
        if (timedOut) throw new Error("fixture: company response lost");
      } },
      fetcher: async () => {
        api++;
        const transaction = (tag: string) => ({
          id: "txn_" + tag.repeat(26), origin: "subscription_update", subscription_id: t.fixture.initial.id,
          customer_id: t.fixture.initial.customer_id, status: "billed", collection_mode: "automatic", currency_code: "USD",
          created_at: new Date(ref.window_start.toDate().getTime() + 100).toISOString(),
          details: { totals: { currency_code: "USD", credit: "0", grand_total: "80", balance: "80" } }, payments: [],
        });
        return Response.json({ data: [transaction("c"), transaction("d")], meta: { pagination: { has_more: false, next: null } } });
      },
    });
    await run();
    await run();
    expect(api).toBe(timedOut ? 0 : 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ severity: "info", title: "Paddle 沙盒实扣未能核对" });
    const review = await read();
    expect(review).toMatchObject({
      state: "unverified", reason: timedOut ? "reconciliation-timeout" : "multiple-candidates",
      alert_state: timedOut ? "unknown" : "sent",
    });
    expect(review.captured_minor).toBeUndefined();
    expect(t.patchCalls()).toBe(1);
  }
}, 20_000);

localTest("新付费领单在同订阅切开审计窗口，不覆盖前一笔核对收据", async () => {
  const t = await setupSeatChangeGuardFixture(`audit_window_${crypto.randomUUID().slice(0, 8)}`);
  const first = await t.previewAdd();
  expect(await t.finishAdd(first.quoteId)).toEqual({ state: "accepted" });
  expect((await t.signedCompletion()).status).toBe(200);
  await drainPaddleEvents();
  const second = await t.previewSix();
  expect(await t.finishAdd(second.quoteId)).toEqual({ state: "accepted" });
  const [previous, next] = await db.query<[ChargeReview, ChargeReview]>(
    "SELECT * FROM ONLY $previous; SELECT * FROM ONLY $next;",
    { previous: auditId(first.quoteId), next: auditId(second.quoteId) },
  ).collect();
  expect(previous.reference).not.toBe(next.reference);
  // A slow next operation may already be outside the 20s attribution window.
  expect(previous.window_end.nanoseconds <= next.window_start.nanoseconds).toBe(true);
  expect(previous.confirmed_minor).toBe("76");
  expect(next.confirmed_minor).toBe("76");
  expect(t.patchCalls()).toBe(2);
}, 20_000);

localTest("加席经签名 webhook 和权益投影结算后可预约减席，撤回后恢复加席", async () => {
  const t = await setupSeatChangeGuardFixture(`settled_seat_${crypto.randomUUID().slice(0, 8)}`);
  const quote = await t.previewAdd();
  expect(await t.finishAdd(quote.quoteId)).toEqual({ state: "accepted" });
  expect(t.patchCalls()).toBe(1);
  await expect(t.schedule()).rejects.toMatchObject({ status: 409, code: "paddle-change-immediate-pending" });
  expect((await t.signedCompletion()).status).toBe(200);
  await expect(t.schedule()).rejects.toMatchObject({ status: 409, code: "paddle-change-immediate-pending" });
  await drainPaddleEvents();
  expect(await t.immediate.state(t.key, t.user, t.signal)).toEqual({ state: "applied", activePlan: "business_usd_monthly", seats: 5 });
  const result = await t.schedule();
  expect(result).toMatchObject({ state: "pending", seats: 3 });
  expect(await t.immediate.state(t.key, t.user, t.signal)).toMatchObject({ seats: 5 });
  await expect(t.previewSix()).rejects.toMatchObject({ status: 409, code: "paddle-change-period-end-pending" });
  expect(await t.periodEnd.cancel(t.key, t.user, t.signal)).toEqual({ state: "canceled" });
  expect(await t.previewSix()).toMatchObject({ seats: 6 });
  expect(t.patchCalls()).toBe(1);
}, 20_000);

localTest("加席处理中和付款结果不明时都禁止预约减席", async () => {
  const t = await setupSeatChangeGuardFixture(`unsettled_seat_${crypto.randomUUID().slice(0, 8)}`);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.pauseProviderWrite(async () => {
    entered.resolve();
    await resume.promise;
    throw new Error("fixture: provider receipt unavailable");
  });
  const quote = await t.previewAdd();
  const confirmation = t.finishAdd(quote.quoteId);
  try {
    await Promise.race([entered.promise, confirmation.then(() => { throw new Error("fixture: no provider write"); })]);
    await expect(t.schedule()).rejects.toMatchObject({ status: 409, code: "paddle-change-immediate-pending" });
  } finally {
    resume.resolve();
  }
  expect(await confirmation).toEqual({ state: "unknown" });
  await expect(t.schedule()).rejects.toMatchObject({ status: 409, code: "paddle-change-immediate-pending" });
  expect(t.patchCalls()).toBe(1);
}, 20_000);

async function runSeatChangeRaceMatrix(
  direction: "immediate-first" | "period-end-first",
  exercise: (t: Awaited<ReturnType<typeof setupSeatChangeGuardFixture>>) => Promise<void>,
) {
  const runs = 20;
  const checkout = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
  expect(checkout).toMatch(/^[a-f0-9]{40}$/u);
  const failures: { iteration: number; error: string }[] = [];
  for (let iteration = 1; iteration <= runs; iteration++) {
    try {
      const t = await setupSeatChangeGuardFixture(`seat_race_${direction.replaceAll("-", "_")}_${iteration}_${crypto.randomUUID().slice(0, 8)}`);
      try {
        await exercise(t);
      } finally {
        await t.fixture.workspaceSession.closeSession();
      }
    } catch (error) {
      failures.push({ iteration, error: error instanceof Error ? error.message : String(error) });
    }
  }
  console.info("PADDLE_CHANGE_RACE_MATRIX " + JSON.stringify({
    checkout, direction, runs, passes: runs - failures.length, failureCount: failures.length, failures,
  }));
  expect(failures).toEqual([]);
}

localTest("并发加席与期末预约只让已领取的即时提交成功", async () => {
  await runSeatChangeRaceMatrix("immediate-first", async (t) => {
    const scheduleRead = Promise.withResolvers<void>();
    const resumeSchedule = Promise.withResolvers<void>();
    const providerWrite = Promise.withResolvers<void>();
    const resumeProvider = Promise.withResolvers<void>();
    t.pausePeriodEndRead(async () => { scheduleRead.resolve(); await resumeSchedule.promise; });
    t.pauseProviderWrite(async () => { providerWrite.resolve(); await resumeProvider.promise; });
    const quote = await t.previewAdd();
    const scheduled = t.schedule();
    let confirmation: ReturnType<typeof t.finishAdd> | undefined;
    try {
      await Promise.race([scheduleRead.promise, scheduled.then(() => { throw new Error("fixture: no period-end read"); })]);
      confirmation = t.finishAdd(quote.quoteId);
      await Promise.race([providerWrite.promise, confirmation.then(() => { throw new Error("fixture: no provider write"); })]);
      expect(await t.immediate.state(t.key, t.user, t.signal)).toMatchObject({ state: "dispatching", seats: 4 });
      resumeSchedule.resolve();
      const outcome = await scheduled.then(
        value => ({ status: "fulfilled", value, code: null }),
        (error: unknown) => ({ status: "rejected", value: null, code: (error as { code?: string }).code }),
      );
      expect(outcome).toMatchObject({ status: "rejected", code: "paddle-change-immediate-pending" });
    } finally {
      resumeSchedule.resolve();
      resumeProvider.resolve();
      await Promise.allSettled([scheduled, confirmation]);
    }
    expect(await confirmation).toEqual({ state: "accepted" });
    expect(await t.periodEnd.state(t.key, t.user, t.signal)).toMatchObject({ state: null, inFlight: false });
    expect(t.patchCalls()).toBe(1);
  });
}, 90_000);

localTest("并发加席与期末预约只让先提交的预约成功", async () => {
  await runSeatChangeRaceMatrix("period-end-first", async (t) => {
    const quote = await t.previewAdd();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    t.pauseImmediateRead(async () => { entered.resolve(); await resume.promise; });
    const confirmation = t.finishAdd(quote.quoteId);
    try {
      await Promise.race([entered.promise, confirmation.then(() => { throw new Error("fixture: no immediate read"); })]);
      expect(await t.schedule()).toMatchObject({ state: "pending", seats: 3 });
    } finally {
      resume.resolve();
    }
    await expect(confirmation).rejects.toMatchObject({ status: 409, code: "paddle-change-period-end-pending" });
    expect(t.patchCalls()).toBe(0);
  });
}, 90_000);

localTest("只减席预约期间的加席 webhook 立即生效，不被目标减席延迟条件吞掉", async () => {
  const key = `seat_add_during_pending_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  await seedChange({
    subscriptionId: fixture.initial.id,
    key,
    clock: fixture.clock,
    oldPlan: "business_usd_monthly",
    targetPlan: "business_usd_monthly",
    oldPrice: priceIds.business_usd_monthly,
    targetPrice: priceIds.business_usd_monthly,
    oldSeats: 4,
    targetSeats: 3,
  });
  const added = providerSubscription({
    subscriptionId: fixture.initial.id,
    customerId: fixture.initial.customer_id,
    planCode: "business_usd_monthly",
    seats: 5,
    clock: fixture.clock,
  });
  await fixture.eventStore("sandbox", {
    event: {
      event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.updated",
      occurred_at: asDateTime(new Date(fixture.clock.getTime() + 1_000)),
      notification_id: `ntf_${crypto.randomUUID()}`, data: added,
    },
    state: { kind: "subscription", data: added },
  } as unknown as PaddleEvent);
  await drainPaddleEvents();
  const [items] = await db.query<[{ seat_quantity?: number; status?: string }[]]>(`
    SELECT seat_quantity, status FROM quota_subscription_item
      WHERE active_workspace = $workspace ORDER BY effective_from DESC LIMIT 1;
  `, { workspace: fixture.ids.workspace }).collect();
  expect(items?.[0]).toMatchObject({ seat_quantity: 5, status: "active" });
});

localTest("期末 pending 时立即变更 preview/confirm 都返回 409，且不产生 Paddle 写入", async () => {
  const key = `pending_immediate_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  const user = { subject: fixture.subject, email: fixture.email, raw: { email_verified: true }, rawToken: "fixture" };
  const config = {
    PADDLE_ENVIRONMENT: "sandbox" as const,
    PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
    PADDLE_SANDBOX_CHANGE_QA_SCOPE: `${fixture.subject}:${key}`,
    TEST_KIT_PROTECTED_EMAILS: [] as string[],
  };
  let providerWrites = 0;
  const fakeGateway: PaddleFetcher = async (url, init) => {
    if (init.method === "GET") {
      if (url.pathname.startsWith("/customers/")) {
        return Response.json({ data: { id: fixture.initial.customer_id, email: fixture.email, status: "active" } });
      }
      if (url.pathname.startsWith("/prices/")) {
        // preview() first reads the target catalog price; return the same validated
        // price object as the seeded subscription so this fixture reaches the
        // period-end guard rather than failing the catalog adapter.
        return Response.json({ data: fixture.initial.items[0].price });
      }
      return Response.json({ data: fixture.initial });
    }
    const body = JSON.parse(String(init.body ?? "{}")) as { items?: [{ price_id?: string; quantity?: number }] };
    if (url.pathname.endsWith("/preview")) {
      const item = body.items?.[0];
      const snapshot = providerSubscription({
        subscriptionId: fixture.initial.id,
        customerId: fixture.initial.customer_id,
        planCode: "business_usd_monthly",
        seats: item?.quantity ?? 5,
        clock: fixture.clock,
      });
      return Response.json({
        data: {
          ...snapshot,
          id: undefined,
          immediate_transaction: { details: { totals: { currency_code: "USD", grand_total: "76", credit_to_balance: "0" } } },
          next_transaction: { details: { totals: { currency_code: "USD", grand_total: "30000", credit_to_balance: "0" } } },
          recurring_transaction_details: { totals: { currency_code: "USD", total: "30000" } },
        },
      });
    }
    providerWrites += 1;
    return Response.json({ data: fixture.initial });
  };
  const service = createSandboxSubscriptionChanges({
    config,
    fetcher: fakeGateway,
    getDb: async (database: string) => database === fixture.ids.database
      ? fixture.workspaceSession
      : db,
  });
  const signal = new AbortController().signal;
  const quote = await service.preview(key, user, { kind: "seats", seats: 5 }, signal);
  await seedChange({
    subscriptionId: fixture.initial.id,
    key,
    clock: fixture.clock,
    oldPlan: "business_usd_monthly",
    targetPlan: "business_usd_monthly",
    oldPrice: priceIds.business_usd_monthly,
    targetPrice: priceIds.business_usd_monthly,
    oldSeats: 4,
    targetSeats: 3,
  });
  await expect(service.preview(key, user, { kind: "seats", seats: 5 }, signal))
    .rejects.toMatchObject({ status: 409 });
  await expect(service.confirm(key, user, quote.quoteId, signal))
    .rejects.toMatchObject({ status: 409 });
  expect(providerWrites).toBe(0);
});

localTest("到期且尚未补投影的 applied 记录仍拦截立即变更", async () => {
  const key = `applied_unprojected_guard_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  await seedChange({
    subscriptionId: fixture.initial.id,
    key,
    clock: fixture.clock,
    state: "applied",
    effectiveOffsetMs: -60_000,
    oldPlan: "business_usd_monthly",
    targetPlan: "team_usd_monthly",
    oldPrice: priceIds.business_usd_monthly,
    targetPrice: priceIds.team_usd_monthly,
    oldSeats: 4,
    targetSeats: 3,
    effectiveProjection: false,
  });
  const user = { subject: fixture.subject, email: fixture.email, raw: { email_verified: true }, rawToken: "fixture" };
  const service = createSandboxSubscriptionChanges({
    config: {
      PADDLE_ENVIRONMENT: "sandbox",
      PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
      PADDLE_SANDBOX_CHANGE_QA_SCOPE: `${fixture.subject}:${key}`,
      TEST_KIT_PROTECTED_EMAILS: [],
    },
    fetcher: async () => { throw new Error("provider must not be called"); },
    getDb: async (database: string) => database === fixture.ids.database
      ? fixture.workspaceSession
      : db,
  });
  await expect(service.preview(key, user, { kind: "seats", seats: 5 }, new AbortController().signal))
    .rejects.toMatchObject({ status: 409, code: "paddle-change-period-end-pending" });
});

localTest("人工授权取代的席位在期末兜底投影时保持不变", async () => {
  const key = `manual_replacement_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  await seedChange({
    subscriptionId: fixture.initial.id,
    key,
    clock: fixture.clock,
    state: "applied",
    effectiveOffsetMs: -60_000,
    oldPlan: "business_usd_monthly",
    targetPlan: "team_usd_monthly",
    oldPrice: priceIds.business_usd_monthly,
    targetPrice: priceIds.team_usd_monthly,
    oldSeats: 4,
    targetSeats: 3,
    effectiveProjection: false,
  });
  const manualSubscription = new RecordId("quota_subscription", ["manual", key]);
  await db.query(`
    CREATE $manual CONTENT {
      billing_account: $account, source: "manual", status: "active", revision: 1,
      provider: "manual", provider_customer_id: NONE, provider_subscription_id: NONE,
      correlation_id: $correlation
    };
    UPDATE quota_subscription_item SET subscription = $manual
      WHERE active_workspace = $workspace AND status = "active";
  `, {
    manual: manualSubscription,
    account: fixture.ids.billingAccount,
    workspace: fixture.ids.workspace,
    correlation: `manual:${key}`,
  }).collect();
  const billing = new RecordId("billing_subscription", ["sandbox", fixture.initial.id]);
  const plan = new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY);
  await db.query(`RETURN fn::project_paddle_period_end_due($billing, $plan);`, { billing, plan }).collect();
  const [items] = await db.query<[{ subscription?: RecordId; seat_quantity?: number; status?: string }[]]>(`
    SELECT subscription, seat_quantity, status FROM quota_subscription_item
      WHERE active_workspace = $workspace LIMIT 1;
  `, { workspace: fixture.ids.workspace }).collect();
  expect(items?.[0]).toMatchObject({ subscription: manualSubscription, seat_quantity: 4, status: "active" });
});

localTest("提前取消只收尾一次，重复取消 webhook 不产生重复告警或重复版本", async () => {
  const key = `early_cancel_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  await seedChange({
    subscriptionId: fixture.initial.id,
    key,
    clock: fixture.clock,
    state: "pending",
    effectiveOffsetMs: 60 * 60_000,
    oldPlan: "business_usd_monthly",
    targetPlan: "team_usd_monthly",
    oldPrice: priceIds.business_usd_monthly,
    targetPrice: priceIds.team_usd_monthly,
    oldSeats: 4,
    targetSeats: 3,
  });
  const alerts: OpsAlert[] = [];
  // createPaddleEventStore processes the inbox synchronously in this test helper;
  // use a fresh store with an alert collector so duplicate cancellation webhooks
  // are exercised without relying on the background worker idle state.
  const eventStore = createPaddleEventStore(async () => db, {
    alert: async (alert) => { alerts.push(alert); },
  });
  const canceled = providerSubscription({
    subscriptionId: fixture.initial.id,
    customerId: fixture.initial.customer_id,
    planCode: "business_usd_monthly",
    seats: 4,
    status: "canceled",
    clock: fixture.clock,
  });
  for (let offset = 1_000; offset <= 2_000; offset += 1_000) {
    await eventStore("sandbox", {
      event: {
        event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.canceled",
        occurred_at: asDateTime(new Date(fixture.clock.getTime() + offset)),
        notification_id: `ntf_${crypto.randomUUID()}`, data: canceled,
      },
      state: { kind: "subscription", data: canceled },
    } as unknown as PaddleEvent);
  }
  await drainPaddleEvents(async (item) => { alerts.push(item); });
  const source = new RecordId("quota_subscription", ["paddle", "sandbox", fixture.initial.id]);
  const [items] = await db.query<[{ revision?: number; status?: string }[]]>(`
    SELECT revision, status FROM quota_subscription_item
      WHERE workspace = $workspace AND subscription = $source
      ORDER BY effective_from DESC LIMIT 1;
  `, { workspace: fixture.ids.workspace, source }).collect();
  const canceledItem = Array.isArray(items) ? items[0] : items;
  expect(canceledItem?.status).toBe("ended");
  expect(canceledItem?.revision).toBe(2);
  expect(alerts).toHaveLength(0);
});

localTest("effective projection 遇到 canceled 不写入目标套餐", async () => {
  const key = `canceled_projection_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  await seedChange({
    subscriptionId: fixture.initial.id,
    key,
    clock: fixture.clock,
    state: "applied",
    effectiveOffsetMs: -60_000,
    oldPlan: "business_usd_monthly",
    targetPlan: "team_usd_monthly",
    oldPrice: priceIds.business_usd_monthly,
    targetPrice: priceIds.team_usd_monthly,
    oldSeats: 4,
    targetSeats: 3,
  });
  const canceled = providerSubscription({
    subscriptionId: fixture.initial.id,
    planCode: "business_usd_monthly",
    seats: 4,
    status: "canceled",
    clock: fixture.clock,
  });
  await fixture.eventStore("sandbox", {
    event: {
      event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.canceled",
      occurred_at: asDateTime(new Date(fixture.clock.getTime() + 1_000)),
      notification_id: `ntf_${crypto.randomUUID()}`, data: canceled,
    },
    state: { kind: "subscription", data: canceled },
  } as unknown as PaddleEvent);
  await drainPaddleEvents();
  const billing = new RecordId("billing_subscription", ["sandbox", fixture.initial.id]);
  const plan = new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY);
  await db.query(`RETURN fn::project_paddle_period_end_due($billing, $plan);`, { billing, plan }).collect();
  const [target] = await db.query<[{ id?: RecordId; status?: string }[]]>(`
    SELECT id, status FROM quota_subscription_item
      WHERE active_workspace = $workspace
        AND product_plan_revision.plan.plan_key = "hosted_team";
  `, { workspace: fixture.ids.workspace }).collect();
  expect(target).toHaveLength(0);
});

localTest("review_required 不完成权益投影", async () => {
  const key = `review_required_${crypto.randomUUID().slice(0, 8)}`;
  const fixture = await seedScopedBillingFixture(key, "business_usd_monthly", 4);
  const billing = new RecordId("billing_subscription", ["sandbox", fixture.initial.id]);
  await db.query(`UPDATE $billing SET customer_id = "ctm_wrong_customer";`, { billing }).collect();
  const plan = new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY);
  const [result] = await db.query<[string]>(`RETURN fn::project_paddle_quota($billing, $plan, false);`, { billing, plan }).collect();
  expect(result).toBe("review_required");
  const [stored] = await db.query<[{ quota_state?: string } | undefined]>(
    "SELECT quota_state FROM ONLY $billing;", { billing },
  ).collect();
  expect(stored?.quota_state).toBe("claimed");
});

localTest("期末权益投影事务与并发收尾一致性", async () => {
  // A fresh namespace keeps this test independent of historical change rows in this file.
  const isolatedNamespace = `period_projection_${crypto.randomUUID().replaceAll("-", "")}`;
  const system = new Surreal(), second = new Surreal();
  const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
  const authentication = { username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root", password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root" };
  try {
    await system.connect(url, { authentication });
    await system.query(`DEFINE NAMESPACE IF NOT EXISTS ${isolatedNamespace};`).collect();
    await system.use({ namespace: isolatedNamespace });
    await ensureSystemSchema(system, { namespace: isolatedNamespace });
    await system.use({ database: "_system" });
    await seedQuotaPlans({ namespace: isolatedNamespace, getDbSession: async () => system });
    await seedPriceFixtures(system);
    await second.connect(url, { authentication, namespace: isolatedNamespace, database: "_system" });
    const key = `due_atomic_${crypto.randomUUID().slice(0, 8)}`;
    const clock0 = new Date();
    const ids = await seedWorkspace(key, 0, system);
    const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
    const eventStore = createPaddleEventStore(async () => system, { alert: async () => {} });
    const event = (occurredAt: Date, data: Record<string, unknown>) => ({
      event: { event_id: `evt_${crypto.randomUUID()}`, event_type: "subscription.updated", occurred_at: asDateTime(occurredAt), notification_id: `ntf_${crypto.randomUUID()}`, data },
      state: { kind: "subscription", data },
    }) as unknown as PaddleEvent;
    const initial = providerSubscription({ subscriptionId, planCode: "business_usd_monthly", seats: 4, clock: clock0 });
    await eventStore("sandbox", event(new Date(clock0.getTime() - 5_000), initial as unknown as Record<string, unknown>));
    expect(await claimPaddlePurchase(system, "sandbox", { customerId: initial.customer_id, workspace: ids.workspace, billingAccount: ids.billingAccount, actorSubject: `subject:${key}`, subscriptionId })).toBe("claimed");
    const row = await seedChange({ subscriptionId, key, clock: clock0, state: "applied", effectiveOffsetMs: 3_000,
      oldPlan: "business_usd_monthly", targetPlan: "team_usd_monthly", oldPrice: priceIds.business_usd_monthly, targetPrice: priceIds.team_usd_monthly }, system);
    const earlyTarget = providerSubscription({ subscriptionId, planCode: "team_usd_monthly", seats: 4, clock: clock0 });
    await eventStore("sandbox", event(new Date(clock0.getTime() + 1_000), earlyTarget as unknown as Record<string, unknown>));
    const entitlement = async () => {
      const [item, source, billing] = await system.query<[Record<string, unknown> | undefined, Record<string, unknown> | undefined, Record<string, unknown> | undefined]>(`
        SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity, revision: revision,
          changed_at: paddle_entitlement_changed_at, change_event: paddle_entitlement_change_event } FROM ONLY quota_subscription_item WHERE active_workspace = $workspace AND status = "active";
        SELECT * FROM ONLY quota_subscription WHERE id = $source;
        SELECT * FROM ONLY billing_subscription WHERE subscription_id = $subscriptionId LIMIT 1;
      `, { workspace: ids.workspace, source: new RecordId("quota_subscription", ["paddle", "sandbox", subscriptionId]), subscriptionId }).collect();
      return { item, source, billing };
    };
    const marker = async () => (await system.query<[{ state?: string; effective_projection_at?: DateTime } | undefined]>(
      "SELECT state, effective_projection_at FROM ONLY $id;", { id: row.id }).collect())[0];
    const before = await entitlement();
    expect(before.item).toMatchObject({ plan: "hosted_business", seats: 4, revision: 2 });
    expect(before.source).toBeDefined();
    expect(before.billing).toBeDefined();
    expect(periodEndChangeInFlight((await marker()) ?? {})).toBe(true);
    const alerts: OpsAlert[] = [];
    const providerCalls: string[] = [];
    const fetcher: PaddleFetcher = async (_url, init) => {
      providerCalls.push(String(init.method));
      throw new Error("fixture external provider request is not expected");
    };
    const sweep = (session: Pick<Surreal, "query">, clock: Date) => runPaddlePeriodEndChangeSweep({
      config: { environment: "sandbox", apiKey: "pdl_sdbx_apikey_fixture" }, getDb: async () => session,
      now: () => clock, fetcher, alert: async item => { alerts.push(item); },
    });
    await new Promise(resolve => setTimeout(resolve, 3_500));
    const effective = new Date();

    await system.query(`DEFINE EVENT fixture_marker_reject ON TABLE paddle_period_end_change
      WHEN $event = "UPDATE" AND $before.effective_projection_at = NONE AND $after.effective_projection_at != NONE
      THEN { THROW "fixture projection marker rejection"; };`).collect();
    await sweep(system, effective);
    expect(await entitlement()).toEqual(before);
    expect(await marker()).toMatchObject({ state: "applied" });
    expect((await marker())?.effective_projection_at).toBeUndefined();
    expect(periodEndChangeInFlight((await marker()) ?? {})).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: "critical", detail: { reason: "effective-reprojection-InternalError" } });
    await system.query("REMOVE EVENT fixture_marker_reject ON TABLE paddle_period_end_change;").collect();

    // Synchronize two actual queries after both workers have selected the same due record.
    // Only collect() is gated; the underlying queries/transactions and errors are real SDK/engine behavior.
    let arrivals = 0, conflicts = 0;
    const errors: string[] = [];
    let release!: () => void;
    const both = new Promise<void>(resolve => { release = resolve; });
    const gate = async () => {
      if (++arrivals === 2) release();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([both, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("fixture workers did not meet")), 15_000); })]); }
      finally { clearTimeout(timer); }
    };
    const racingSession = (client: Surreal): Pick<Surreal, "query"> => {
      let entered = false;
      return { query: ((sql: string, bindings?: Record<string, unknown>) => {
        const query = client.query(sql, bindings);
        if (entered || !sql.startsWith("BEGIN TRANSACTION;") || !sql.includes("fn::project_paddle_period_end_due")) return query;
        entered = true;
        return new Proxy(query, { get(target, prop) {
          if (prop === "collect") return async () => {
            await gate();
            try { return await target.collect(); }
            catch (error) { if (isAtomicConflict(error)) conflicts++; errors.push(String(error)); throw error; }
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        } });
      }) as typeof client.query };
    };
    await Promise.all([sweep(racingSession(system), effective), sweep(racingSession(second), effective)]);
    expect(arrivals).toBe(2);
    const completed = await entitlement();
    // Keep the existing projection's normal revision delta (2 -> 4), not a second application (6).
    expect(completed.item).toMatchObject({ plan: "hosted_team", seats: 3, revision: 4 });
    const completedMarker = await marker();
    expect(completedMarker?.state).toBe("applied");
    expect(completedMarker?.effective_projection_at).toBeInstanceOf(DateTime);
    expect(periodEndChangeInFlight(completedMarker ?? {})).toBe(false);
    expect(alerts).toHaveLength(1);
    await sweep(system, effective);
    expect(await entitlement()).toEqual(completed);
    expect(await marker()).toEqual(completedMarker);
    expect(alerts).toHaveLength(1);
    expect(providerCalls).toEqual([]);
    console.info("[period-end-projection-concurrency]", JSON.stringify({ conflicts, errors }));
    if (process.env.PERIOD_END_TIKV_CONFLICT_REQUIRED === "1") expect(conflicts).toBeGreaterThan(0);
  } finally {
    await second.close();
    try { if (system.isConnected) await system.query(`REMOVE NAMESPACE IF EXISTS ${isolatedNamespace};`).collect(); }
    finally { await system.close(); }
  }
}, 120_000);
