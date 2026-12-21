import type { SessionUser } from "@surreal-ck/shared";
import { DateTime, RecordId } from "surrealdb";
import { z } from "zod";
import { HttpError } from "../http-error";
import { getRootDatabaseSession } from "../db/root-connection";
import { dateTimeTimestamp } from "../db/surreal-values";
import { sendCompanyOpsAlert } from "../ops-alert/ops-alert";
import { env, type ServerEnv } from "../env";
import {
  claimChangeDispatch, getLatestChangeAttempt, recordChangeOutcome, saveChangeQuote, type ChangeAttempt, type ChangeScope,
} from "./paddle-subscription-change-attempt";
import { matchesConfirmedUpgradeQuote, pickImmediateChange, sandboxChangeRequest, validateChargedUpgradeQuote } from "./paddle-subscription-change-plan";
import { authorizeSandboxSubscriptionChange } from "./paddle-subscription-change-scope";
import {
  createSandboxSubscriptionClient, type SandboxPaddleScope, type SandboxPaddleSnapshot, type SandboxPaddleTarget, type ApplyOutcome,
} from "./paddle-subscription-preview";
import type { BillingSessionFactory } from "./workspace-billing";
import type { PaddleFetcher } from "./paddle-api";

const previewMs = 90_000;
export const sandboxChangeConfirm = z.strictObject({ quoteId: z.uuid(), confirm: z.literal(true) });

type Config = Pick<ServerEnv, "PADDLE_ENVIRONMENT" | "PADDLE_API_KEY" | "PADDLE_SANDBOX_CHANGE_QA_SCOPE" | "TEST_KIT_PROTECTED_EMAILS">;

export function sandboxChangeConfigured(config: Config, slug: string, user: SessionUser) {
  return config.PADDLE_ENVIRONMENT === "sandbox"
    && config.PADDLE_SANDBOX_CHANGE_QA_SCOPE === user.subject + ":" + slug
    && user.raw.email_verified === true && !!user.email?.trim().toLowerCase().endsWith("@qa.maplayer.top")
    && !!config.PADDLE_API_KEY?.startsWith("pdl_sdbx_apikey_");
}

const conflict = () => new HttpError(409, "paddle-change-refresh-required", "报价或订阅状态已变化，请重新预览；未重复提交。");
const pending = () => new HttpError(409, "paddle-change-pending", "上次变更还在核对。请先查看结果，不要再次提交。");

