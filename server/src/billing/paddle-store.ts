import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";
import { restoreHostedWorkspaceWrites } from "./hosted-write-recovery";
import { toStringRecordId } from "../db/surreal-values";
import { utcCalendarYearAfter } from "@surreal-ck/shared/billing-date";
import type { PaddleLiveReviewReason } from "@surreal-ck/shared/ops-legal-billing";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import { env, type ServerEnv } from "../env";
import { sendCompanyOpsAlert, sendOpsAlert } from "../ops-alert/ops-alert";
import { deliveryPaymentFacts, parseDeliveryPurchase, paymentReversal } from "./paddle-delivery-payment";
import { paddleHostedEnvironment, paddleTimestamp, type PaddleEnvironment } from "./paddle-api";
import { paddleCheckoutClaimId } from "./paddle-checkout";
import { parseDeliveryLicenseRenewal } from "./paddle-license-renewal";
import { annualHostedPrices, checkPaddleLivePrice, recurringHostedPrices } from "./paddle-live-payment";

export type { PaddleEnvironment } from "./paddle-api";

const object = z.record(z.string(), z.unknown());
const paddleDateTime = paddleTimestamp;
const eventSchema = z.object({
  event_id: z.string().min(1),
  event_type: z.string().min(1),
  occurred_at: paddleTimestamp,
  notification_id: z.string().min(1),
  data: object,
});

export const paddleCountryCode = z.string().regex(/^[A-Z]{2}$/u);
export const paddleBillingData = z.object({
  id: z.string().min(1),
  customer_id: z.string().nullish(),
  address_id: z.string().nullish().catch(undefined),
  subscription_id: z.string().nullish().catch(undefined),
  origin: z.string().nullish().catch(undefined),
  address: z.object({ country_code: paddleCountryCode.optional() }).nullish().catch(undefined),
  billing_details: z.object({
    address: z.object({ country_code: paddleCountryCode.optional() }).nullish(),
  }).nullish().catch(undefined),
});
export function embeddedBillingCountry(data: z.infer<typeof paddleBillingData>): string | undefined {
  return data.billing_details?.address?.country_code ?? data.address?.country_code;
}

const stateSchema = paddleBillingData.extend({
  status: z.string().min(1),
  currency_code: z.string().nullish(),
  custom_data: object.nullish(),
  details: z.object({ totals: object.nullish() }).nullish(),
});

const subscriptionDetails = z.object({
  items: z.array(z.unknown()).catch([]),
  current_billing_period: z.object({ starts_at: paddleDateTime, ends_at: paddleDateTime }).nullish().catch(undefined),
  scheduled_change: z.object({ action: z.enum(["pause", "cancel"]), effective_at: paddleDateTime }).nullish().catch(undefined),
});
const recurringItem = z.object({
  quantity: z.unknown(),
  recurring: z.literal(true),
  price: z.object({
    id: z.string().regex(/^pri_[a-z0-9]+$/u),
    type: z.literal("standard"),
    custom_data: z.object({ plan_code: z.string() }),
    billing_cycle: z.object({ interval: z.string(), frequency: z.number() }),
  }),
});

function hostedSubscriptionSnapshot(data: Record<string, unknown>, checkoutPlan: unknown) {
  const details = subscriptionDetails.parse(data);
  const matches = details.items.flatMap((value) => {
    const { data: item } = recurringItem.safeParse(value);
    if (!item) return [];
    const catalogPrice = recurringHostedPrices.find((price) => price.plan_code === item.price.custom_data.plan_code
      && price.billing_cycle?.interval === item.price.billing_cycle.interval
      && price.billing_cycle.frequency === item.price.billing_cycle.frequency);
    return catalogPrice ? [{ item, catalogPrice }] : [];
  });
  const match = matches.length === 1 ? matches[0] : undefined;
  const seatQuantity = match && z.int().min(match.catalogPrice.quantity.minimum)
    .max(match.catalogPrice.quantity.maximum).safeParse(match.item.quantity).data;
  const period = details.current_billing_period;
  const validPeriod = period && period.starts_at.nanoseconds < period.ends_at.nanoseconds ? period : undefined;
  return {
    hosted_candidate: matches.length > 0 || recurringHostedPrices.some((price) => price.plan_code === checkoutPlan),
    hosted_price_code: match?.catalogPrice.plan_code,
    hosted_price_id: details.items.length === 1 ? match?.item.price.id : undefined,
    seat_quantity: seatQuantity,
    current_period_start: validPeriod?.starts_at,
    current_period_end: validPeriod?.ends_at,
    scheduled_end_at: details.scheduled_change?.effective_at,
  };
}

