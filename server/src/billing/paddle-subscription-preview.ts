import { z } from "zod";
import { HttpError } from "../http-error";
import { PADDLE_API_ORIGINS, type PaddleEnvironment, type PaddleFetcher } from "./paddle-api";
import { checkPaddleLivePrice, recurringHostedPrices } from "./paddle-live-payment";

const subId = z.string().regex(/^sub_[a-z0-9]{26}$/u);
const custId = z.string().regex(/^ctm_[a-z0-9]{26}$/u);
const priceId = z.string().regex(/^pri_[a-z0-9]{26}$/u);
const qaEmail = z.email().regex(/^[a-z0-9][a-z0-9._+-]*@qa\.maplayer\.top$/u);
const instant = z.iso.datetime({ offset: true });
const minorUnits = z.string().regex(/^(0|[1-9]\d{0,17})$/u);
const price = z.object({
  id: priceId,
  type: z.literal("standard"),
  status: z.literal("active"),
  tax_mode: z.literal("external"),
  unit_price: z.object({ amount: minorUnits, currency_code: z.literal("USD") }),
  custom_data: z.object({ plan_code: z.string() }),
  billing_cycle: z.object({ interval: z.enum(["month", "year"]), frequency: z.literal(1) }),
  quantity: z.object({ minimum: z.int().positive(), maximum: z.int().positive() }),
});
const subscriptionProof = z.object({
  customer_id: custId, status: z.enum(["active", "past_due", "paused", "canceled", "trialing"]), collection_mode: z.literal("automatic"),
  currency_code: z.literal("USD"), updated_at: instant, next_billed_at: instant,
  scheduled_change: z.null(),
  current_billing_period: z.object({ starts_at: instant, ends_at: instant }),
  items: z.tuple([z.object({ quantity: z.int(), recurring: z.literal(true), price })]),
});
const subscription = subscriptionProof.extend({ id: subId });
const customer = z.object({ id: custId, email: z.email(), status: z.literal("active") });
const quoteTerms = z.object({
  details: z.object({ totals: z.object({
    currency_code: z.literal("USD"), grand_total: minorUnits, credit_to_balance: minorUnits,
  }) }),
}).nullable();
// Paddle's preview response is not the subscription entity: the scoped URL identifies the subscription.
const preview = subscriptionProof.extend({
  id: subId.optional(),
  immediate_transaction: quoteTerms,
  next_transaction: quoteTerms,
  recurring_transaction_details: z.object({
    totals: z.object({ currency_code: z.literal("USD"), total: minorUnits }),
  }),
});

export type SandboxPaddleScope = Readonly<{ subId: string; customerId: string; verifiedQaEmail: string; signal: AbortSignal; now: Date }>;
export type SandboxPaddleSnapshot = Readonly<{ planCode: string; priceId: string; seats: number; providerRevision: string; nextBilledAt: string }>;
export type SandboxPaddleTarget = Readonly<{
  planCode: string; priceId: string; seats: number;
  /** Caller derives this from approved server-side policy. It must not be populated from user input. */
  proration: "prorated_immediately" | "do_not_bill";
}>;

const unavailable = () => new HttpError(503, "paddle-change-unavailable", "暂时无法核对沙盒订阅。");
const notEligible = () => new HttpError(409, "paddle-change-ineligible", "当前订阅不能从此处变更。");
const quoteMismatch = () => new HttpError(409, "paddle-change-preview-mismatch", "Paddle 返回的报价不一致，请重新核对。");

function validateSubscriptionProof(
  row: z.infer<typeof subscriptionProof>,
  scope: SandboxPaddleScope,
) {
  if (row.customer_id !== scope.customerId) throw notEligible();
  if (row.status === "past_due") throw new HttpError(409, "paddle-change-past-due", "Paddle 订阅处于逾期状态，未执行期末变更。");
  if (row.status !== "active") throw notEligible();
  const now = scope.now.getTime();
  const start = Date.parse(row.current_billing_period.starts_at);
  const end = Date.parse(row.current_billing_period.ends_at);
  const next = Date.parse(row.next_billed_at);
  if (!Number.isFinite(now) || start > now || end <= now || next - now <= 30 * 60 * 1_000) throw notEligible();
  const accepted = checkPaddleLivePrice(row, "subscription", false, false);
  if (!accepted.price) throw notEligible();
  return accepted.price;
}

function validateSubscription(
  row: z.infer<typeof subscription>,
  scope: SandboxPaddleScope,
) {
  if (row.id !== scope.subId) throw notEligible();
  return validateSubscriptionProof(row, scope);
}

export type ApplyOutcome = "accepted" | "payment_declined" | "permission_denied" | "unknown";

function immediateChangeBody(target: SandboxPaddleTarget) {
  return {
    items: [{ price_id: target.priceId, quantity: target.seats }],
    proration_billing_mode: target.proration, on_payment_failure: "prevent_change",
  };
}