export function createSandboxSubscriptionChanges({
  config = env, getDb = getRootDatabaseSession, fetcher, now = () => new Date(), alert = sendCompanyOpsAlert,
}: {
  config?: Config; getDb?: BillingSessionFactory; fetcher?: PaddleFetcher; now?: () => Date; alert?: typeof sendCompanyOpsAlert;
} = {}) {
  const client = createSandboxSubscriptionClient({ environment: config.PADDLE_ENVIRONMENT, apiKey: config.PADDLE_API_KEY, fetcher });
  async function authorize(slug: string, user: SessionUser, signal: AbortSignal) {
    if (!sandboxChangeConfigured(config, slug, user)) {
      throw new HttpError(404, "paddle-change-unavailable", "当前环境或账号未开放此入口。");
    }
    const ctx = await authorizeSandboxSubscriptionChange({
      environment: config.PADDLE_ENVIRONMENT, user, slug, getDb, now: now(), protectedEmails: config.TEST_KIT_PROTECTED_EMAILS,
    });
    const scope: ChangeScope = { workspace: ctx.workspace, subject: user.subject, subId: ctx.subId, customerId: ctx.customerId };
    const provider: SandboxPaddleScope = { subId: scope.subId, customerId: scope.customerId, verifiedQaEmail: ctx.email, now: now(), signal };
    return { ctx, scope, provider };
  }

  async function findTargetPrice(system: ChangeContext["ctx"]["system"], plan: string) {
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

  type ChangeContext = Awaited<ReturnType<typeof authorize>>;
  type PeriodEndChangeGuard = {
    state: string;
    old_plan: string;
    target_plan: string;
    old_seats: number;
    target_seats: number;
    effective_at?: DateTime;
    effective_projection_at?: DateTime;
  };

  async function rejectIfPeriodEndChangePending(system: ChangeContext["ctx"]["system"], scope: ChangeScope) {
    // The subscription id is the ownership boundary. Do not filter by the
    // current caller's subject: an applied row awaiting effective projection
    // must block an immediate change even if the owner/session changed.
    const [row] = await system.query<[PeriodEndChangeGuard | undefined]>(
      `SELECT state, old_plan, target_plan, old_seats, target_seats,
          effective_at, effective_projection_at FROM ONLY $id;`,
      { id: new RecordId("paddle_period_end_change", scope.subId) },
    ).collect();
    // A no-op historical row carries no plan/seat change and must not block an
    // unrelated immediate operation. An applied row without its effective
    // projection is still in-flight, including after effective_at.
    const pending = row && (
      ["pending", "executing", "retryable"].includes(row.state)
      || (row.state === "applied"
        && (row.effective_at === undefined || row.effective_at > new DateTime(now())
          || row.effective_projection_at === undefined))
    );
    if (pending && row && (row.target_plan !== row.old_plan || row.target_seats !== row.old_seats)) {
      throw new HttpError(409, "paddle-change-period-end-pending", "已有期末套餐或席位变更待生效，请先完成或撤回。");
    }
  }

  function matchesLocal(local: ChangeContext["ctx"], current: SandboxPaddleSnapshot) {
    return local.planCode === current.planCode && local.seats === current.seats
      && local.priceId === current.priceId;
  }

  return {
    async state(slug: string, user: SessionUser, signal: AbortSignal) {
      const { ctx, scope } = await authorize(slug, user, signal);
      const attempt = await getLatestChangeAttempt(ctx.system, scope);
      const outcome = attempt?.settled ? "applied" as const : attempt?.row.state === "quoted" ? null : attempt?.row.state ?? null;
      return { state: outcome, activePlan: ctx.planCode, seats: ctx.seats };
    },

    async preview(slug: string, user: SessionUser, change: z.infer<typeof sandboxChangeRequest>, signal: AbortSignal) {
      const { ctx, scope, provider } = await authorize(slug, user, signal);
      const requested = pickImmediateChange(ctx, change);
      await rejectIfPeriodEndChangePending(ctx.system, scope);
      const attempt = await getLatestChangeAttempt(ctx.system, scope);
      if (attempt && !attempt.settled && ["dispatching", "accepted", "unknown"].includes(attempt.row.state)) throw pending();
      const current = await client.read(provider);
      if (!matchesLocal(ctx, current)) throw conflict();
      const targetDb = await getDb("_system");
      const target: SandboxPaddleTarget = { ...requested,
        priceId: requested.planCode === current.planCode ? current.priceId : await findTargetPrice(targetDb, requested.planCode),
        proration: "prorated_immediately",
      };
      const amount = await client.preview(provider, current, target);
      validateChargedUpgradeQuote(amount);
      const expires = new Date(now().getTime() + previewMs);
      const quoteId = crypto.randomUUID();
      const quoteDb = await getDb("_system");
      if (!await saveChangeQuote(quoteDb, scope, {
        workspace: scope.workspace, subject: scope.subject, customer_id: scope.customerId, quote_id: quoteId, expires_at: new DateTime(expires),
        billing_event_id: ctx.latestEventId, provider_revision: current.providerRevision,
        old_price: current.priceId, old_plan: current.planCode, old_seats: current.seats, old_next_bill: current.nextBilledAt,
        new_price: target.priceId, new_plan: target.planCode, new_seats: target.seats,
        immediate_minor: amount.immediateDueMinor, next_minor: amount.nextDueMinor!, recurring_minor: amount.recurringMinor,
        confirmed_currency: amount.currency, confirmed_unit_minor: amount.unitMinor,
        state: "quoted",
      })) throw pending();
      return {
        quoteId, expiresAt: expires.toISOString(), effective: "immediately" as const, currency: amount.currency,
        planCode: target.planCode, seats: target.seats,
        dueNowMinor: amount.immediateDueMinor, nextDueMinor: amount.nextDueMinor!,
        recurringMinor: amount.recurringMinor, nextBilledAt: current.nextBilledAt,
      };
    },

    async confirm(slug: string, user: SessionUser, quoteId: string, signal: AbortSignal) {
      const { ctx, scope, provider } = await authorize(slug, user, signal);
      const attempt = await getLatestChangeAttempt(ctx.system, scope);
      if (!attempt || attempt.row.quote_id !== quoteId) throw conflict();
      const quote: ChangeAttempt = attempt.row;
      if (quote.state !== "quoted") return { state: attempt.settled ? "applied" as const : quote.state };
      if (dateTimeTimestamp(quote.expires_at) <= now().getTime() || quote.billing_event_id !== ctx.latestEventId) throw conflict();
      // Recheck application-owned period-end reductions immediately before any
      // provider write. A quote can outlive a separately scheduled reduction.
      await rejectIfPeriodEndChangePending(ctx.system, scope);
      const current = await client.read(provider);
      if (!matchesLocal(ctx, current) || current.providerRevision !== quote.provider_revision
        || current.priceId !== quote.old_price || current.planCode !== quote.old_plan || current.seats !== quote.old_seats
        || current.nextBilledAt !== quote.old_next_bill) throw conflict();
      const target: SandboxPaddleTarget = {
        priceId: quote.new_price, planCode: quote.new_plan, seats: quote.new_seats, proration: "prorated_immediately",
      };
      // Revalidate scope again at the dispatch boundary (membership and test-kit expiry may change during a quote).
      const { ctx: currentCtx, scope: currentScope } = await authorize(slug, user, signal);
      if (signal.aborted || currentCtx.latestEventId !== ctx.latestEventId || currentScope.subId !== scope.subId
        || currentScope.customerId !== scope.customerId || String(currentScope.workspace) !== String(scope.workspace)) throw conflict();
      await rejectIfPeriodEndChangePending(currentCtx.system, currentScope);
      // Paddle recalculates at dispatch; this limits the re-preview, not the provider's final charge.
      const fresh = await client.preview(provider, current, target).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 409) throw conflict();
        throw error;
      });
      validateChargedUpgradeQuote(fresh);
      if (!matchesConfirmedUpgradeQuote({
        immediateMinor: quote.immediate_minor, nextMinor: quote.next_minor, recurringMinor: quote.recurring_minor,
        currency: quote.confirmed_currency, unitMinor: quote.confirmed_unit_minor,
      }, fresh)) throw conflict();
      if (signal.aborted) throw conflict();
      if (!await claimChangeDispatch(currentCtx.system, scope, quoteId, ctx.latestEventId)) throw pending();

      // The final guard is deliberately after the dispatch claim and before
      // Paddle PATCH. If a period-end row won the race, settle this quote as a
      // local denial so it cannot remain stuck in dispatching.
      try {
        await rejectIfPeriodEndChangePending(currentCtx.system, currentScope);
      } catch (error) {
        await recordChangeOutcome(currentCtx.system, scope, quoteId, "permission_denied").catch(() => undefined);
        throw error;
      }

      let outcome: ApplyOutcome;
      try { outcome = await client.apply(provider, current, target); }
      catch { outcome = "unknown"; }
      // Paddle 调用期间 root session 可能被 LRU 淘汰。外部调用返回后重新取得
      // _system 会话，避免把已关闭的会话用于最终写回。
      try {
        const outcomeDb = await getDb("_system");
        await recordChangeOutcome(outcomeDb, scope, quoteId, outcome);
      }
      catch { outcome = "unknown"; } // leave the permanent dispatch guard in place; no failed-receipt retry.
      if (outcome === "unknown") void alert({
        key: "paddle-sandbox-change-unconfirmed:" + scope.subId,
        severity: "warning", title: "Paddle 沙盒订阅变更结果待核对",
        detail: { environment: "sandbox", kind: "subscription_change_outcome_unknown" },
      });
      return { state: outcome };
    },
  };
}
