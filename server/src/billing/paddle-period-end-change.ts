import type { SessionUser } from "@surreal-ck/shared";
import { DateTime, RecordId, ThrownError, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { HttpError } from "../http-error";
import { getRootDatabaseSession } from "../db/root-connection";
import { toIsoDateTimeString } from "../db/surreal-values";
import { sendCompanyOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";
import { env, type ServerEnv } from "../env";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import { authorizeSandboxSubscriptionChange } from "./paddle-subscription-change-scope";
import { sandboxChangeConfigured } from "./paddle-subscription-change";
import {
  changeAttemptParams,
  assertImmediateChangeCanSchedule,
  confirmsChangeWrite,
  immediateChangePendingError,
  rejectIfImmediateChangeInFlight,
} from "./paddle-subscription-change-attempt";
import { sandboxChangeRequest } from "./paddle-subscription-change-plan";
import {
  createSandboxSubscriptionClient,
  type SandboxPaddleScope,
  type SandboxPaddleSnapshot,
  type ApplyOutcome,
} from "./paddle-subscription-preview";
import type { PaddleEnvironment, PaddleFetcher } from "./paddle-api";
import type { BillingSessionFactory } from "./workspace-billing";

type System = Pick<SurrealSession, "query">;
type Config = Pick<ServerEnv, "PADDLE_ENVIRONMENT" | "PADDLE_API_KEY" | "PADDLE_SANDBOX_CHANGE_QA_SCOPE" | "TEST_KIT_PROTECTED_EMAILS">;

export const periodEndChangeRequest = sandboxChangeRequest;
export const PERIOD_END_EXECUTION_LEAD_MS = 2 * 60 * 60 * 1_000;
export const PERIOD_END_CANCEL_GUARD_MS = 35 * 60 * 1_000;
export const PERIOD_END_PROVIDER_SAFETY_MS = 30 * 60 * 1_000;
const MAX_ATTEMPTS = 3;
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
const LOOP_MS = 5 * 60_000;
export const EXECUTING_TIMEOUT_MS = 10 * 60_000;
const noPending = () => new HttpError(409, "paddle-change-no-pending", "没有可撤回的期末变更。");

export function periodEndExecutionWindow(effectiveAt: Date, now: Date) {
  const effectiveMs = effectiveAt.getTime();
  const nowMs = now.getTime();
  const executeAt = new Date(Math.max(nowMs, effectiveMs - PERIOD_END_EXECUTION_LEAD_MS));
  const cancelDeadlineAt = new Date(effectiveMs - PERIOD_END_CANCEL_GUARD_MS);
  return { executeAt, cancelDeadlineAt, canExecute: nowMs < cancelDeadlineAt.getTime(), providerSafe: effectiveMs - nowMs > PERIOD_END_PROVIDER_SAFETY_MS };
}

export function periodEndChangeInFlight(row: { state?: string; effective_projection_at?: DateTime | null }) {
  return Boolean(row && (
    ["pending", "executing", "retryable"].includes(row.state ?? "")
    || (row.state === "applied" && row.effective_projection_at == null)
  ));
}
function changeId(subscriptionId: string) {
  return new RecordId("paddle_period_end_change", subscriptionId);
}

function millis(value: DateTime | Date) {
  return value instanceof Date ? value.getTime() : value.toDate().getTime();
}

export function parsePeriodEndTarget(current: { planCode: string; seats: number }, input: z.infer<typeof periodEndChangeRequest>) {
  const tier = /^(team|business)_usd_(monthly|annual)$/u.exec(current.planCode);
  if (!tier || !Number.isInteger(current.seats) || current.seats < 3 || current.seats > 100) {
    throw new HttpError(409, "paddle-change-ineligible", "当前订阅不能办理期末变更。");
  }
  if (input.kind === "plan") {
    if (tier[1] !== "business" || input.tier !== "team") {
      throw new HttpError(409, "paddle-change-period-end-only", "只有 Business 降到 Team 可以预约期末生效。");
    }
    return { planCode: `team_usd_${tier[2]}`, seats: current.seats };
  }
  if (input.seats >= current.seats) {
    throw new HttpError(409, "paddle-change-period-end-only", "减席只能预约在当前账期结束时生效。");
  }
  return { planCode: current.planCode, seats: input.seats };
}

async function findTargetPrice(system: System, plan: string) {
  const [prices] = await system.query<[RecordId[]]>(`
    SELECT VALUE id FROM paddle_hosted_product_price
      WHERE record::id(id)[0] = "sandbox" AND price_code = $plan
        AND product_revision.published_at != NONE LIMIT 2;
  `, { plan }).collect();
  const key = prices?.length === 1 ? prices[0]?.id : undefined;
  if (!Array.isArray(key) || typeof key[1] !== "string" || !/^pri_[a-z0-9]{26}$/u.test(key[1])) {
    throw new HttpError(409, "paddle-change-price-unavailable", "暂时不能确认目标套餐的沙盒目录价格。");
  }
  return key[1];
}

type Pending = {
  id: RecordId;
  subscription_id: string;
  environment: PaddleEnvironment;
  workspace: RecordId;
  subject: string;
  customer_id: string;
  verified_email: string;
  old_plan: string;
  old_price: string;
  old_seats: number;
  target_plan: string;
  target_price: string;
  target_seats: number;
  effective_at: DateTime;
  execute_at: DateTime;
  cancel_deadline_at: DateTime;
  requested_by: string;
  state: "pending" | "executing" | "retryable" | "applied" | "canceled" | "failed" | "missed";
  attempts: number;
  next_attempt_at?: DateTime;
  last_error?: string;
  provider_applied_at?: DateTime;
  updated_at?: DateTime;
  effective_projection_at?: DateTime;
  change_history?: unknown[];
};

function targetMatches(snapshot: SandboxPaddleSnapshot, pending: Pending) {
  return snapshot.planCode === pending.target_plan
    && snapshot.priceId === pending.target_price && snapshot.seats === pending.target_seats;
}

function oldMatches(snapshot: SandboxPaddleSnapshot, pending: Pending) {
  return snapshot.planCode === pending.old_plan
    && snapshot.priceId === pending.old_price && snapshot.seats === pending.old_seats;
}

function dueError(error: unknown) {
  if (error instanceof HttpError) return error.code;
  return error instanceof Error ? error.name : "provider_error";
}

async function alertFailure(alert: (alert: OpsAlert) => Promise<void>, row: Pending, reason: string, severity: OpsAlert["severity"] = "critical") {
  await alert({
    key: `paddle-period-end-change:${row.subscription_id}:${reason}`,
    severity,
    title: "Paddle 期末降档或减席未生效，需人工对账",
    detail: { environment: row.environment, attempts: row.attempts, reason },
  }).catch(() => undefined);
}

export async function schedulePaddlePeriodEndChange(
  db: System,
  pending: Omit<Pending, "id" | "state" | "attempts">,
) {
  const id = changeId(pending.subscription_id);
  const immediateScope = changeAttemptParams({
    subId: pending.subscription_id,
    workspace: pending.workspace,
    subject: pending.subject,
    customerId: pending.customer_id,
  });
  let result;
  try {
    result = await retryAtomicConflict(() => db.query<unknown[]>(`
      BEGIN TRANSACTION;
      -- Track the attempt record (including absence) in this transaction; the
      -- dispatch claim checks this booking record with the same guarantee.
      ${assertImmediateChangeCanSchedule}
      LET $old = SELECT * FROM ONLY $id;
      IF $old != NONE AND ($old.workspace != $workspace OR $old.subject != $subject OR $old.customer_id != $customer_id) {
        THROW "paddle-period-end-change-conflict";
      };
      -- Once the provider call has been claimed, a new booking must not overwrite
      -- the in-flight row (RETURN false is not a transaction abort on all fork versions).
      IF $old != NONE AND $old.state = "executing" {
        THROW "paddle-period-end-change-conflict";
      };
      -- A completed projection is an auditable predecessor and may be replaced;
      -- an applied row that is still pending effective projection must be finished first.
      IF $old != NONE AND $old.state = "applied"
        AND ($old.effective_at > time::now() OR $old.effective_projection_at = NONE) {
        THROW "paddle-period-end-change-conflict";
      };
      LET $history = IF $old != NONE AND $old.state = "applied" {
        array::append($old.change_history ?? [], {
          state: $old.state,
          workspace: $old.workspace,
          subject: $old.subject,
          customer_id: $old.customer_id,
          requested_by: $old.requested_by,
          requested_at: $old.created_at,
          execute_at: $old.execute_at,
          cancel_deadline_at: $old.cancel_deadline_at,
          old_plan: $old.old_plan,
          old_price: $old.old_price,
          old_seats: $old.old_seats,
          target_plan: $old.target_plan,
          target_price: $old.target_price,
          target_seats: $old.target_seats,
          effective_at: $old.effective_at,
          applied_at: $old.applied_at,
          provider_applied_at: $old.provider_applied_at,
          effective_projection_at: $old.effective_projection_at,
          recorded_at: time::now()
        })
      } ELSE {
        $old.change_history ?? []
      };
      UPSERT $id CONTENT {
        subscription_id: $subscription_id, environment: $environment, workspace: $workspace, subject: $subject,
        customer_id: $customer_id, verified_email: $verified_email, old_plan: $old_plan, old_price: $old_price, old_seats: $old_seats,
        target_plan: $target_plan, target_price: $target_price, target_seats: $target_seats,
        effective_at: $effective_at, execute_at: $execute_at, cancel_deadline_at: $cancel_deadline_at,
        requested_by: $requested_by, state: "pending", attempts: 0,
        next_attempt_at: NONE, last_attempt_at: NONE, applied_at: NONE, provider_applied_at: NONE, canceled_at: NONE,
        last_error: NONE, effective_projection_at: NONE, change_history: $history,
        created_at: ($old.created_at ?? time::now()), updated_at: time::now()
      } RETURN VALUE id;
      COMMIT TRANSACTION;
    `, { ...immediateScope, ...pending, id }).collect(), undefined, 3);
  } catch (error) {
    if (String(error).includes("paddle-change-immediate-pending")) throw immediateChangePendingError();
    if (String(error).includes("paddle-period-end-change-conflict")) return false;
    throw error;
  }
  return confirmsChangeWrite(result, id);
}

export async function cancelPaddlePeriodEndChange(db: System, scope: {
  subscriptionId: string; workspace: RecordId; subject: string; now?: Date;
}) {
  const [rows] = await db.query<[RecordId[]]>(`
    UPDATE $id SET state = "canceled", canceled_at = time::now(), updated_at = time::now()
      WHERE state INSIDE ["pending", "retryable"]
        AND workspace = $workspace AND subject = $subject
        AND cancel_deadline_at > $now AND effective_at > $now
      RETURN VALUE id;
  `, { id: changeId(scope.subscriptionId), workspace: scope.workspace, subject: scope.subject, now: scope.now ?? new Date() }).collect();
  return rows?.length === 1;
}

export async function readPaddlePeriodEndChange(db: System, scope: {
  subscriptionId: string; workspace: RecordId; subject: string;
}) {
  const [row] = await db.query<[Pending | undefined]>(`
    SELECT * FROM ONLY $id
      WHERE workspace = $workspace AND subject = $subject;
  `, { id: changeId(scope.subscriptionId), workspace: scope.workspace, subject: scope.subject }).collect();
  return row;
}

async function countActiveMembers(system: System, workspace: RecordId) {
  const [rows] = await system.query<[{ members?: number }[]]>(`
    SELECT count() AS members FROM user_workspace_index
      WHERE workspace = $workspace AND disabled_at = NONE GROUP ALL;
  `, { workspace }).collect();
  const count = Number(rows?.[0]?.members ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) throw new HttpError(503, "paddle-change-members-unavailable", "暂时无法核对当前席位使用情况。");
  return count;
}

export function createPaddlePeriodEndChanges({
  config = env, getDb = getRootDatabaseSession, fetcher, now = () => new Date(),
}: {
  config?: Config; getDb?: BillingSessionFactory; fetcher?: PaddleFetcher; now?: () => Date;
} = {}) {
  const client = createSandboxSubscriptionClient({ environment: config.PADDLE_ENVIRONMENT, apiKey: config.PADDLE_API_KEY, fetcher });

  async function authorize(slug: string, user: SessionUser, signal: AbortSignal) {
    if (!sandboxChangeConfigured(config, slug, user)) throw new HttpError(404, "paddle-change-unavailable", "当前环境或账号未开放此入口。");
    const ctx = await authorizeSandboxSubscriptionChange({
      environment: config.PADDLE_ENVIRONMENT, user, slug, getDb, now: now(), protectedEmails: config.TEST_KIT_PROTECTED_EMAILS,
    });
    const provider: SandboxPaddleScope = {
      subId: ctx.subId, customerId: ctx.customerId, verifiedQaEmail: ctx.email, now: now(), signal,
    };
    return { ctx, provider };
  }

  return {
    async state(slug: string, user: SessionUser, signal: AbortSignal) {
      const { ctx } = await authorize(slug, user, signal);
      const row = await readPaddlePeriodEndChange(ctx.system, {
        subscriptionId: ctx.subId, workspace: ctx.workspace, subject: user.subject,
      });
      const nowDate = now();
      const deadline = row?.cancel_deadline_at ? millis(row.cancel_deadline_at) : 0;
      return {
        state: row?.state ?? null,
        inFlight: periodEndChangeInFlight(row ?? {}),
        targetPlan: row?.target_plan ?? null,
        targetSeats: row?.target_seats ?? null,
        effectiveAt: row ? toIsoDateTimeString(row.effective_at) : null,
        executeAt: row ? toIsoDateTimeString(row.execute_at) : null,
        cancelDeadlineAt: row ? toIsoDateTimeString(row.cancel_deadline_at) : null,
        effectiveProjectionAt: row?.effective_projection_at ? toIsoDateTimeString(row.effective_projection_at) : null,
        providerAppliedAt: row?.provider_applied_at ? toIsoDateTimeString(row.provider_applied_at) : null,
        cancelable: Boolean(row && ["pending", "retryable", "applied"].includes(row.state)
          && nowDate.getTime() < deadline && millis(row.effective_at) > nowDate.getTime()
          && periodEndChangeInFlight(row)),
      };
    },

    async schedule(slug: string, user: SessionUser, input: z.infer<typeof periodEndChangeRequest>, signal: AbortSignal) {
      const { ctx, provider } = await authorize(slug, user, signal);
      await rejectIfImmediateChangeInFlight(ctx.system, {
        subId: ctx.subId, workspace: ctx.workspace, subject: user.subject, customerId: ctx.customerId,
      });
      const current = await client.read(provider);
      const currentDb = await getDb("_system");
      const target = parsePeriodEndTarget(current, input);
      const members = await countActiveMembers(currentDb, ctx.workspace);
      if (target.seats < members) {
        throw new HttpError(409, "paddle-change-seats-in-use", "目标席位数不能低于当前有效成员数。");
      }
      const priceId = target.planCode === current.planCode ? current.priceId : await findTargetPrice(currentDb, target.planCode);
      const effectiveAt = new Date(current.nextBilledAt);
      const nowDate = now();
      const window = periodEndExecutionWindow(effectiveAt, nowDate);
      if (!Number.isFinite(effectiveAt.getTime()) || !window.providerSafe || !window.canExecute) {
        throw new HttpError(409, "paddle-change-period-ended", "距离账期结束不足安全窗口，不能预约期末变更。");
      }
      const scheduled = await schedulePaddlePeriodEndChange(currentDb, {
        subscription_id: ctx.subId, environment: config.PADDLE_ENVIRONMENT!, workspace: ctx.workspace,
        subject: user.subject, customer_id: ctx.customerId, verified_email: ctx.email, old_plan: current.planCode, old_price: current.priceId,
        old_seats: current.seats, target_plan: target.planCode, target_price: priceId, target_seats: target.seats,
        effective_at: new DateTime(effectiveAt), execute_at: new DateTime(window.executeAt),
        cancel_deadline_at: new DateTime(window.cancelDeadlineAt), requested_by: user.subject,
      });
      if (!scheduled) throw new HttpError(409, "paddle-change-conflict", "订阅状态已变化，请重新读取后再试。");
      return {
        state: "pending" as const, effectiveAt: effectiveAt.toISOString(), executeAt: window.executeAt.toISOString(),
        cancelDeadlineAt: window.cancelDeadlineAt.toISOString(), planCode: target.planCode, seats: target.seats,
      };
    },

    async cancel(slug: string, user: SessionUser, signal: AbortSignal) {
      const { ctx, provider } = await authorize(slug, user, signal);
      const scope = { subscriptionId: ctx.subId, workspace: ctx.workspace, subject: user.subject };
      const row = await readPaddlePeriodEndChange(ctx.system, scope);
      if (!row || !["pending", "retryable", "applied"].includes(row.state)) throw noPending();
      const nowDate = now();
      if (millis(row.cancel_deadline_at) <= nowDate.getTime() || millis(row.effective_at) <= nowDate.getTime()) {
        throw new HttpError(409, "paddle-change-cancel-window-closed", "已过撤回截止时间，不能撤回期末变更。");
      }
      const current = await client.read(provider);
      if (row.state === "pending" || row.state === "retryable") {
        if (targetMatches(current, row)) {
          const outcome = await client.restorePeriodEnd(provider, current, {
            planCode: row.old_plan, priceId: row.old_price, seats: row.old_seats, proration: "do_not_bill",
          });
          if (outcome !== "accepted") throw new HttpError(503, "paddle-change-cancel-unverified", "撤回未能核对 Paddle 状态，请稍后重试。");
          const readback = await client.read(provider);
          if (!oldMatches(readback, row)) throw new HttpError(503, "paddle-change-cancel-unverified", "撤回未能核对 Paddle 状态，请稍后重试。");
        } else if (!oldMatches(current, row)) {
          throw new HttpError(409, "paddle-change-provider-mismatch", "Paddle 当前状态与期末变更记录不一致，已停止撤回。");
        }
        const cancelDb = await getDb("_system");
        if (!await cancelPaddlePeriodEndChange(cancelDb, { ...scope, now: nowDate })) throw noPending();
        return { state: "canceled" as const };
      }
      if (!oldMatches(current, row) && !targetMatches(current, row)) {
        throw new HttpError(409, "paddle-change-provider-mismatch", "Paddle 当前状态与期末变更记录不一致，已停止撤回。");
      }
      if (oldMatches(current, row)) {
        const cancelDb = await getDb("_system");
        const [canceled] = await cancelDb.query<[RecordId[]]>(`
          UPDATE $id SET state = "canceled", canceled_at = time::now(), updated_at = time::now()
            WHERE state = "applied" AND workspace = $workspace AND subject = $subject
              AND effective_at > $now AND cancel_deadline_at > $now RETURN VALUE id;
        `, { id: changeId(ctx.subId), workspace: ctx.workspace, subject: user.subject, now: nowDate }).collect();
        if (!canceled?.length) throw noPending();
        return { state: "canceled" as const };
      }
      const outcome = await client.restorePeriodEnd(provider, current, {
        planCode: row.old_plan, priceId: row.old_price, seats: row.old_seats, proration: "do_not_bill",
      });
      if (outcome !== "accepted") throw new HttpError(503, "paddle-change-cancel-unverified", "撤回未能核对 Paddle 状态，请稍后重试。");
      const readback = await client.read(provider);
      if (!oldMatches(readback, row)) throw new HttpError(503, "paddle-change-cancel-unverified", "撤回未能核对 Paddle 状态，请稍后重试。");
      const cancelDb = await getDb("_system");
      const [canceled] = await cancelDb.query<[RecordId[]]>(`
        UPDATE $id SET state = "canceled", canceled_at = time::now(), updated_at = time::now()
          WHERE state = "applied" AND workspace = $workspace AND subject = $subject
            AND effective_at > $now AND cancel_deadline_at > $now RETURN VALUE id;
      `, { id: changeId(ctx.subId), workspace: ctx.workspace, subject: user.subject, now: nowDate }).collect();
      if (!canceled?.length) throw new HttpError(409, "paddle-change-cancel-race", "期末变更状态已变化，请重新读取。");
      return { state: "canceled" as const };
    },
  };
}

export async function runPaddlePeriodEndChangeSweep({
  config, getDb = () => getRootDatabaseSession("_system"), fetcher, now = () => new Date(), alert = sendCompanyOpsAlert,
}: {
  config: { environment?: PaddleEnvironment; apiKey?: string }; getDb?: () => Promise<System>; fetcher?: PaddleFetcher;
  now?: () => Date; alert?: (alert: OpsAlert) => Promise<void>;
}) {
  if (config.environment !== "sandbox" || !config.apiKey?.startsWith("pdl_sdbx_apikey_")) {
    return { scanned: 0, applied: 0, failed: 0, missed: 0 };
  }
  let db = await getDb();
  const clock = now();
  const client = createSandboxSubscriptionClient({ environment: config.environment, apiKey: config.apiKey, fetcher });
  let missed = 0;
  let applied = 0;
  let failed = 0;

  const retryAt = (attempts: number) => new DateTime(new Date(
    clock.getTime() + RETRY_MS[Math.min(Math.max(attempts - 1, 0), RETRY_MS.length - 1)]!,
  ).toISOString());

  const providerState = async (row: Pending) => {
    const provider: SandboxPaddleScope = {
      subId: row.subscription_id, customerId: row.customer_id, verifiedQaEmail: row.verified_email,
      now: clock, signal: AbortSignal.timeout(20_000),
    };
    const current = await client.read(provider);
    return { provider, current,
      target: targetMatches(current, row), old: oldMatches(current, row) };
  };

  const markMissed = async (row: Pending, onlyIfExpired = false) => {
    const [marked] = await db.query<[RecordId[]]>(`
      UPDATE $id SET state = "missed", last_error = "execution-window-missed", updated_at = time::now()
        WHERE state INSIDE ["pending", "retryable"]
          AND ($onlyIfExpired = false OR (cancel_deadline_at <= $now OR effective_at <= $now))
        RETURN VALUE id;
    `, { id: row.id, now: clock, onlyIfExpired }).collect();
    if (marked?.length) {
      missed++;
      await alertFailure(alert, row, "execution-window-missed");
      db = await getDb();
    }
    return Boolean(marked?.length);
  };

  const refreshPendingWindow = async (row: Pending, current: SandboxPaddleSnapshot) => {
    if (!["pending", "retryable"].includes(row.state)) return row;
    const effectiveAt = new Date(current.nextBilledAt);
    const effectiveMs = effectiveAt.getTime();
    const currentEffectiveMs = millis(row.effective_at);
    const window = Number.isFinite(effectiveMs) ? periodEndExecutionWindow(effectiveAt, clock) : undefined;
    // Only a provider billing-date change reopens the timing window. Existing
    // execute/cancel values remain authoritative when next_billed_at is unchanged.
    const changed = Number.isFinite(effectiveMs) && effectiveMs !== currentEffectiveMs;
    if (!changed) return row;
    if (!window || !window.canExecute || !window.providerSafe) {
      await markMissed(row);
      return undefined;
    }
    const [updated] = await db.query<[Pending[]]>(`
      UPDATE $id SET effective_at = $effective, execute_at = $execute,
        cancel_deadline_at = $cancel, updated_at = time::now()
        WHERE state INSIDE ["pending", "retryable"] AND effective_at = $old
      RETURN AFTER;
    `, {
      id: row.id,
      old: row.effective_at,
      effective: new DateTime(effectiveAt.toISOString()),
      execute: new DateTime(window.executeAt.toISOString()),
      cancel: new DateTime(window.cancelDeadlineAt.toISOString()),
    }).collect();
    return updated?.[0] ?? row;
  };

  const reprojectWhenEffective = async (row: Pending) => {
    // Re-read the due row under the same transaction as the database-only projection.
    // Its completion marker is the idempotency guard: two sweeps cannot both commit
    // their projection, and a rolled-back completion cannot leave a projected entitlement.
    // The retry boundary contains no provider calls or other external actions.
    try {
      await retryAtomicConflict(async () => await db.query(`BEGIN TRANSACTION;
        LET $current = SELECT * FROM ONLY $id;
        IF $current != NONE AND $current.state = "applied" AND $current.effective_at <= $now
          AND $current.effective_projection_at = NONE {
          LET $billing = SELECT * FROM ONLY billing_subscription
            WHERE subscription_id = $current.subscription_id LIMIT 1;
          IF $billing = NONE { THROW "paddle-period-end-subscription-missing"; };
          LET $plan = type::record("quota_plan_revision", $plan_key);
          LET $projection = fn::project_paddle_period_end_due($billing.id, $plan);
          IF $projection = "superseded" {
            -- Another authorized source now owns the entitlement: terminal, not an alert.
            LET $marked = UPDATE $id SET state = "canceled", canceled_at = time::now(),
              last_error = "provider-entitlement-superseded", updated_at = time::now()
              WHERE state = "applied" AND effective_at <= $now AND effective_projection_at = NONE RETURN VALUE state;
            IF $marked[0] != "canceled" { THROW "paddle-period-end-superseded-marker-not-written"; };
          } ELSE IF $projection = "canceled" {
            -- Provider cancellation/pause is a normal terminal outcome.
            LET $marked = UPDATE $id SET state = "canceled", canceled_at = time::now(), updated_at = time::now()
              WHERE state = "applied" AND effective_at <= $now AND effective_projection_at = NONE RETURN VALUE state;
            IF $marked[0] != "canceled" { THROW "paddle-period-end-canceled-marker-not-written"; };
          } ELSE IF $projection = "claimed" {
            LET $marked = UPDATE $id SET effective_projection_at = time::now(), updated_at = time::now()
              WHERE state = "applied" AND effective_at <= $now AND effective_projection_at = NONE RETURN VALUE effective_projection_at;
            IF array::len($marked) != 1 OR $marked[0] = NONE { THROW "paddle-period-end-projection-marker-not-written"; };
          } ELSE {
            THROW "paddle-period-end-projection-unconfirmed";
          };
        };
        COMMIT TRANSACTION;`, { id: row.id, now: clock, plan_key: MAX_V4_REVISION_KEY }).collect(), undefined, 6);
    } catch (error) {
      // Preserve the pre-existing domain-failure alert category; genuine database errors
      // still retain their SDK type, including a confirmed failed COMMIT or unknown outcome.
      if (error instanceof ThrownError && [
        "paddle-period-end-superseded-marker-not-written", "paddle-period-end-canceled-marker-not-written",
        "paddle-period-end-projection-marker-not-written", "paddle-period-end-projection-unconfirmed",
      ].some(message => error.message === `An error occurred: ${message}` || error.message === message)) {
        throw new Error(error.message, { cause: error });
      }
      throw error;
    }
  };

  const reprojectionFailure = async (row: Pending, error: unknown) => {
    const detail = String(error);
    const reason = detail.includes("paddle-period-end-subscription-missing")
      ? "effective-reprojection-subscription-missing"
      : `effective-reprojection-${dueError(error)}`;
    await alertFailure(alert, row, reason, "critical");
  };

  const markRetryOrFailure = async (row: Pending, reason: string) => {
    if (row.attempts >= MAX_ATTEMPTS) {
      const [marked] = await db.query<[RecordId[]]>(`
        UPDATE $id SET state = "failed", last_error = $error, updated_at = time::now()
          WHERE state = "executing" RETURN VALUE id;
      `, { id: row.id, error: reason }).collect();
      if (marked?.length) {
        failed++;
        await alertFailure(alert, row, reason);
      }
      return;
    }
    try {
      await db.query(`
        UPDATE $id SET state = "retryable", next_attempt_at = $next, last_error = $error, updated_at = time::now()
          WHERE state = "executing";
      `, { id: row.id, next: retryAt(row.attempts), error: reason }).collect();
    } catch {
      // Keep executing for the recovery pass; a later tick will read Paddle first.
      await alertFailure(alert, row, "retry-state-write-failed", "critical");
    }
  };

  const recoverExecuting = async (row: Pending) => {
    try {
      const observed = await providerState(row);
      // providerState 访问 Paddle 后再写回，避免复用等待期间被淘汰的会话。
      db = await getDb();
      if (observed.target) {
        const [stored] = await db.query<[RecordId[]]>(`
          UPDATE $id SET state = "applied", applied_at = (applied_at ?? time::now()),
            provider_applied_at = (provider_applied_at ?? time::now()), last_error = NONE, updated_at = time::now()
            WHERE state = "executing" RETURN VALUE id;
        `, { id: row.id }).collect();
        if (stored?.length) {
          applied++;
          if (row.effective_at && millis(row.effective_at) <= clock.getTime()) {
            try {
              await reprojectWhenEffective(row);
            } catch (error) {
              await reprojectionFailure(row, error);
            }
          }
        }
        return;
      }
      if (observed.old) {
        if (millis(row.cancel_deadline_at) <= clock.getTime() || millis(row.effective_at) <= clock.getTime()) {
          const [marked] = await db.query<[RecordId[]]>(`
            UPDATE $id SET state = "missed", last_error = "execution-window-missed", updated_at = time::now()
              WHERE state = "executing" RETURN VALUE id;
          `, { id: row.id }).collect();
          if (marked?.length) {
            missed++;
            await alertFailure(alert, row, "execution-window-missed");
          }
        } else {
          await markRetryOrFailure(row, "provider-still-old");
        }
        return;
      }
      await markRetryOrFailure(row, "provider-state-mismatch");
    } catch {
      // Do not guess after an unknown provider result. Keep executing and let the
      // next recovery tick read Paddle again, while emitting a deduplicated alert.
      await alertFailure(alert, row, "executing-recovery-read-failed", "critical");
    }
  };

  // Reconcile an interrupted provider call before claiming new rows. This also
  // handles rows whose deadline passed while the process was down.
  const staleAt = new Date(clock.getTime() - EXECUTING_TIMEOUT_MS);
  const [executing] = await db.query<[Pending[]]>(`
    SELECT * FROM paddle_period_end_change
      WHERE state = "executing"
        AND (updated_at <= $stale OR cancel_deadline_at <= $now OR effective_at <= $now);
  `, { stale: staleAt, now: clock }).collect();
  for (const row of executing ?? []) await recoverExecuting(row);

  // A provider renewal/next_billed_at adjustment can arrive after a pending
  // booking. Re-read every mutable row before expiry/claim checks so the three
  // application-owned boundaries move together. Executing/applied rows are
  // intentionally excluded and retain their audited times.
  const [pendingRows] = await db.query<[Pending[]]>(`
    SELECT * FROM paddle_period_end_change
      WHERE state INSIDE ["pending", "retryable"] LIMIT 20;
  `).collect();
  for (const row of pendingRows ?? []) {
    try {
      const observed = await providerState(row);
      await refreshPendingWindow(row, observed.current);
    } catch {
      // The normal execution path will retain its existing retry/readback
      // behavior if Paddle cannot be read during this refresh pass.
    }
  }

  // Once effective_at is reached, do not depend on a second Paddle webhook:
  // reproject the already-verified provider state from the current snapshot.
  const [dueApplied] = await db.query<[Pending[]]>(`
    SELECT * FROM paddle_period_end_change
      WHERE state = "applied" AND effective_at <= $now AND effective_projection_at = NONE;
  `, { now: clock }).collect();
  for (const row of dueApplied ?? []) {
    try {
      await reprojectWhenEffective(row);
    } catch (error) {
      await reprojectionFailure(row, error);
    }
  }

  // Include executing in the missed query. Any such row is reconciled above
  // (provider read first); rows that remain unknown are intentionally retained.
  const [expired] = await db.query<[Pending[]]>(`
    SELECT * FROM paddle_period_end_change
      WHERE state INSIDE ["pending", "retryable", "executing"]
        AND (cancel_deadline_at <= $now OR effective_at <= $now);
  `, { now: clock }).collect();
  for (const row of expired ?? []) {
    if (row.state === "executing") {
      await recoverExecuting(row);
      continue;
    }
    await markMissed(row, true);
  }

  const [rows] = await db.query<[Pending[]]>(`
    SELECT * FROM paddle_period_end_change
      WHERE state INSIDE ["pending", "retryable"] AND execute_at <= $now AND cancel_deadline_at > $now
        AND (next_attempt_at = NONE OR next_attempt_at <= $now) AND attempts < $max
      LIMIT 20;
  `, { now: clock, max: MAX_ATTEMPTS }).collect();

  for (const row of rows ?? []) {
    const [claimed] = await db.query<[Pending[]]>(`
      UPDATE $id SET state = "executing", attempts = attempts + 1,
        last_attempt_at = time::now(), updated_at = time::now()
        WHERE state INSIDE ["pending", "retryable"] AND execute_at <= $now AND cancel_deadline_at > $now
          AND (next_attempt_at = NONE OR next_attempt_at <= $now) AND attempts < $max
      RETURN AFTER;
    `, { id: row.id, max: MAX_ATTEMPTS, now: clock }).collect();
    const active = claimed?.[0];
    if (!active) continue;

    let outcome: ApplyOutcome = "unknown";
    let reason = "provider-not-verified";
    let providerResultUnknown = false;
    try {
      // Recheck current membership before every provider PATCH; a new member
      // must never be silently pushed below the scheduled seat count.
      const members = await countActiveMembers(db, active.workspace);
      if (members > active.target_seats) {
        await db.query(`
          UPDATE $id SET state = "failed", last_error = "members-exceed-target", updated_at = time::now()
            WHERE state = "executing";
        `, { id: active.id }).collect();
        await alertFailure(alert, active, "members-exceed-target");
        db = await getDb();
        failed++;
        continue;
      }
      const observed = await providerState(active);
      // providerState 访问 Paddle 后再写回，避免复用等待期间被淘汰的会话。
      db = await getDb();
      if (observed.target) {
        outcome = "accepted";
        reason = "provider-already-target";
      } else if (observed.old) {
        outcome = await client.applyPeriodEnd(observed.provider, observed.current, {
          planCode: active.target_plan, priceId: active.target_price, seats: active.target_seats, proration: "do_not_bill",
        });
        reason = outcome === "accepted" ? "applied" : "provider-apply-" + outcome;
        if (outcome === "accepted") {
          const after = await client.read(observed.provider);
          if (!targetMatches(after, active)) {
            outcome = "unknown";
            providerResultUnknown = true;
            reason = "provider-readback-mismatch";
          }
        } else if (outcome === "unknown") {
          const after = await client.read(observed.provider);
          if (targetMatches(after, active)) {
            outcome = "accepted";
            reason = "readback-target";
          } else {
            providerResultUnknown = true;
          }
        }
      } else {
        reason = "provider-state-mismatch";
      }
      // apply/readback 也可能跨越会话淘汰窗口，状态写回前重新取会话。
      db = await getDb();
    } catch (error) {
      outcome = "unknown";
      providerResultUnknown = true;
      reason = dueError(error);
      db = await getDb();
    }

    if (outcome === "accepted") {
      try {
        const [stored] = await db.query<[RecordId[]]>(`
          UPDATE $id SET state = "applied", applied_at = time::now(), provider_applied_at = time::now(),
            updated_at = time::now(), last_error = NONE WHERE state = "executing" RETURN VALUE id;
        `, { id: active.id }).collect();
        if (stored?.length) {
          applied++;
          if (millis(active.effective_at) <= clock.getTime()) {
            try {
              await reprojectWhenEffective(active);
            } catch (error) {
              await reprojectionFailure(active, error);
            }
          }
        }
      } catch {
        // The row stays executing and will be recovered by reading Paddle first.
        await alertFailure(alert, active, "applied-state-write-failed", "critical");
      }
      continue;
    }

    if (providerResultUnknown && active.attempts >= MAX_ATTEMPTS) {
      // A third PATCH/readback with an unknown result must remain recoverable:
      // the next sweep reads Paddle before deciding, rather than claiming failed.
      await db.query(`
        UPDATE $id SET last_error = $error, updated_at = time::now()
          WHERE state = "executing";
      `, { id: active.id, error: reason }).collect().catch(() => undefined);
      await alertFailure(alert, active, "provider-result-unknown-retained-executing", "critical");
      continue;
    }
    await markRetryOrFailure(active, reason);
  }
  return { scanned: rows?.length ?? 0, applied, failed, missed };
}

export function startPaddlePeriodEndChangeLoop(config: { environment?: PaddleEnvironment; apiKey?: string }, deps: {
  fetcher?: PaddleFetcher; now?: () => number; alert?: (alert: OpsAlert) => Promise<void>;
  getDb?: () => Promise<System>;
} = {}) {
  if (config.environment !== "sandbox" || !config.apiKey?.startsWith("pdl_sdbx_apikey_")) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    try {
      await runPaddlePeriodEndChangeSweep({
        config, fetcher: deps.fetcher, now: () => new Date(deps.now?.() ?? Date.now()),
        alert: deps.alert, getDb: deps.getDb,
      });
    } catch (error) {
      if (!controller.signal.aborted) console.error("[paddle-period-end] sweep failed", { reason: dueError(error) });
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(() => void tick(), LOOP_MS);
    }
  };
  void tick();
  return { stop() { controller.abort(); if (timer) clearTimeout(timer); } };
}
