import type { SessionUser } from "@surreal-ck/shared";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { HttpError } from "../http-error";
import { getRootDatabaseSession } from "../db/root-connection";
import { dateTimeTimestamp, toIsoDateTimeString } from "../db/surreal-values";
import { sendCompanyOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";
import { env, type ServerEnv } from "../env";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { authorizeSandboxSubscriptionChange } from "./paddle-subscription-change-scope";
import { sandboxChangeConfigured } from "./paddle-subscription-change";
import { sandboxChangeRequest } from "./paddle-subscription-change-plan";
import {
  createSandboxSubscriptionClient,
  type SandboxPaddleScope,
  type SandboxPaddleSnapshot,
  type SandboxPaddleTarget,
  type ApplyOutcome,
} from "./paddle-subscription-preview";
import type { PaddleEnvironment, PaddleFetcher } from "./paddle-api";
import type { BillingSessionFactory } from "./workspace-billing";

type System = Pick<SurrealSession, "query">;
type Config = Pick<ServerEnv, "PADDLE_ENVIRONMENT" | "PADDLE_API_KEY" | "PADDLE_SANDBOX_CHANGE_QA_SCOPE" | "TEST_KIT_PROTECTED_EMAILS">;

export const periodEndChangeRequest = sandboxChangeRequest;
const MAX_ATTEMPTS = 3;
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
const LOOP_MS = 5 * 60_000;
const dueWindowMs = 60 * 60_000;
const noPending = () => new HttpError(409, "paddle-change-no-pending", "没有可撤回的期末变更。");

function changeId(subscriptionId: string) {
  return new RecordId("paddle_period_end_change", subscriptionId);
}

function samePlanPeriod(plan: string, other: string) {
  return plan.endsWith("_monthly") === other.endsWith("_monthly");
}

function parseTarget(current: { planCode: string; seats: number }, input: z.infer<typeof periodEndChangeRequest>) {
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
  requested_by: string;
  state: "pending" | "executing" | "retryable" | "applied" | "canceled" | "failed";
  attempts: number;
  next_attempt_at?: DateTime;
  last_error?: string;
};

function dbScope(ctx: Awaited<ReturnType<typeof authorizeSandboxSubscriptionChange>>, subject: string) {
  return { workspace: ctx.workspace, subject, subId: ctx.subId, customerId: ctx.customerId };
}

function targetMatches(snapshot: SandboxPaddleSnapshot, pending: Pending) {
  return snapshot.planCode === pending.target_plan
    && snapshot.priceId === pending.target_price && snapshot.seats === pending.target_seats;
}

function isReduction(current: SandboxPaddleSnapshot, target: SandboxPaddleTarget) {
  return target.seats < current.seats || target.planCode !== current.planCode;
}

function dueError(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 200) : "provider_error";
}

export async function schedulePaddlePeriodEndChange(
  db: System,
  pending: Omit<Pending, "id" | "state" | "attempts">,
) {
  const id = changeId(pending.subscription_id);
  const result = await retryAtomicConflict(() => db.query<[boolean]>(`
    BEGIN TRANSACTION;
    LET $old = SELECT * FROM ONLY $id;
    IF $old != NONE AND ($old.workspace != $workspace OR $old.subject != $subject OR $old.customer_id != $customer_id) {
      RETURN false;
    };
    UPSERT $id CONTENT {
      subscription_id: $subscription_id, environment: $environment, workspace: $workspace, subject: $subject,
      customer_id: $customer_id, verified_email: $verified_email, old_plan: $old_plan, old_price: $old_price, old_seats: $old_seats,
      target_plan: $target_plan, target_price: $target_price, target_seats: $target_seats,
      effective_at: $effective_at, requested_by: $requested_by, state: "pending", attempts: 0,
      next_attempt_at: NONE, last_attempt_at: NONE, applied_at: NONE, canceled_at: NONE,
      last_error: NONE, created_at: ($old.created_at ?? time::now()), updated_at: time::now()
    } RETURN NONE;
    COMMIT TRANSACTION;
    RETURN true;
  `, { id, ...pending, workspace: pending.workspace, subject: pending.subject, customer_id: pending.customer_id }), undefined, 3);
  return result.includes(true);
}

export async function cancelPaddlePeriodEndChange(db: System, scope: {
  subscriptionId: string; workspace: RecordId; subject: string;
}) {
  const [rows] = await db.query<[RecordId[]]>(`
    UPDATE $id SET state = "canceled", canceled_at = time::now(), updated_at = time::now()
      WHERE state = "pending" AND workspace = $workspace AND subject = $subject
      RETURN VALUE id;
  `, { id: changeId(scope.subscriptionId), workspace: scope.workspace, subject: scope.subject }).collect();
  return rows?.length === 1;
}