/** Narrow adapter for a sandbox account: read, preview and apply an approved immediate increase. */
export function createSandboxSubscriptionClient({
  environment, apiKey, fetcher = fetch,
}: { environment: PaddleEnvironment | undefined; apiKey: string | undefined; fetcher?: PaddleFetcher }) {
  // Scope is supplied after the application has checked the current member and the tenant's billing binding.
  function assertScope(scope: SandboxPaddleScope) {
    if (environment !== "sandbox" || !apiKey?.startsWith("pdl_sdbx_apikey_")
      || apiKey.length === "pdl_sdbx_apikey_".length) throw unavailable();
    if (!subId.safeParse(scope.subId).success || !custId.safeParse(scope.customerId).success
      || !qaEmail.safeParse(scope.verifiedQaEmail).success) throw notEligible();
  }

  async function request<T>(
    route: "/subscriptions" | "/customers" | "/prices", id: string,
    signal: AbortSignal, schema: z.ZodType<T>, payload?: object,
  ): Promise<T> {
    const url = new URL(`${route}/${id}${payload ? "/preview" : ""}`, PADDLE_API_ORIGINS.sandbox);
    let response: Response;
    try {
      response = await fetcher(url, {
        method: payload ? "PATCH" : "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1",
          ...(payload ? { "Content-Type": "application/json" } : {}),
        },
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
    } catch {
      throw unavailable();
    }
    if (!response.ok) throw unavailable();
    const parsed = await response.json().catch(() => undefined);
    const checked = z.object({ data: schema }).safeParse(parsed);
    if (!checked.success) throw payload ? quoteMismatch() : notEligible();
    return checked.data.data;
  }

  return {
    async read(scope: SandboxPaddleScope): Promise<SandboxPaddleSnapshot> {
      assertScope(scope);
      const [row, owner] = await Promise.all([
        request("/subscriptions", scope.subId, scope.signal, subscription),
        request("/customers", scope.customerId, scope.signal, customer),
      ]);
      if (owner.id !== scope.customerId || owner.email.toLowerCase() !== scope.verifiedQaEmail) throw notEligible();
      const accepted = validateSubscription(row, scope);
      return { planCode: accepted.planCode, priceId: accepted.priceId, seats: accepted.quantity,
        providerRevision: row.updated_at, nextBilledAt: row.next_billed_at };
    },
    async preview(scope: SandboxPaddleScope, current: SandboxPaddleSnapshot, target: SandboxPaddleTarget) {
      assertScope(scope);
      const before = recurringHostedPrices.find((entry) => entry.plan_code === current.planCode);
      const after = recurringHostedPrices.find((entry) => entry.plan_code === target.planCode);
      if (!before?.billing_cycle || !after?.billing_cycle || before.billing_cycle.interval !== after.billing_cycle.interval
        || !Number.isInteger(target.seats) || target.seats < after.quantity.minimum || target.seats > after.quantity.maximum
        || (target.planCode === current.planCode && (target.seats === current.seats || target.priceId !== current.priceId))
        || !priceId.safeParse(target.priceId).success
        || target.proration !== "prorated_immediately") throw notEligible();
      const catalogPrice = await request("/prices", target.priceId, scope.signal, price);
      if (catalogPrice.id !== target.priceId || catalogPrice.custom_data.plan_code !== target.planCode
        || catalogPrice.unit_price.amount !== after.unit_price.amount || catalogPrice.billing_cycle.interval !== after.billing_cycle.interval
        || target.seats < catalogPrice.quantity.minimum || target.seats > catalogPrice.quantity.maximum) throw notEligible();
      const data = await request("/subscriptions", scope.subId, scope.signal, preview, immediateChangeBody(target));
      if ((data.id !== undefined && data.id !== scope.subId) || data.customer_id !== scope.customerId) throw quoteMismatch();
      const confirmed = validateSubscriptionProof(data, scope);
      if (confirmed.priceId !== target.priceId || confirmed.planCode !== target.planCode || confirmed.quantity !== target.seats
        || data.next_billed_at !== current.nextBilledAt) throw quoteMismatch();
      return {
        currency: data.currency_code,
        unitMinor: data.items[0].price.unit_price.amount,
        immediateDueMinor: data.immediate_transaction?.details.totals.grand_total ?? "0",
        immediateCreditMinor: data.immediate_transaction?.details.totals.credit_to_balance ?? "0",
        nextDueMinor: data.next_transaction?.details.totals.grand_total ?? null,
        recurringMinor: data.recurring_transaction_details.totals.total,
      };
    },
    async apply(scope: SandboxPaddleScope, current: SandboxPaddleSnapshot, target: SandboxPaddleTarget): Promise<ApplyOutcome> {
      assertScope(scope);
      const samePlanIncrease = target.planCode === current.planCode && target.priceId === current.priceId && target.seats > current.seats;
      const planIncrease = /^team_usd_(monthly|annual)$/u.test(current.planCode)
        && current.planCode.replace(/^team_/u, "business_") === target.planCode && target.seats === current.seats;
      if ((!samePlanIncrease && !planIncrease) || !Number.isInteger(target.seats) || target.seats < 3 || target.seats > 100
          || !priceId.safeParse(target.priceId).success || target.proration !== "prorated_immediately") throw notEligible();
      const url = new URL("/subscriptions/" + scope.subId, PADDLE_API_ORIGINS.sandbox);
      try {
        // One dispatch only. Paddle does not offer an idempotency key for arbitrary updates.
        // Browser disconnect does not abort an admitted mutation or cause a new attempt.
        const response = await fetcher(url, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1", "Content-Type": "application/json" },
          redirect: "error", signal: AbortSignal.timeout(14_000),
          body: JSON.stringify(immediateChangeBody(target)),
        });
        if (response.status === 401 || response.status === 403) return "permission_denied";
        const body = await response.json().catch(() => undefined);
        if (response.status === 400) {
          const code = z.object({ error: z.object({ type: z.literal("request_error"), code: z.string() }) })
            .safeParse(body).data?.error.code;
          if (code === "subscription_payment_declined" || code === "subscription_missing_payment_method_cannot_update") return "payment_declined";
        }
        if (response.status !== 200) return "unknown";
        const parsed = z.object({ data: subscription }).safeParse(body);
        if (!parsed.success) return "unknown";
        const accepted = validateSubscription(parsed.data.data, scope);
        return accepted.priceId === target.priceId && accepted.planCode === target.planCode && accepted.quantity === target.seats
          ? "accepted" : "unknown";
      } catch {
        return "unknown";
      }
    },
    /** Apply an approved period-end reduction without a proration charge. The caller only invokes this at the period boundary. */
    async applyPeriodEnd(scope: SandboxPaddleScope, current: SandboxPaddleSnapshot, target: SandboxPaddleTarget): Promise<ApplyOutcome> {
      assertScope(scope);
      const sameInterval = target.planCode.endsWith("_monthly") === current.planCode.endsWith("_monthly");
      const reduction = target.seats <= current.seats && (target.seats < current.seats || target.planCode !== current.planCode);
      const businessToTeam = /^business_usd_(monthly|annual)$/u.test(current.planCode)
        && /^team_usd_(monthly|annual)$/u.test(target.planCode)
        && current.planCode.endsWith(target.planCode.slice("team_usd".length));
      if ((!reduction && !businessToTeam) || !sameInterval || !Number.isInteger(target.seats)
        || target.seats < 3 || target.seats > 100 || !priceId.safeParse(target.priceId).success
        || target.proration !== "do_not_bill") return "permission_denied";
      const url = new URL("/subscriptions/" + scope.subId, PADDLE_API_ORIGINS.sandbox);
      try {
        const response = await fetcher(url, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1", "Content-Type": "application/json" },
          redirect: "error", signal: AbortSignal.timeout(14_000),
          body: JSON.stringify(immediateChangeBody(target)),
        });
        if (response.status === 401 || response.status === 403) return "permission_denied";
        const body = await response.json().catch(() => undefined);
        if (response.status === 400) {
          const code = z.object({ error: z.object({ type: z.literal("request_error"), code: z.string() }) })
            .safeParse(body).data?.error.code;
          if (code === "subscription_payment_declined" || code === "subscription_missing_payment_method_cannot_update") return "payment_declined";
        }
        if (response.status !== 200) return "unknown";
        const parsed = z.object({ data: subscription }).safeParse(body);
        if (!parsed.success) return "unknown";
        const accepted = validateSubscription(parsed.data.data, scope);
        return accepted.priceId === target.priceId && accepted.planCode === target.planCode && accepted.quantity === target.seats
          ? "accepted" : "unknown";
      } catch {
        return "unknown";
      }
    },
    /** Restore a period-end reduction before the cancellation deadline, then require a strict provider readback. */
    async restorePeriodEnd(scope: SandboxPaddleScope, current: SandboxPaddleSnapshot, target: SandboxPaddleTarget): Promise<ApplyOutcome> {
      assertScope(scope);
      const sameInterval = target.planCode.endsWith("_monthly") === current.planCode.endsWith("_monthly");
      if (!sameInterval || !Number.isInteger(target.seats) || target.seats < 3 || target.seats > 100
        || !priceId.safeParse(target.priceId).success || target.proration !== "do_not_bill") return "permission_denied";
      const url = new URL("/subscriptions/" + scope.subId, PADDLE_API_ORIGINS.sandbox);
      try {
        const response = await fetcher(url, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1", "Content-Type": "application/json" },
          redirect: "error", signal: AbortSignal.timeout(14_000),
          body: JSON.stringify(immediateChangeBody(target)),
        });
        if (response.status === 401 || response.status === 403) return "permission_denied";
        const body = await response.json().catch(() => undefined);
        if (response.status === 400) {
          const code = z.object({ error: z.object({ type: z.literal("request_error"), code: z.string() }) })
            .safeParse(body).data?.error.code;
          if (code === "subscription_payment_declined" || code === "subscription_missing_payment_method_cannot_update") return "payment_declined";
        }
        if (response.status !== 200) return "unknown";
        const parsed = z.object({ data: subscription }).safeParse(body);
        if (!parsed.success) return "unknown";
        const accepted = validateSubscription(parsed.data.data, scope);
        return accepted.priceId === target.priceId && accepted.planCode === target.planCode && accepted.quantity === target.seats
          ? "accepted" : "unknown";
      } catch {
        return "unknown";
      }
    },
  };
}
