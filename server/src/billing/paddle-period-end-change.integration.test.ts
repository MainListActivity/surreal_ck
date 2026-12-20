import { afterAll, beforeAll, expect, test } from "bun:test";
import { DateTime, RecordId, StringRecordId, Surreal } from "surrealdb";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { ensureSystemSchema } from "../db/system-schema";
import { createPaddleEventStore, type PaddleEvent } from "./paddle-store";
import { claimPaddlePurchase } from "./paddle-claim";
import {
  runPaddlePeriodEndChangeSweep,
  schedulePaddlePeriodEndChange,
} from "./paddle-period-end-change";
import { recurringHostedPrices } from "./paddle-live-payment";
import type { PaddleFetcher } from "./paddle-api";
import type { OpsAlert } from "../ops-alert/ops-alert";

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

async function seedChange(options: ChangeOptions) {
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
  await db.query(`CREATE $id CONTENT $row;`, { id: rowId(options.subscriptionId), row });
  return { ...row, id: rowId(options.subscriptionId), effectiveAt, executeAt, cancelDeadlineAt };
}

async function seedWorkspace(key: string, memberCount = 0) {
  const workspace = workspaceId(key);
  const billingAccount = billingAccountId(key);
  const database = `ws_${key.replaceAll("-", "_")}`;
  await db.query(`
    CREATE $workspace CONTENT {
      db_name: $database, owner_subject: $owner, slug: $key, name: $key, status: "active"
    };
    CREATE $billing CONTENT {
      account_key: $key, name: $key, kind: "personal", status: "active"
    };
  `, { workspace, billing: billingAccount, database, owner: `subject:${key}`, key });
  for (let index = 0; index < memberCount; index += 1) {
    const id = new StringRecordId(`user_workspace_index:${key}_member_${index}`);
    await db.query(`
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

async function seedPriceFixtures() {
  await db.query(`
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
  await runSweep(() => now, provider.fetcher, async (alert) => { alerts.push(alert); });
  now = new Date(clock0.getTime() + 361_000);
  await runSweep(() => now, provider.fetcher, async (alert) => { alerts.push(alert); });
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
  const [before] = await db.query<[{ plan?: string; seats?: number; revision?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity, revision: revision } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  expect(before).toMatchObject({ plan: "hosted_business", seats: 4 });
  const provider = providerFetcher(earlyTarget).fetcher;
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  const afterEffective = new Date();
  await runSweep(() => afterEffective, provider);
  const [projected] = await db.query<[{ plan?: string; seats?: number; revision?: number } | undefined]>(`
    SELECT VALUE { plan: product_plan_revision.plan.plan_key, seats: seat_quantity, revision: revision } FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active";
  `, { workspace: ids.workspace }).collect();
  expect(projected).toMatchObject({ plan: "hosted_team", seats: 3 });
  const firstRevision = projected?.revision;
  const [stored] = await db.query<[{ effective_projection_at?: DateTime } | undefined]>(
    "SELECT effective_projection_at FROM ONLY $id;", { id: row.id },
  ).collect();
  expect(stored?.effective_projection_at).toBeInstanceOf(DateTime);
  await runSweep(() => afterEffective, provider);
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
    subscriptionId, key, clock: clock0, attempts: 2, effectiveOffsetMs: 3_000,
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
// Quality-gate marker: real-fork coverage is opt-in via RUN_LOCAL_SURREALDB_TESTS=1.