export async function readPaddlePeriodEndChange(db: System, scope: {
  subscriptionId: string; workspace: RecordId; subject: string;
}) {
  const [row] = await db.query<[Pending | undefined]>(`
    SELECT * FROM ONLY $id
      WHERE workspace = $workspace AND subject = $subject
        AND state INSIDE ["pending", "executing", "retryable"];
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
  config = env, getDb = getRootDatabaseSession, fetcher, now = () => new Date(), alert = sendCompanyOpsAlert,
}: {
  config?: Config; getDb?: BillingSessionFactory; fetcher?: PaddleFetcher; now?: () => Date; alert?: (alert: OpsAlert) => Promise<void>;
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
      const row = await readPaddlePeriodEndChange(ctx.system, dbScope(ctx, user.subject));
      return {
        state: row?.state ?? null,
        targetPlan: row?.target_plan ?? null,
        targetSeats: row?.target_seats ?? null,
        effectiveAt: row ? toIsoDateTimeString(row.effective_at) : null,
        cancelable: row?.state === "pending",
      };
    },

    async schedule(slug: string, user: SessionUser, input: z.infer<typeof periodEndChangeRequest>, signal: AbortSignal) {
      const { ctx, provider } = await authorize(slug, user, signal);
      const current = await client.read(provider);
      const target = parseTarget(current, input);
      const members = await countActiveMembers(ctx.system, ctx.workspace);
      if (target.seats < members) {
        throw new HttpError(409, "paddle-change-seats-in-use", "目标席位数不能低于当前有效成员数。");
      }
      const priceId = target.planCode === current.planCode ? current.priceId : await findTargetPrice(ctx.system, target.planCode);
      const effectiveAt = new Date(current.nextBilledAt);
      if (!Number.isFinite(effectiveAt.getTime()) || effectiveAt.getTime() <= now().getTime()) {
        throw new HttpError(409, "paddle-change-period-ended", "当前账期已结束，请重新读取订阅后再试。");
      }
      const scheduled = await schedulePaddlePeriodEndChange(ctx.system, {
        subscription_id: ctx.subId, environment: config.PADDLE_ENVIRONMENT!, workspace: ctx.workspace,
        subject: user.subject, customer_id: ctx.customerId, verified_email: ctx.email, old_plan: current.planCode, old_price: current.priceId,
        old_seats: current.seats, target_plan: target.planCode, target_price: priceId, target_seats: target.seats,
        effective_at: new DateTime(effectiveAt), requested_by: user.subject,
      });
      if (!scheduled) throw new HttpError(409, "paddle-change-conflict", "订阅状态已变化，请重新读取后再试。");
      return { state: "pending" as const, effectiveAt: effectiveAt.toISOString(), planCode: target.planCode, seats: target.seats };
    },

    async cancel(slug: string, user: SessionUser, signal: AbortSignal) {
      const { ctx } = await authorize(slug, user, signal);
      if (!await cancelPaddlePeriodEndChange(ctx.system, { subscriptionId: ctx.subId, workspace: ctx.workspace, subject: user.subject })) throw noPending();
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
  if (config.environment !== "sandbox" || !config.apiKey?.startsWith("pdl_sdbx_apikey_")) return { scanned: 0, applied: 0, failed: 0 };
  const db = await getDb();
  const [rows] = await db.query<[Pending[]]>(`
    SELECT * FROM paddle_period_end_change
      WHERE state INSIDE ["pending", "retryable"] AND effective_at <= time::now()
        AND (next_attempt_at = NONE OR next_attempt_at <= time::now()) AND attempts < $max
      LIMIT 20;
  `, { max: MAX_ATTEMPTS }).collect();
  let applied = 0, failed = 0;
  for (const row of rows ?? []) {
    const [claimed] = await db.query<[Pending[]]>(`
      UPDATE $id SET state = "executing", attempts = attempts + 1,
        last_attempt_at = time::now(), updated_at = time::now()
        WHERE state INSIDE ["pending", "retryable"] AND effective_at <= time::now()
          AND (next_attempt_at = NONE OR next_attempt_at <= time::now()) AND attempts < $max
      RETURN AFTER;
    `, { id: row.id, max: MAX_ATTEMPTS }).collect();
    if (!claimed?.[0]) continue;
    let outcome: ApplyOutcome = "unknown";
    try {
      const provider: SandboxPaddleScope = {
        subId: row.subscription_id, customerId: row.customer_id, verifiedQaEmail: row.verified_email,
        now: now(), signal: AbortSignal.timeout(20_000),
      };
      const client = createSandboxSubscriptionClient({ environment: config.environment, apiKey: config.apiKey, fetcher });
      const current = await client.read(provider);
      if (targetMatches(current, row)) {
        outcome = "accepted";
      } else if (current.planCode !== row.old_plan || current.priceId !== row.old_price || current.seats !== row.old_seats) {
        outcome = "unknown";
      } else {
        outcome = await client.applyPeriodEnd(provider, current, {
          planCode: row.target_plan, priceId: row.target_price, seats: row.target_seats, proration: "do_not_bill",
        });
        if (outcome === "unknown") {
          const after = await client.read(provider);
          if (targetMatches(after, row)) outcome = "accepted";
        }
      }
    } catch (error) {
      outcome = "unknown";
      console.error("[paddle-period-end] provider/read failed", { reason: dueError(error) });
    }
    const next = now();
    if (outcome === "accepted") {
      await db.query(`
        UPDATE $id SET state = "applied", applied_at = time::now(), updated_at = time::now(), last_error = NONE
          WHERE state = "executing";
      `, { id: row.id }).catch(() => undefined);
      applied++;
      continue;
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      await db.query(`
        UPDATE $id SET state = "failed", last_error = $error, updated_at = time::now() WHERE state = "executing";
      `, { id: row.id, error: "Paddle period-end change could not be verified" }).catch(() => undefined);
      await alert({
        key: "paddle-period-end-change-failed:" + row.subscription_id,
        severity: "critical",
        title: "Paddle 期末降档或减席失败，需人工对账",
        detail: { environment: row.environment, attempts: row.attempts },
      }).catch(() => undefined);
      failed++;
    } else {
      await db.query(`
        UPDATE $id SET state = "retryable", next_attempt_at = $next, last_error = $error, updated_at = time::now()
          WHERE state = "executing";
      `, { id: row.id, next: new DateTime(next.getTime() + RETRY_MS[Math.min(row.attempts - 1, RETRY_MS.length - 1)]), error: "Paddle period-end update not yet verified" }).catch(() => undefined);
    }
  }
  return { scanned: rows?.length ?? 0, applied, failed };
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