const oneTimePriceItem = z.object({
  quantity: z.unknown(),
  price: z.object({
    id: z.string().regex(/^pri_[a-z0-9]+$/u),
    type: z.literal("standard"),
    custom_data: z.object({ plan_code: z.string() }),
    unit_price: z.object({ currency_code: z.literal("CNY") }),
    billing_cycle: z.null(),
  }),
});

function calendarYearAfter(start: DateTime): DateTime {
  const next = utcCalendarYearAfter(start.toDate());
  // 保留通知的亚毫秒精度。
  return new DateTime([
    Math.floor(next.getTime() / 1_000),
    Number(start.nanoseconds % 1_000_000_000n),
  ]);
}

export function hostedAnnualSnapshot({ event, state }: PaddleEvent, liveCandidate = false) {
  if (state?.kind !== "transaction") return;
  const { data } = state;
  if (event.event_type !== "transaction.completed" || data.status !== "completed" || event.data.subscription_id !== null) return;
  const items = Array.isArray(event.data.items) ? event.data.items : [];
  const matches = items.flatMap((value) => {
    const { data: item } = oneTimePriceItem.safeParse(value);
    if (!item) return [];
    const catalogPrice = annualHostedPrices.find((price) => price.plan_code === item.price.custom_data.plan_code);
    return catalogPrice ? [{ item, catalogPrice }] : [];
  });
  if (!liveCandidate && !matches.length && !annualHostedPrices.some((price) => price.plan_code === data.custom_data?.plan_code)) return;

  const match = items.length === 1 && data.currency_code === "CNY" ? matches[0] : undefined;
  const seatQuantity = match && z.int().min(match.catalogPrice.quantity.minimum)
    .max(match.catalogPrice.quantity.maximum).safeParse(match.item.quantity).data;
  return {
    latest_event_id: event.event_id,
    hosted_candidate: true,
    hosted_price_code: match?.catalogPrice.plan_code,
    hosted_price_id: match?.item.price.id,
    hosted_customer_id: data.customer_id ?? undefined,
    seat_quantity: seatQuantity,
    current_period_start: event.occurred_at,
    current_period_end: calendarYearAfter(event.occurred_at),
  };
}

function eventForStorage(event: z.infer<typeof eventSchema>) {
  const { data: customData } = object.safeParse(event.data.custom_data);
  if (!customData || !Object.hasOwn(customData, "workspace_claim_token")) return event;
  delete customData.workspace_claim_token;
  return { ...event, data: { ...event.data, custom_data: customData } };
}

type PaddleEvent = {
  event: z.infer<typeof eventSchema>;
  state?: { kind: "transaction" | "subscription"; data: z.infer<typeof stateSchema> };
};

export function parsePaddleEvent(input: unknown): PaddleEvent | null {
  const { data: event } = eventSchema.safeParse(input);
  if (!event) return null;

  const [kind] = event.event_type.split(".");
  if (kind !== "transaction" && kind !== "subscription") return { event };
  const { data } = stateSchema.safeParse(event.data);
  return data ? { event, state: { kind, data } } : null;
}

export type PaddleReview = { purchaseId: string; reason: PaddleLiveReviewReason; eventId: string };

type PendingClaimPayment = {
  environment: PaddleEnvironment;
  subscriptionId?: string;
  transactionId: string;
  customerId: string;
  currency: string;
  amountMinor: string;
};

