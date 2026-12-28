import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";
import { invalidateHostedTranscriptionQuotas } from "../meeting/hosted-transcription-quota";
import { restoreHostedWorkspaceWrites } from "./hosted-write-recovery";
import { toStringRecordId } from "../db/surreal-values";
import { utcCalendarYearAfter } from "@surreal-ck/shared/billing-date";
import type { PaddleLiveReviewReason } from "@surreal-ck/shared/ops-legal-billing";
import { DateTime, RecordId, StringRecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import { env, type ServerEnv } from "../env";
import { deliverCompanyOpsAlert, sendCompanyOpsAlert, sendOpsAlert } from "../ops-alert/ops-alert";
import { entitlementOperationId } from "../quota/entitlement-refresh";
import { dispatchPaddleChargebackAlerts, revokeChargebackEntitlements, settleChargebackQuota } from "./paddle-chargeback";
import { dispatchDuplicateSubscriptionAlerts } from "./paddle-duplicate-subscription-alert";
import { deliveryPaymentFacts, parseDeliveryPurchase } from "./paddle-delivery-payment";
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
    scheduled_action: details.scheduled_change?.action,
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

export type PaddleEvent = {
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


/** 从可靠收件箱重建已验签事件；claim token 不落库，处理所需的哈希引用由状态行单独传入。 */
export function paddleEventFromStorage(row: Readonly<{
  event_id: string;
  event_type: string;
  occurred_at: DateTime;
  notification_id: string;
  data: Record<string, unknown>;
}>): PaddleEvent {
  const event: z.infer<typeof eventSchema> = {
    event_id: row.event_id,
    event_type: row.event_type,
    occurred_at: row.occurred_at,
    notification_id: row.notification_id,
    data: object.parse(row.data),
  };
  const [kind] = event.event_type.split(".");
  if (kind !== "transaction" && kind !== "subscription") return { event };
  return { event, state: { kind, data: stateSchema.parse(event.data) } };
}

export type PaddleReview = { purchaseId: string; reason: PaddleLiveReviewReason; eventId: string };

const hostedAdjustmentSchema = z.object({
  id: z.string().startsWith("adj_"),
  transaction_id: z.string().startsWith("txn_"),
  customer_id: z.string().startsWith("ctm_"),
  status: z.literal("approved"),
  action: z.enum(["refund", "chargeback"]),
  type: z.enum(["full", "partial"]).optional(),
}).refine((data) => data.action === "chargeback" || data.type !== undefined);

type HostedAdjustment = z.infer<typeof hostedAdjustmentSchema>;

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
const sandboxCheckoutPayment = z.object({
  currency_code: z.string(),
  items: z.tuple([z.object({ quantity: z.int(), price: z.object({
    id: z.string(), custom_data: z.object({ plan_code: z.string() }),
  }) })]),
});
const capturedPayment = z.object({ payments: z.array(z.object({
  status: z.string(), captured_at: paddleTimestamp.nullish(),
})) });
function firstCapture(data: Record<string, unknown>) {
  const payments = capturedPayment.safeParse(data).data?.payments ?? [];
  return payments.find(payment => payment.status === "captured" && payment.captured_at)?.captured_at ?? undefined;
}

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

export function createPaddleEventProcessor(
  getDb: () => Promise<Pick<SurrealSession, "query" | "beginTransaction">> = () => getRootDatabaseSession("_system"),
  {
    liveAutoProvision = env.PADDLE_LIVE_AUTO_PROVISION, alert = sendOpsAlert, alertPendingClaim = sendCompanyOpsAlert,
    alertAdjustment = sendCompanyOpsAlert, alertChargeback = deliverCompanyOpsAlert,
    alertDuplicate = deliverCompanyOpsAlert,
  }: {
    liveAutoProvision?: ServerEnv["PADDLE_LIVE_AUTO_PROVISION"];
    alert?: typeof sendOpsAlert;
    alertPendingClaim?: typeof sendCompanyOpsAlert;
    alertAdjustment?: typeof sendCompanyOpsAlert;
    alertChargeback?: typeof deliverCompanyOpsAlert;
    alertDuplicate?: typeof deliverCompanyOpsAlert;
  } = {},
) {
  return async (environment: PaddleEnvironment, paddleEvent: PaddleEvent, signal?: AbortSignal, checkoutClaimOverride?: RecordId, persistEvent = false) => {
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
    const adjustment = hostedEnvironment && (event.event_type === "adjustment.created" || event.event_type === "adjustment.updated")
      ? hostedAdjustmentSchema.safeParse(event.data).data : undefined;
    const live = hostedEnvironment === "production";
    const projectsSubscription = hostedEnvironment !== undefined && state?.kind === "subscription";
    const tokenId = checkoutClaimOverride ?? paddleCheckoutClaimId(data?.custom_data?.workspace_claim_token);
    const liveSubscription = live && projectsSubscription ? checkPaddleLivePrice(event.data, "subscription", tokenId !== undefined) : undefined;
    const liveBindingPrice = liveSubscription?.candidate ? checkPaddleLivePrice(event.data, "subscription", false, false) : undefined;
    const initialId = projectsSubscription && event.event_type === "subscription.created"
      ? initialTransactionId.safeParse(event.data.transaction_id).data : undefined;
    const paymentLinkId = (id: string) => new RecordId("paddle_live_subscription_payment", live ? id : [environment, id]);
    const liveCheckout = initialId ? paymentLinkId(initialId) : undefined;
    const completed = event.event_type === "transaction.completed" && data?.status === "completed";
    const liveCompleted = live && completed;
    const oneTime = event.data.subscription_id === null;
    const apiIntent = completed && data?.origin === "api" && event.data.collection_mode === "automatic"
      ? z.uuid().safeParse(data.custom_data?.workspace_checkout_intent).data : undefined;
    const capturedAt = completed ? firstCapture(event.data) : undefined;
    const livePayment = liveCompleted
      ? checkPaddleLivePrice(event.data, oneTime ? "annual_payment" : "recurring_payment", tokenId !== undefined || apiIntent !== undefined)
      : undefined;
    const sandboxProof = hostedEnvironment === "sandbox" && completed && (tokenId || apiIntent)
      ? sandboxCheckoutPayment.safeParse(event.data).data : undefined;
    const sandboxPrice = sandboxProof?.items[0];
    const proofPrice = livePayment?.price ?? (sandboxPrice && {
      priceId: sandboxPrice.price.id, planCode: sandboxPrice.price.custom_data.plan_code,
      quantity: sandboxPrice.quantity, currency: sandboxProof?.currency_code,
    });
    const annual = hostedEnvironment ? hostedAnnualSnapshot(paddleEvent, livePayment?.candidate) : undefined;
    const paidSubscriptionId = hostedEnvironment && completed ? data?.subscription_id : undefined;
    const pendingClaimBilling = paidSubscriptionId
      ? new RecordId("billing_subscription", [environment, paidSubscriptionId])
      : projectsSubscription || annual ? stateId : undefined;
    const liveProof = (livePayment || sandboxProof) && {
      event_id: event.event_id,
      occurred_at: capturedAt ?? event.occurred_at,
      customer_id: data?.customer_id ?? undefined,
      subscription: data?.subscription_id ? new RecordId("billing_subscription", [environment, data.subscription_id]) : undefined,
      // An API-origin transaction cannot obtain an app checkout claim by echoing an old public token.
      claim_id: data?.origin !== "api" ? tokenId : undefined,
      origin: data?.origin ?? undefined,
      price_id: proofPrice?.priceId,
      plan_code: proofPrice?.planCode,
      seat_quantity: proofPrice?.quantity,
      currency: proofPrice?.currency,
      issue: livePayment?.issue,
    };
    const livePaymentId = liveProof && data && !oneTime && (livePayment?.candidate || data.subscription_id)
      ? paymentLinkId(data.id) : undefined;
    const ownedAttempt = apiIntent && capturedAt && proofPrice && !liveProof?.issue
      ? new RecordId("paddle_checkout_attempt", apiIntent) : undefined;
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
    type Outcome = {
      review?: PaddleReview; adjustments?: HostedAdjustment[]; chargebacks?: { workspace: RecordId; event: string }[];
      alerts?: RecordId[]; recovery?: RecordId; resumeChargeback?: RecordId;
    };
    const outcome = await retryAtomicConflict(async () => {
      const tx = await db.beginTransaction();
      try {
        const results = await tx.query<(Outcome | undefined)[]>(`
      // worker 重试时 inbox 已持久化事件；同步兼容入口仍在同一事务内插入并保留 INSERT IGNORE 闸门。
      LET $inserted = IF $persistEvent {
        (INSERT IGNORE INTO billing_event $event RETURN VALUE id)
      } ELSE { [true] };
      LET $previousPayment = IF $hostedPayment {
        SELECT customer_id, subscription_id, latest_event_id FROM ONLY $stateId;
      };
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
              LET $source = type::record("quota_subscription", ["paddle", $environment, $snapshot.subscription_id]);
              LET $paidWindow = SELECT current_period_start, current_period_end FROM ONLY $source;
              LET $review = fn::project_paddle_webhook_quota($stateId, $planRevision,
                IF $liveCheckout = NONE { $tokenId } ELSE { NONE }, NONE);
              IF $snapshot.status = "past_due" AND $source.status = "past_due"
                AND $paidWindow.current_period_start != NONE AND $paidWindow.current_period_end != NONE {
                LET $graceUntil = $paidWindow.current_period_end + 3d;
                UPDATE $source SET current_period_start = $paidWindow.current_period_start,
                  current_period_end = $paidWindow.current_period_end, grace_until = $graceUntil RETURN NONE;
                LET $item = SELECT id, effective_from FROM ONLY quota_subscription_item
                  WHERE subscription = $source AND active_workspace != NONE LIMIT 1;
                IF $item != NONE {
                  LET $scheduled = $snapshot.scheduled_end_at;
                  LET $end = IF $scheduled != NONE AND $scheduled < $graceUntil { $scheduled } ELSE { $graceUntil };
                  UPDATE $item.id SET effective_until = IF $end > $item.effective_from { $end } ELSE { $item.effective_from + 1ns } RETURN NONE;
                };
              };
              $review;
            };
          } ELSE IF $transaction {
            UPSERT $stateId MERGE object::extend($snapshot, $billing) WHERE occurred_at < $event.occurred_at RETURN NONE;
            LET $attempt = IF $ownedAttempt != NONE {
              SELECT * FROM ONLY $ownedAttempt WHERE environment = $environment AND customer = $liveProof.customer_id
                AND transaction_id = $snapshot.transaction_id AND price = $liveProof.price_id
                AND plan_code = $liveProof.plan_code AND seats = $liveProof.seat_quantity
                AND state INSIDE ["open", "canceling", "paid"];
            };
            LET $proof = IF $attempt != NONE {
              UPDATE ONLY $attempt.id SET state = "paid" RETURN NONE;
              object::extend($liveProof, { claim_id: $attempt.claim });
            } ELSE { $liveProof };
            IF $annual != NONE AND (SELECT VALUE latest_event_id FROM ONLY $stateId) = NONE {
              IF $live OR ($annual.seat_quantity != NONE AND $annual.hosted_customer_id != NONE) {
                UPDATE $stateId MERGE $annual RETURN NONE;
                fn::project_paddle_webhook_quota($stateId, $planRevision,
                  IF $proof.origin != "api" { $tokenId } ELSE { NONE }, $proof);
              } ELSE {
                UPDATE $stateId SET hosted_candidate = true, quota_state = "pending_claim" RETURN NONE;
                NONE;
              };
            } ELSE IF $livePaymentId != NONE AND $livePaymentId.evidence = NONE {
              LET $linked = (UPSERT ONLY $livePaymentId SET evidence = $proof RETURN VALUE subscription);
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
      IF $sandboxFinalCancellation {
        LET $attempt = type::record("paddle_sandbox_change_attempt", $snapshot.subscription_id);
        DELETE $attempt WHERE $stateId.status = "canceled" AND $stateId.latest_event_id = $event.event_id
          AND $stateId.customer_id = customer_id AND $stateId.quota_claim.workspace = workspace RETURN NONE;
      };
      LET $adjustments = IF $inserted = [] { [] } ELSE IF $adjustment != NONE {
        LET $previous = SELECT VALUE id FROM ONLY billing_event
          WHERE environment = $environment AND event_id != $event.event_id
            AND event_type INSIDE ["adjustment.created", "adjustment.updated"]
            AND data.id = $adjustment.id AND data.transaction_id = $adjustment.transaction_id
            AND data.customer_id = $adjustment.customer_id AND data.action = $adjustment.action
            AND data.status = "approved" AND (data.type = $adjustment.type OR $adjustment.action = "chargeback") LIMIT 1;
        IF $previous = NONE { [$adjustment] } ELSE { [] };
      } ELSE IF $hostedPayment AND $stateId.customer_id != NONE AND (
        $previousPayment.customer_id != $stateId.customer_id
        OR $previousPayment.subscription_id != $stateId.subscription_id
        OR ($stateId.subscription_id = NONE AND $previousPayment.latest_event_id = NONE AND $stateId.latest_event_id != NONE)
      ) {
        array::distinct(SELECT VALUE {
          id: data.id, transaction_id: data.transaction_id, customer_id: data.customer_id, action: data.action,
          status: data.status, type: IF data.action = "refund" { data.type } ELSE { NONE }
        } FROM billing_event
          WHERE environment = $environment AND data.transaction_id = $stateId.transaction_id
            AND data.customer_id = $stateId.customer_id AND data.status = "approved"
            AND event_type INSIDE ["adjustment.created", "adjustment.updated"]
            AND ((data.action = "refund" AND data.type INSIDE ["full", "partial"]) OR data.action = "chargeback")
            AND type::is_string(data.id) AND string::starts_with(data.id, "adj_"));
      } ELSE { [] };
      LET $payment = IF $adjustments != [] {
        SELECT * FROM ONLY type::record("billing_transaction", [$environment, $adjustments[0].transaction_id]);
      };
      LET $providerId = $payment.subscription_id ?? $payment.transaction_id;
      -- 告警闸门只需要「付款已知且客户匹配」：未认领/未绑定工作区的付款发生退款或拒付，
      -- 运营同样需要告警（2026-12-15 生产演练：未认领订阅部分退款告警静默丢失）。
      -- 撤权闸门保持更窄的 quota_subscription 匹配不变。
      LET $paymentKnown = $payment != NONE AND $payment.customer_id = $adjustments[0].customer_id;
      LET $adjustmentSource = IF $paymentKnown AND $providerId != NONE {
        LET $source = type::record("quota_subscription", ["paddle", $environment, $providerId]);
        IF $source.provider_customer_id = $payment.customer_id { $source };
      };
      LET $revocations = IF $adjustmentSource != NONE {
        SELECT id, workspace FROM quota_subscription_item
          WHERE subscription = $adjustmentSource AND active_workspace != NONE LIMIT 1;
      } ELSE { [] };
      IF $paymentKnown {
        FOR $applied IN $adjustments {
          IF $applied.action = "chargeback" {
            INSERT IGNORE INTO paddle_chargeback_alert {
              id: type::record("paddle_chargeback_alert", [$environment, $applied.id]),
              environment: $environment, adjustment_id: $applied.id, transaction_id: $applied.transaction_id
            } RETURN NONE;
          };
        };
      };
      IF $adjustmentSource != NONE {
        LET $source = $adjustmentSource;
        FOR $applied IN $adjustments {
          IF $applied.action = "chargeback" OR $applied.type = "full" {
            LET $adjustmentEvent = IF $adjustment != NONE { $event } ELSE {
              SELECT event_id, occurred_at FROM ONLY billing_event
                WHERE environment = $environment AND data.id = $applied.id AND data.transaction_id = $applied.transaction_id
                  AND data.customer_id = $applied.customer_id AND data.action = $applied.action AND data.status = "approved"
                  AND event_type INSIDE ["adjustment.created", "adjustment.updated"]
                  AND ($applied.action = "chargeback" OR data.type = $applied.type)
                ORDER BY occurred_at ASC, event_id ASC LIMIT 1;
            };
            LET $item = SELECT * FROM ONLY quota_subscription_item WHERE subscription = $source AND active_workspace != NONE LIMIT 1;
            UPDATE $source SET status = "canceled", revision += 1, grace_until = NONE,
              canceled_at = $adjustmentEvent.occurred_at, correlation_id = $adjustmentEvent.event_id, causation_id = $adjustmentEvent.event_id
              WHERE status != "canceled" RETURN NONE;
            IF $item != NONE {
              LET $cutoff = IF $adjustmentEvent.occurred_at > $item.effective_from { $adjustmentEvent.occurred_at } ELSE { $item.effective_from + 1ns };
              UPDATE $item.id SET status = "ended", revision += 1,
                effective_until = IF effective_until = NONE OR effective_until > $cutoff { $cutoff } ELSE { effective_until },
                ended_reason = $applied.action, correlation_id = $adjustmentEvent.event_id, causation_id = $adjustmentEvent.event_id
              WHERE status != "ended" OR ended_reason != $applied.action RETURN NONE;
              UPDATE $item.workspace SET paddle_quota_refresh_event = $adjustmentEvent.event_id RETURN NONE;
            };
          };
        };
      };
      LET $charges = $adjustments.filter(|$applied| $applied.action = "chargeback");
      ${workspaceWriteStateProjectionSql(`$revocations[0].workspace
        ?? (SELECT VALUE id FROM ONLY workspace WHERE paddle_quota_refresh_event = $event.event_id AND status = "active" LIMIT 1)
        ?? (IF $projectsSubscription OR $annual != NONE { $stateId.quota_claim.workspace } ELSE { NONE })`, "defer")}
      RETURN { review: $review, adjustments: IF $paymentKnown { $adjustments } ELSE { [] },
        recovery: IF $needsWriteRecovery { $writeTarget } ELSE { NONE },
        -- 提交后中断时，原订阅项已结束，不能再依赖 active_workspace 找回待办。
        resumeChargeback: IF ($hostedPayment OR $adjustment.action = "chargeback")
          AND $priorOperation.reason = "chargeback" { $priorOperation.workspace } ELSE { NONE },
        chargebacks: IF $charges != [] { $revocations.map(|$item| { workspace: $item.workspace, event: $event.event_id }) } ELSE { [] },
        alerts: IF $paymentKnown {
          $charges.map(|$applied| type::record("paddle_chargeback_alert", [$environment, $applied.id]))
        } ELSE { [] }
      }; /* redact */
    `, {
      event: { ...eventForStorage(event), environment, billing_country_lookup_at: lookupAt }, stateId, snapshot, billingCountry,
      environment, adjustment, sandboxFinalCancellation: environment === "sandbox" && event.event_type === "subscription.canceled" && data?.status === "canceled",
      priorOperation: entitlementOperationId(event.event_id, "provider_update"),
      hostedPayment: hostedEnvironment !== undefined && state?.kind === "transaction",
      inheritsCountry: state?.kind === "subscription", projectsSubscription,
      transaction: state?.kind === "transaction", annual, tokenId, licenseRenewal,
      live, liveCheckout, liveProof, livePaymentId, ownedAttempt, persistEvent,
      planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
      ...deliveryPaymentFacts({ environment, eventType: event.event_type, data: event.data, billingCountry, customData: data?.custom_data }),
        }).signal(signal).collect();
        const result = results.find((row) => row?.review || row?.adjustments?.length || row?.recovery || row?.resumeChargeback || row?.chargebacks?.length);
        for (const revoked of result?.chargebacks ?? []) {
          await revokeChargebackEntitlements(tx, new StringRecordId(String(revoked.workspace)), revoked.event);
        }
        signal?.throwIfAborted();
        await tx.commit();
        if (hostedEnvironment) invalidateHostedTranscriptionQuotas();
        return result;
      } catch (error) {
        await tx.cancel().catch(() => undefined);
        throw error;
      }
    }, undefined, 3);
    const chargeback = toStringRecordId(outcome?.chargebacks?.[0]?.workspace ?? outcome?.resumeChargeback);
    if (chargeback) await settleChargebackQuota(db, chargeback, signal);
    const recovery = toStringRecordId(outcome?.recovery);
    if (recovery) await restoreHostedWorkspaceWrites(db, recovery, event.event_id, signal);
    const review = outcome?.review;
    if (review?.reason === "duplicate_active_subscription") {
      await dispatchDuplicateSubscriptionAlerts(db, alertDuplicate, { environment, subscriptionId: review.purchaseId }).catch((error) => {
        console.warn("[paddle-duplicate-subscription] 无法立即投递，将由持久队列重试", {
          errorType: error instanceof Error ? error.name : typeof error,
        });
      });
    } else if (review) void alertPaddleReview(review, alert);
    for (const appliedAdjustment of outcome?.adjustments ?? []) {
      if (appliedAdjustment.action !== "refund" || appliedAdjustment.type !== "partial") continue;
      void alertAdjustment({
        key: `paddle-hosted-adjustment:${environment}:${appliedAdjustment.id}`,
        severity: "warning",
        title: "Paddle 托管订阅部分退款",
        detail: { environment, adjustmentId: appliedAdjustment.id, transactionId: appliedAdjustment.transaction_id },
      });
    }
    if (outcome?.alerts?.length) {
      void dispatchPaddleChargebackAlerts(db, alertChargeback, outcome.alerts).catch((error) => {
        console.warn("[paddle-chargeback] 告警投递失败，将重试", { errorName: error instanceof Error ? error.name : typeof error });
      });
    }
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


type PaddleEventIngestResult = Readonly<{ accepted: boolean; billingCountryQueued: boolean }>;

/** 验签后的可靠收件箱：只持久化脱敏事件与待处理状态，不做任何权益投影。 */
export function createPaddleEventInbox(
  getDb: () => Promise<Pick<SurrealSession, "query" | "beginTransaction">> = () => getRootDatabaseSession("_system"),
): (environment: PaddleEnvironment, paddleEvent: PaddleEvent, signal?: AbortSignal) => Promise<PaddleEventIngestResult> {
  return async (environment, paddleEvent, signal) => {
    const { event, state } = paddleEvent;
    const payment = (event.event_type === "transaction.paid" && state?.data.status === "paid")
      || (event.event_type === "transaction.completed" && state?.data.status === "completed") ? state.data : undefined;
    const billingCountry = payment && embeddedBillingCountry(payment);
    const lookupAt = payment && ((payment.customer_id && payment.address_id) || (billingCountry && payment.subscription_id))
      ? new DateTime() : undefined;
    const checkoutClaim = paddleCheckoutClaimId(state?.data.custom_data?.workspace_claim_token);
    const db = await getDb();
    const accepted = await retryAtomicConflict(async () => {
      const tx = await db.beginTransaction();
      try {
        const results = await tx.query<unknown[]>(`
          LET $existing = (SELECT id FROM billing_event WHERE event_id = $eventId LIMIT 1)[0];
          IF $existing = NONE {
            INSERT IGNORE INTO billing_event $event RETURN NONE;
          };
          LET $billing = (SELECT id FROM billing_event WHERE event_id = $eventId LIMIT 1)[0];
          IF $billing = NONE { THROW "paddle-event-persist-failed"; };
          INSERT IGNORE INTO billing_event_state {
            id: $stateId,
            billing_event: $billing.id,
            event_id: $eventId,
            event_type: $eventType,
            environment: $environment,
            occurred_at: $occurredAt,
            state: "pending",
            attempt_count: 0,
            fencing_token: 0,
            checkout_claim: $checkoutClaim
          } RETURN NONE;
          RETURN $existing = NONE;
        `, {
          eventId: event.event_id,
          eventType: event.event_type,
          environment,
          occurredAt: event.occurred_at,
          event: { ...eventForStorage(event), environment, billing_country_lookup_at: lookupAt },
          stateId: new RecordId("billing_event_state", [environment, event.event_id]),
          checkoutClaim,
        }).signal(signal).collect();
        await tx.commit();
        const accepted = results.find((value) => typeof value === "boolean");
        if (typeof accepted !== "boolean") throw new Error("paddle-event-inbox-result-invalid");
        return accepted;
      } catch (error) {
        await tx.cancel().catch(() => undefined);
        throw error;
      }
    }, undefined, 4);
    return { accepted, billingCountryQueued: lookupAt !== undefined };
  };
}

/** 兼容调用方的同步入口：入库后立即处理；生产 webhook 使用 inbox，由后台 worker 处理。 */
export function createPaddleEventStore(
  getDb: () => Promise<Pick<SurrealSession, "query" | "beginTransaction">> = () => getRootDatabaseSession("_system"),
  deps: Parameters<typeof createPaddleEventProcessor>[1] = {},
): (environment: PaddleEnvironment, paddleEvent: PaddleEvent, signal?: AbortSignal) => Promise<{ billingCountryQueued: boolean }> {
  const process = createPaddleEventProcessor(getDb, deps);
  return async (environment, paddleEvent, signal) => {
    await process(environment, paddleEvent, signal, undefined, true);
    const { event, state } = paddleEvent;
    const payment = (event.event_type === "transaction.paid" && state?.data.status === "paid")
      || (event.event_type === "transaction.completed" && state?.data.status === "completed") ? state.data : undefined;
    const billingCountry = payment && embeddedBillingCountry(payment);
    return {
      billingCountryQueued: Boolean(payment && ((payment.customer_id && payment.address_id) || (billingCountry && payment.subscription_id))),
    };
  };
}
