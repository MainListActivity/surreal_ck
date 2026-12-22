import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { withPinnedRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { deliverCompanyOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";
import { startQuotaLoop } from "../quota/sweeps";
import { PADDLE_API_ORIGINS, type PaddleEnvironment, type PaddleFetcher } from "./paddle-api";

type Db = Pick<SurrealSession, "query">;
type Cause = "refund" | "chargeback";
type Binding = { subscription_id: string; customer_id: string; workspace: RecordId };
type Source = { subscription: RecordId; workspace: RecordId; customer: string; reason: Cause };
type Watch = Binding & {
  id: RecordId;
  environment: PaddleEnvironment;
  state: "unknown" | "renewing" | "stopped";
  terminal: boolean;
  next_billed_at?: DateTime;
  observed_at?: DateTime;
  last_alert_at?: DateTime;
  urgent_for?: DateTime;
  company_open: boolean;
  episode: number;
  recovery_queue: string[];
};
type Observation = { state: "unknown" } | { state: "stopped"; terminal: boolean }
  | { state: "renewing"; nextBill: number };
export type RevokedRenewalNotice = { kind: "contact" } | { kind: "unknown"; cause: Cause }
  | { kind: "renewing"; cause: Cause; nextBilledAt: string };

const minute = 60_000;
const day = 24 * 60 * minute;
const urgentWindow = 3 * day;
const refreshInterval = 15 * minute;
const retryInterval = minute;
const pageSize = 32;
const subscriptionId = z.string().regex(/^sub_[a-z0-9]{26}$/u);
const customerId = z.string().regex(/^ctm_[a-z0-9]{26}$/u);
const timer = { attempts: 4, retryDelay: 20, retryable: isAtomicConflict };
const stamp = (ms: number) => new DateTime(new Date(ms).toISOString());
const ms = (value?: DateTime) => value?.toDate().getTime() ?? 0;

const currentSubscription = z.object({
  id: subscriptionId, customer_id: customerId,
  status: z.enum(["active", "trialing", "past_due", "paused", "canceled"]),
  collection_mode: z.enum(["automatic", "manual"]),
  next_billed_at: z.iso.datetime({ offset: true }).nullable(),
  scheduled_change: z.object({
    action: z.enum(["cancel", "pause", "resume"]), effective_at: z.iso.datetime({ offset: true }),
    resume_at: z.iso.datetime({ offset: true }).nullish(),
  }).nullable(),
});

const sourceId = (environment: PaddleEnvironment, sub: string) =>
  new RecordId("quota_subscription", ["paddle", environment, sub]);
const watchId = (environment: PaddleEnvironment, sub: string) =>
  new RecordId("paddle_revoked_renewal_watch", [environment, sub]);

async function revokedBindings(db: Db, environment: PaddleEnvironment, bindings: readonly Binding[]) {
  const valid = bindings.filter(row => subscriptionId.safeParse(row.subscription_id).success
    && customerId.safeParse(row.customer_id).success && row.workspace);
  if (!valid.length) return [];
  const sources = valid.map(row => sourceId(environment, row.subscription_id));
  const [found] = await db.query<[Source[]]>(`
    SELECT id, effective_from, subscription, workspace, subscription.provider_customer_id AS customer, ended_reason AS reason
    FROM quota_subscription_item WITH INDEX quota_subscription_item_subscription
    WHERE subscription IN $sources AND subscription.status = "canceled"
      AND status = "ended" AND ended_reason INSIDE ["refund", "chargeback"]
    ORDER BY effective_from DESC, id DESC; /* redact */
  `, { sources }).collect();
  return valid.flatMap(row => {
    const id = String(sourceId(environment, row.subscription_id));
    const proof = found.find(item => String(item.subscription) === id
      && String(item.workspace) === String(row.workspace) && item.customer === row.customer_id);
    return proof ? [{ ...row, cause: proof.reason }] : [];
  });
}

/** Page by the existing snapshot record key; the old data are not rewritten during migration. */
export async function discoverRevokedRenewals(db: Db, environment: PaddleEnvironment, cursor?: RecordId) {
  const [rows] = await db.query<[(Binding & { id: RecordId })[]]>(`
    SELECT id, subscription_id, customer_id, quota_claim.workspace AS workspace
    FROM billing_subscription
    WHERE environment = $environment AND ($cursor = NONE OR id > $cursor)
      AND quota_claim.workspace != NONE AND customer_id = quota_claim.customer_id
      AND status INSIDE ["active", "trialing", "past_due", "paused"]
    ORDER BY id LIMIT $pageSize; /* redact */
  `, { environment, cursor, pageSize }).collect();
  const candidates = (await revokedBindings(db, environment, rows)).map(row => ({
    id: watchId(environment, row.subscription_id), environment, subscription_id: row.subscription_id,
    customer_id: row.customer_id, workspace: row.workspace, next_check_at: DateTime.now(),
  }));
  if (candidates.length) {
    await db.query("INSERT IGNORE INTO paddle_revoked_renewal_watch $candidates RETURN NONE; /* redact */",
      { candidates }).retry(timer).collect();
  }
  return rows.length === pageSize ? rows.at(-1)?.id : undefined;
}

async function observe(row: Watch, apiKey: string, fetcher: PaddleFetcher, now: number, signal?: AbortSignal): Promise<Observation> {
  try {
    const id = subscriptionId.parse(row.subscription_id);
    const response = await fetcher(new URL("/subscriptions/" + id, PADDLE_API_ORIGINS[row.environment]), {
      method: "GET", redirect: "error",
      headers: { Authorization: "Bearer " + apiKey, "Paddle-Version": "1" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    });
    if (!response.ok) return { state: "unknown" };
    const { data } = z.object({ data: currentSubscription }).parse(await response.json());
    if (data.id !== row.subscription_id || data.customer_id !== row.customer_id) return { state: "unknown" };
    if (data.status === "canceled") return { state: "stopped", terminal: true };
    if (data.status === "paused" && !data.scheduled_change && !data.next_billed_at) return { state: "stopped", terminal: false };
    const nextBill = data.next_billed_at === null ? NaN : Date.parse(data.next_billed_at);
    if (data.status === "paused" || data.scheduled_change?.action === "resume"
      || data.collection_mode !== "automatic" || !(nextBill > now)) return { state: "unknown" };
    if (data.scheduled_change && Date.parse(data.scheduled_change.effective_at) <= nextBill) {
      // Retain may still try to collect an unpaid transaction before a scheduled cancellation.
      return data.status === "past_due" || data.scheduled_change.resume_at
        ? { state: "unknown" } : { state: "stopped", terminal: false };
    }
    return { state: "renewing", nextBill };
  } catch {
    return { state: "unknown" };
  }
}

function alertKeys(row: Watch) {
  const first = `paddle-revoked-renewal:${row.environment}:${row.subscription_id}:episode${row.episode}`;
  return { first, urgent: first + ":72h" };
}

const utcDate = (time: number) => new Date(time).toISOString().slice(0, 10) + " UTC";
const recoveryKey = (key: string, now: number) => `${key}:recovery:${new Date(now).toISOString()}`;

function planAlerts(row: Watch, observation: Observation, now: number) {
  const keys = alertKeys(row);
  const firstDue = !row.company_open || now - ms(row.last_alert_at) >= day;
  const billing = observation.state === "renewing" ? observation.nextBill : undefined;
  const detail = { environment: row.environment };
  if (billing === undefined) {
    const previous = ms(row.next_billed_at);
    const first: OpsAlert | undefined = observation.state === "unknown" && row.company_open && firstDue ? {
      key: keys.first, severity: "critical", detail,
      title: previous
        ? `Paddle 已撤权订阅暂时无法确认续费（上次核实扣款日 ${utcDate(previous)}）`
        : "Paddle 已撤权订阅暂时无法确认续费（扣款日未知）",
    } : undefined;
    return { first, urgent: undefined, billing };
  }
  const first: OpsAlert | undefined = firstDue ? {
    key: keys.first, severity: "critical", detail,
    title: `Paddle 已撤权订阅仍将续费（下次扣款日 ${utcDate(billing)}）`,
  } : undefined;
  const urgent: OpsAlert | undefined = billing - now <= urgentWindow && ms(row.urgent_for) !== billing ? {
    key: keys.urgent, severity: "critical", detail,
    title: `Paddle 扣款临近：已撤权订阅仍将续费（下次扣款日 ${utcDate(billing)}）`,
  } : undefined;
  return { first, urgent, billing };
}

type SweepOptions = {
  environment: PaddleEnvironment; apiKey: string; fetcher?: PaddleFetcher;
  send?: typeof deliverCompanyOpsAlert; now?: () => number; signal?: AbortSignal;
};

/** A short lease serializes the provider read and the company delivery across processes. */
export async function runRevokedRenewalWatchOnce(db: Db, options: SweepOptions) {
  const now = (options.now ?? Date.now)();
  const at = stamp(now);
  const [due] = await db.query<[{ id: RecordId }[]]>(`
    SELECT id, next_check_at FROM paddle_revoked_renewal_watch
    WHERE environment = $environment AND next_check_at != NONE AND next_check_at <= $at
      AND (lease_until = NONE OR lease_until <= $at) ORDER BY next_check_at, id LIMIT 4; /* redact */
  `, { environment: options.environment, at }).collect();
  for (const { id } of due) {
    const lease = crypto.randomUUID();
    const [row] = await db.query<[Watch | undefined]>(`
      UPDATE ONLY $id SET lease_token = $lease, lease_until = $until
      WHERE next_check_at != NONE AND next_check_at <= $at AND (lease_until = NONE OR lease_until <= $at)
      RETURN AFTER; /* redact */
    `, { id, lease, at, until: stamp(now + 2 * minute) }).retry(timer).collect();
    if (!row) continue;
    const send = options.send ?? deliverCompanyOpsAlert;
    const proof = row.terminal ? undefined : (await revokedBindings(db, row.environment, [row]))[0];
    const observation: Observation = row.terminal ? { state: "stopped", terminal: true }
      : proof ? await observe(row, options.apiKey, options.fetcher ?? fetch, now, options.signal) : { state: "unknown" };
    const { first, urgent, billing } = planAlerts(row, observation, now);
    const closing = observation.state === "stopped" && (row.company_open || !!row.urgent_for);
    const episode = closing ? row.episode + 1 : row.episode;
    const keys = alertKeys(row);
    // Move to a new episode on a confirmed stop. Only positively acknowledged
    // alerts get recovery messages; a delayed recovery targets its original key.
    const queue = closing ? [
      ...row.recovery_queue,
      ...(row.company_open ? [recoveryKey(keys.first, now)] : []),
      ...(row.urgent_for ? [recoveryKey(keys.urgent, now)] : []),
    ] : row.recovery_queue;
    const openBeforeSend = !closing && row.company_open;
    const nextBill = billing !== undefined ? stamp(billing)
      : observation.state === "unknown" ? row.next_billed_at : undefined;

    const [owned] = await db.query<[RecordId | undefined]>(`
      UPDATE ONLY $id SET state = $state, observed_at = $at, terminal = $terminal,
        next_billed_at = $nextBill, episode = $episode, company_open = $open,
        recovery_queue = $queue, last_alert_at = $last, urgent_for = $urgentFor
      WHERE lease_token = $lease AND lease_until > time::now() RETURN VALUE id; /* redact */
    `, { id, lease, state: observation.state, at, episode, open: openBeforeSend, queue, nextBill,
      last: closing ? undefined : row.last_alert_at, urgentFor: closing ? undefined : row.urgent_for,
      terminal: observation.state === "stopped" && observation.terminal }).retry(timer).collect();
    if (!owned) return "lease-lost" as const;

    const recovery: OpsAlert | undefined = queue[0] ? {
      key: queue[0], severity: "info", title: "Paddle 已撤权订阅的续费风险已解除",
      detail: { environment: row.environment, status: true },
    } : undefined;
    async function deliver(payload?: OpsAlert) {
      if (!payload || options.signal?.aborted) return false;
      try { await send(payload); return true; }
      catch {
        console.warn("[paddle-revoked-renewal] 公司告警尚未送达，将重试", { environment: options.environment });
        return false;
      }
    }
    // The two incidents have independent receipts. A late recovery never
    // prevents reporting a new risk or overwrites the new incident's keys.
    const [recoveryDelivered, firstDelivered, urgentDelivered] =
      await Promise.all([deliver(recovery), deliver(first), deliver(urgent)]);
    const remaining = recoveryDelivered ? queue.slice(1) : queue;
    const open = openBeforeSend || firstDelivered;
    const last = firstDelivered ? at : closing ? undefined : row.last_alert_at;
    const urgentFor = urgentDelivered && billing !== undefined ? stamp(billing) : closing ? undefined : row.urgent_for;
    const boundaries = [now + refreshInterval];
    if (billing !== undefined && billing - urgentWindow > now) boundaries.push(billing - urgentWindow);
    if (open && ms(last) + day > now) boundaries.push(ms(last) + day);
    if (observation.state === "unknown" || remaining.length || (first && !firstDelivered) || (urgent && !urgentDelivered)) {
      boundaries.push(now + retryInterval);
    }
    const finalClosed = observation.state === "stopped" && observation.terminal && !open && !urgentFor && !remaining.length;
    await db.query(`
      UPDATE ONLY $id SET company_open = $open, last_alert_at = $last, urgent_for = $urgentFor,
        recovery_queue = $remaining, next_check_at = $nextCheck, lease_until = NONE, lease_token = NONE
      WHERE lease_token = $lease RETURN NONE; /* redact */
    `, { id, lease, open, last, urgentFor, remaining,
      nextCheck: finalClosed ? undefined : stamp(Math.min(...boundaries)) }).retry(timer).collect();
    return observation.state;
  }
  return "idle" as const;
}

export async function readRevokedRenewalNotice(
  db: Db, environment: PaddleEnvironment, binding: Binding & { status: string; snapshotAt?: DateTime }, canManage: boolean,
  now = Date.now(),
): Promise<RevokedRenewalNotice | undefined> {
  if (binding.status === "canceled") return;
  const [proof] = await revokedBindings(db, environment, [binding]);
  if (!proof) return;
  const [watch] = await db.query<[Watch | undefined]>(
    "SELECT * FROM ONLY $id; /* redact */", { id: watchId(environment, binding.subscription_id) },
  ).collect();
  const same = watch && watch.customer_id === binding.customer_id && String(watch.workspace) === String(binding.workspace)
    ? watch : undefined;
  const fresh = same && ms(same.observed_at) >= ms(binding.snapshotAt) && now - ms(same.observed_at) <= 2 * refreshInterval;
  if (same?.state === "stopped" && (same.terminal || fresh)) return;
  if (!canManage) return { kind: "contact" };
  if (same && fresh && same.state === "renewing" && same.next_billed_at && ms(same.next_billed_at) > now) {
    return { kind: "renewing", cause: proof.cause, nextBilledAt: same.next_billed_at.toDate().toISOString() };
  }
  return { kind: "unknown", cause: proof.cause };
}

export type RevokedRenewalWatchDeps = {
  environment?: PaddleEnvironment;
  apiKey?: string;
  withSession?: typeof withPinnedRootDatabaseSession;
  fetcher?: PaddleFetcher;
  send?: typeof deliverCompanyOpsAlert;
  setInterval?: (handler: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  setTimeout?: (handler: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  now?: () => number;
};

export function startPaddleRevokedRenewalWatch(deps: RevokedRenewalWatchDeps = {}) {
  const environment = deps.environment ?? env.PADDLE_ENVIRONMENT;
  const apiKey = deps.apiKey ?? env.PADDLE_API_KEY;
  if (!environment || !apiKey) return;
  const withSession = deps.withSession ?? withPinnedRootDatabaseSession;
  const clock = deps.now ?? Date.now;
  let cursor: RecordId | undefined;
  let scanAt = 0;
  return startQuotaLoop({
    name: "paddle-revoked-renewal",
    intervalMs: 15_000,
    setInterval: deps.setInterval,
    clearInterval: deps.clearInterval,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
    now: deps.now,
    runOnce: signal => withSession("_system", env.SURREAL_NS, async db => {
      if (clock() >= scanAt) {
        cursor = await discoverRevokedRenewals(db, environment, cursor);
        scanAt = cursor ? 0 : clock() + minute;
      }
      return await runRevokedRenewalWatchOnce(db, {
        environment, apiKey, signal, fetcher: deps.fetcher, send: deps.send, now: deps.now,
      });
    }),
    onError: () => console.warn("[paddle-revoked-renewal] 模块巡检未完成", { environment }),
  });
}