export function alertPaddleReview(review: PaddleReview, alert = sendOpsAlert) {
  return alert({
    key: `paddle-live-review:${review.purchaseId}`,
    severity: "warning",
    title: review.reason === "product_mapping_missing" ? "Paddle 托管价格缺少商用套餐映射" : "Paddle 正式环境自动开通需要人工复核",
    detail: review,
  });
}
const initialTransactionId = z.string().regex(/^txn_[a-z0-9]+$/u);

async function markPendingClaimAlert(
  db: Pick<SurrealSession, "query">,
  billing: RecordId,
  environment: PaddleEnvironment,
  signal?: AbortSignal,
): Promise<PendingClaimPayment | undefined> {
  // 两条并发 webhook 各自提交后才读两份证据，避免在入账快照中互相看不到。
  const results = await db.query<(PendingClaimPayment | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $pending = SELECT subscription_id, customer_id FROM ONLY $billing
      WHERE quota_state = "pending_claim" AND quota_claim = NONE AND pending_claim_alerted_at = NONE
      AND status IN ["active", "completed"];
    LET $payment = IF $pending != NONE AND $pending.customer_id != NONE {
      IF $pending.subscription_id != NONE {
        SELECT transaction_id, currency, totals, occurred_at FROM ONLY billing_transaction
          WHERE environment = $environment AND subscription_id = $pending.subscription_id
            AND customer_id = $pending.customer_id AND status = "completed"
          ORDER BY occurred_at, transaction_id LIMIT 1;
      } ELSE {
        SELECT transaction_id, currency, totals FROM ONLY $billing WHERE status = "completed";
      };
    };
    LET $amount = $payment.totals.grand_total ?? $payment.totals.total;
    LET $detail = IF $payment != NONE AND type::is_string($amount) AND string::matches($amount, '^[0-9]+$')
      AND $payment.currency != NONE {
      UPDATE $billing SET pending_claim_alerted_at = time::now() RETURN NONE;
      {
        environment: $environment, subscriptionId: $pending.subscription_id,
        transactionId: $payment.transaction_id, customerId: $pending.customer_id,
        currency: $payment.currency, amountMinor: $amount
      };
    };
    RETURN $detail;
    COMMIT TRANSACTION; /* redact */
  `, { billing, environment })
    .signal(signal)
    .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict })
    .collect();
  return results.find(detail => detail?.transactionId);
}

export function createPaddleEventStore(
  getDb: () => Promise<Pick<SurrealSession, "query">> = () => getRootDatabaseSession("_system"),
  {
    liveAutoProvision = env.PADDLE_LIVE_AUTO_PROVISION, alert = sendOpsAlert, alertPendingClaim = sendCompanyOpsAlert,
  }: {
    liveAutoProvision?: ServerEnv["PADDLE_LIVE_AUTO_PROVISION"];
    alert?: typeof sendOpsAlert;
    alertPendingClaim?: typeof sendCompanyOpsAlert;
  } = {},
) {
  return async (environment: PaddleEnvironment, paddleEvent: PaddleEvent, signal?: AbortSignal) => {
    const { event, state } = paddleEvent;
    const table = state?.kind === "transaction" ? "billing_transaction" : "billing_subscription";
    const data = state?.data;
    const stateId = data ? new RecordId(table, [environment, data.id]) : undefined;
    const payment = (event.event_type === "transaction.paid" && data?.status === "paid") ||
      (event.event_type === "transaction.completed" && data?.status === "completed") ? data : undefined;
    const billingCountry = payment && embeddedBillingCountry(payment);
    const licenseRenewal = event.event_type === "transaction.completed"
      ? parseDeliveryLicenseRenewal(event.data, event.occurred_at, data?.custom_data)
      : undefined;
    const lookupAt = payment && ((payment.customer_id && payment.address_id) || (billingCountry && payment.subscription_id))
      ? new DateTime() : undefined;
    const planCode = (state?.kind === "transaction" && parseDeliveryPurchase(event.data)?.plan)
      || data?.custom_data?.plan_code;
    const hostedEnvironment = paddleHostedEnvironment(environment, liveAutoProvision);
    const adjustment = hostedEnvironment !== undefined && ["adjustment.created", "adjustment.updated"].includes(event.event_type)
      ? paymentReversal.safeParse(event.data).data : undefined;
    const hostedReversal = adjustment && (adjustment.action === "chargeback" ||
      (adjustment.action === "refund" && event.data.type === "full"))
      ? new RecordId("billing_transaction", [environment, adjustment.transaction_id]) : undefined;
    const live = hostedEnvironment === "production";
    const projectsSubscription = hostedEnvironment !== undefined && state?.kind === "subscription";
    const tokenId = paddleCheckoutClaimId(data?.custom_data?.workspace_claim_token);
    const liveSubscription = live && projectsSubscription ? checkPaddleLivePrice(event.data, "subscription", tokenId !== undefined) : undefined;
    const liveBindingPrice = liveSubscription?.candidate ? checkPaddleLivePrice(event.data, "subscription", false, false) : undefined;
    const initialId = live && event.event_type === "subscription.created" ? initialTransactionId.safeParse(event.data.transaction_id).data : undefined;
    const liveCheckout = initialId ? new RecordId("paddle_live_subscription_payment", initialId) : undefined;
    const completed = event.event_type === "transaction.completed" && data?.status === "completed";
    const liveCompleted = live && completed;
    const oneTime = event.data.subscription_id === null;
    const livePayment = liveCompleted ? checkPaddleLivePrice(event.data, oneTime ? "annual_payment" : "recurring_payment", tokenId !== undefined) : undefined;
    const annual = hostedEnvironment ? hostedAnnualSnapshot(paddleEvent, livePayment?.candidate) : undefined;
    const paidSubscriptionId = hostedEnvironment && completed ? data?.subscription_id : undefined;
    const pendingClaimBilling = paidSubscriptionId
      ? new RecordId("billing_subscription", [environment, paidSubscriptionId])
      : projectsSubscription || annual ? stateId : undefined;
    const liveProof = livePayment && {
      event_id: event.event_id,
      occurred_at: event.occurred_at,
      customer_id: data?.customer_id ?? undefined,
      subscription: data?.subscription_id ? new RecordId("billing_subscription", [environment, data.subscription_id]) : undefined,
      claim_id: tokenId,
      price_id: livePayment.price?.priceId,
      plan_code: livePayment.price?.planCode,
      seat_quantity: livePayment.price?.quantity,
      currency: livePayment.price?.currency,
      issue: livePayment.issue,
    };
    const livePaymentId = liveProof && data && !oneTime && (livePayment?.candidate || data.subscription_id)
      ? new RecordId("paddle_live_subscription_payment", data.id) : undefined;
    const subscription = projectsSubscription ? hostedSubscriptionSnapshot(event.data, planCode) : undefined;
    const snapshot = data && {
      [state?.kind === "transaction" ? "transaction_id" : "subscription_id"]: data.id,
      status: data.status,
      customer_id: data.customer_id ?? undefined,
      currency: data.currency_code ?? undefined,
      totals: data.details?.totals ?? undefined,
      plan_code: typeof planCode === "string" ? planCode : undefined,
      ...(state?.kind === "transaction" ? { subscription_id: data.subscription_id ?? undefined } : {}),
      occurred_at: event.occurred_at,
      environment,
      ...(subscription ? {
        ...subscription,
        latest_event_id: event.event_id,
        ...(liveSubscription?.candidate ? {
          hosted_candidate: true,
          live_catalog_issue: liveSubscription.issue,
          live_price_id: liveSubscription.price?.priceId,
          live_binding_issue: liveBindingPrice?.issue,
        } : {}),
      } : {}),
    };

    const db = await getDb();
    // 唯一键冲突时 INSERT IGNORE 返回空数组。事件与快照在同一事务中提交。
    const results = await db.query<({ review?: PaddleReview; recovery?: unknown; needsWriteRecovery: boolean } | undefined)[]>(`
      BEGIN TRANSACTION;
      LET $inserted = (INSERT IGNORE INTO billing_event $event RETURN VALUE id);
      LET $review = IF $inserted != [] {
        LET $review = IF $stateId != NONE {
          LET $inherited = IF $inheritsCountry {
            (SELECT VALUE billing_country FROM billing_transaction
              WHERE environment = $environment AND subscription_id = $snapshot.subscription_id AND billing_country != NONE
              ORDER BY occurred_at LIMIT 1)[0]
          };
          LET $billing = { billing_country: $stateId.billing_country ?? $billingCountry ?? $inherited };
          IF $projectsSubscription {
            LET $previous = SELECT quota_claim, quota_state, auto_review_reason, live_initial_payment,
              pending_claim_alerted_at FROM ONLY $stateId;
            LET $advanced = (UPSERT $stateId CONTENT object::extend(object::extend($snapshot, $billing), $previous ?? {})
              WHERE occurred_at < $event.occurred_at RETURN VALUE id);
            LET $linked = $liveCheckout != NONE AND $previous.live_initial_payment = NONE;
            IF $linked {
              UPSERT $liveCheckout SET subscription = subscription ?? $stateId RETURN NONE;
              UPDATE $stateId SET live_initial_payment = $liveCheckout RETURN NONE;
            };
            IF $advanced != [] OR $linked {
              fn::project_paddle_webhook_quota($stateId, $planRevision, $tokenId, NONE);
            };
          } ELSE IF $transaction {
            UPSERT $stateId MERGE object::extend($snapshot, $billing) WHERE occurred_at < $event.occurred_at RETURN NONE;
            IF $annual != NONE AND (SELECT VALUE latest_event_id FROM ONLY $stateId) = NONE {
              IF $live OR ($annual.seat_quantity != NONE AND $annual.hosted_customer_id != NONE) {
                UPDATE $stateId MERGE $annual RETURN NONE;
                fn::project_paddle_webhook_quota($stateId, $planRevision, $tokenId, $liveProof);
              } ELSE {
                UPDATE $stateId SET hosted_candidate = true, quota_state = "pending_claim" RETURN NONE;
                NONE;
              };
            } ELSE IF $livePaymentId != NONE AND $livePaymentId.evidence = NONE {
              LET $linked = (UPSERT ONLY $livePaymentId SET evidence = $liveProof RETURN VALUE subscription);
              IF $linked != NONE AND $linked.live_initial_payment = $livePaymentId AND $linked.quota_claim = NONE {
                fn::project_paddle_webhook_quota($linked, $planRevision, NONE, NONE);
              };
            };
          } ELSE {
            -- 停用时只更新通用账单列，保留已经写入的认领及复核记录。
            LET $projection = SELECT latest_event_id, hosted_candidate, hosted_price_code, hosted_price_id, seat_quantity,
              current_period_start, current_period_end, scheduled_end_at, quota_claim, quota_state,
              auto_review_reason, live_initial_payment, live_catalog_issue, live_price_id, live_binding_issue,
              pending_claim_alerted_at FROM ONLY $stateId;
            UPSERT $stateId CONTENT object::extend(object::extend($snapshot, $billing), $projection ?? {})
              WHERE occurred_at < $event.occurred_at RETURN NONE;
            NONE;
          };
        };
        IF $deliveryId != NONE {
          LET $reversed = fn::delivery_payment_reversed($delivery.environment, $delivery.provider_order_id);
          INSERT INTO delivery_order {
            id: $deliveryId,
            environment: $delivery.environment,
            provider_order_id: $delivery.provider_order_id,
            paddle_customer_id: $delivery.paddle_customer_id,
            plan_code: $delivery.plan_code,
            billing_country: $delivery.billing_country,
            legal_set: $delivery.legal_set,
            checkout_terms_version: $delivery.checkout_terms_version,
            state: "paid",
            payment_status: IF $reversed { "reversed" } ELSE { "paid" },
            paid_at: $event.occurred_at
          } ON DUPLICATE KEY UPDATE paid_at = paid_at RETURN NONE;
        };
        IF $reversedDeliveryId != NONE {
          UPDATE $reversedDeliveryId SET payment_status = "reversed" RETURN NONE;
          UPDATE $reversedLicenseRenewalId SET reversed_at = reversed_at ?? $event.occurred_at,
            status = IF status = "pending" AND updates_until = NONE { "reversed" } ELSE { status }
          RETURN NONE;
        };
        IF $licenseRenewal != NONE {
          fn::queue_delivery_license_renewal($environment, $event.event_id, $licenseRenewal);
        };
        $review;
      };
      IF $inserted != [] AND $hostedReversal != NONE {
        LET $payment = SELECT transaction_id, subscription_id, occurred_at, customer_id FROM ONLY $hostedReversal;
        LET $item = SELECT id, workspace, subscription FROM ONLY quota_subscription_item
          WHERE status = "active"
            AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"]
            AND subscription.provider = "paddle:" + $environment
            AND subscription.provider_customer_id = $payment.customer_id
            AND (subscription.provider_transaction_id = $payment.transaction_id OR (
              $payment.subscription_id != NONE AND subscription.provider_subscription_id = $payment.subscription_id
              AND $payment.occurred_at >= subscription.current_period_start
              AND $payment.occurred_at <= subscription.current_period_end
            ))
          LIMIT 1;
        IF $payment != NONE AND $item != NONE {
          UPDATE $item.subscription SET
            status = IF $event.data.action = "chargeback" { "canceled" } ELSE { "paused" },
            canceled_at = IF $event.data.action = "chargeback" { $event.occurred_at } ELSE { canceled_at },
            grace_until = NONE, revision += 1 RETURN NONE;
          UPDATE $item.id SET status = "ended", ended_reason = $event.data.action, revision += 1 RETURN NONE;
          UPDATE $item.workspace SET paddle_quota_refresh_event = $event.event_id RETURN NONE;
        };
      };
      ${workspaceWriteStateProjectionSql(`(SELECT VALUE id FROM ONLY workspace WHERE paddle_quota_refresh_event = $event.event_id AND status = "active" LIMIT 1)
        ?? (IF $projectsSubscription OR $annual != NONE { $stateId.quota_claim.workspace } ELSE { NONE })`, "defer")}
      RETURN { review: $review, recovery: $writeTarget, needsWriteRecovery: $needsWriteRecovery };
      COMMIT TRANSACTION; /* redact */
    `, {
      event: { ...eventForStorage(event), environment, billing_country_lookup_at: lookupAt }, stateId, snapshot, billingCountry,
      environment, inheritsCountry: state?.kind === "subscription", projectsSubscription,
      hostedReversal,
      transaction: state?.kind === "transaction", annual, tokenId, licenseRenewal,
      live, liveCheckout, liveProof, livePaymentId,
      planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
      ...deliveryPaymentFacts({ environment, eventType: event.event_type, data: event.data, billingCountry, customData: data?.custom_data }),
    })
      .signal(signal)
      .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict })
      .collect();
    const outcome = results.find((result) => result && typeof result === "object" && "needsWriteRecovery" in result);
    if (!outcome) throw new Error("Paddle webhook transaction missing outcome");
    if (outcome.needsWriteRecovery) {
      const recovery = toStringRecordId(outcome.recovery);
      if (!recovery) throw new Error("Paddle webhook transaction missing recovery workspace");
      await restoreHostedWorkspaceWrites(db, recovery, event.event_id, signal);
    }
    const review = outcome.review;
    if (review) void alertPaddleReview(review, alert);
    const pendingClaim = pendingClaimBilling && await markPendingClaimAlert(db, pendingClaimBilling, environment, signal);
    if (pendingClaim) {
      void alertPendingClaim({
        key: `paddle-pending-claim:${environment}:${pendingClaim.subscriptionId ?? pendingClaim.transactionId}`,
        severity: "info",
        title: "Paddle 付款待认领",
        detail: pendingClaim,
      });
    }
    return { billingCountryQueued: lookupAt !== undefined };
  };
}
