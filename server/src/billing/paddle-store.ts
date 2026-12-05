import { utcCalendarYearAfter } from "@surreal-ck/shared/billing-date";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { paddleCatalog } from "../../scripts/billing/paddle-catalog";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import { deliveryPaymentFacts, parseDeliveryPurchase } from "./paddle-delivery-payment";
import { paddleTimestamp, type PaddleEnvironment } from "./paddle-api";
import { paddleCheckoutClaimId } from "./paddle-checkout";
import { parseDeliveryLicenseRenewal } from "./paddle-license-renewal";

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

const hostedPrices = paddleCatalog
  .filter((product) => product.plan_code === "team" || product.plan_code === "business")
  .flatMap((product) => [...product.prices]);
const recurringPrices = hostedPrices.filter((price) => price.unit_price.currency_code === "USD" && price.billing_cycle !== null);
const annualPrices = hostedPrices.filter((price) => price.unit_price.currency_code === "CNY" && price.billing_cycle === null);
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
    const catalogPrice = recurringPrices.find((price) => price.plan_code === item.price.custom_data.plan_code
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
    hosted_candidate: matches.length > 0 || recurringPrices.some((price) => price.plan_code === checkoutPlan),
    hosted_price_code: match?.catalogPrice.plan_code,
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

export function hostedAnnualSnapshot({ event, state }: PaddleEvent) {
  if (state?.kind !== "transaction") return;
  const { data } = state;
  if (event.event_type !== "transaction.completed" || data.status !== "completed" || event.data.subscription_id !== null) return;
  const items = Array.isArray(event.data.items) ? event.data.items : [];
  const matches = items.flatMap((value) => {
    const { data: item } = oneTimePriceItem.safeParse(value);
    if (!item) return [];
    const catalogPrice = annualPrices.find((price) => price.plan_code === item.price.custom_data.plan_code);
    return catalogPrice ? [{ item, catalogPrice }] : [];
  });
  if (!matches.length && !annualPrices.some((price) => price.plan_code === data.custom_data?.plan_code)) return;

  const match = items.length === 1 && data.currency_code === "CNY" ? matches[0] : undefined;
  const seatQuantity = match && z.int().min(match.catalogPrice.quantity.minimum)
    .max(match.catalogPrice.quantity.maximum).safeParse(match.item.quantity).data;
  return {
    latest_event_id: event.event_id,
    hosted_candidate: true,
    hosted_price_code: match?.catalogPrice.plan_code,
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

export function createPaddleEventStore(
  getDb: () => Promise<Pick<SurrealSession, "query">> = () => getRootDatabaseSession("_system"),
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
    const projectsSubscription = environment === "sandbox" && state?.kind === "subscription";
    const annual = environment === "sandbox" ? hostedAnnualSnapshot(paddleEvent) : undefined;
    const tokenId = paddleCheckoutClaimId(data?.custom_data?.workspace_claim_token);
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
      ...(projectsSubscription ? {
        ...hostedSubscriptionSnapshot(event.data, planCode),
        latest_event_id: event.event_id,
      } : {}),
    };

    const db = await getDb();
    // 唯一键冲突时 INSERT IGNORE 返回空数组。事件与快照在同一事务中提交。
    await db.query(`
      BEGIN TRANSACTION;
      LET $inserted = (INSERT IGNORE INTO billing_event $event RETURN VALUE id);
      IF $inserted != [] {
        IF $stateId != NONE {
          LET $inherited = IF $inheritsCountry {
            (SELECT VALUE billing_country FROM billing_transaction
              WHERE environment = $environment AND subscription_id = $snapshot.subscription_id AND billing_country != NONE
              ORDER BY occurred_at LIMIT 1)[0]
          };
          LET $billing = { billing_country: $stateId.billing_country ?? $billingCountry ?? $inherited };
          IF $projectsSubscription {
            LET $claim = SELECT VALUE quota_claim FROM ONLY $stateId;
            LET $advanced = (UPSERT $stateId CONTENT object::extend(object::extend($snapshot, $billing), { quota_claim: $claim })
              WHERE occurred_at < $event.occurred_at RETURN VALUE id);
            IF $advanced != [] {
              IF $claim = NONE { fn::redeem_paddle_checkout_claim($stateId, $tokenId); };
              LET $quotaState = fn::project_paddle_sandbox_quota($stateId, $planRevision);
              UPDATE $stateId SET quota_state = $quotaState RETURN NONE;
            };
          } ELSE IF $transaction {
            UPSERT $stateId MERGE object::extend($snapshot, $billing) WHERE occurred_at < $event.occurred_at RETURN NONE;
            IF $annual != NONE AND (SELECT VALUE latest_event_id FROM ONLY $stateId) = NONE {
              IF $annual.seat_quantity != NONE AND $annual.hosted_customer_id != NONE {
                UPDATE $stateId MERGE $annual RETURN NONE;
                fn::redeem_paddle_checkout_claim($stateId, $tokenId);
                LET $quotaState = fn::project_paddle_sandbox_quota($stateId, $planRevision);
                UPDATE $stateId SET quota_state = $quotaState RETURN NONE;
              } ELSE {
                UPDATE $stateId SET hosted_candidate = true, quota_state = "pending_claim" RETURN NONE;
              };
            };
          } ELSE {
            UPSERT $stateId CONTENT object::extend($snapshot, $billing) WHERE occurred_at < $event.occurred_at RETURN NONE;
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
      };
      COMMIT TRANSACTION; /* redact */
    `, {
      event: { ...eventForStorage(event), environment, billing_country_lookup_at: lookupAt }, stateId, snapshot, billingCountry,
      environment, inheritsCountry: state?.kind === "subscription", projectsSubscription,
      transaction: state?.kind === "transaction", annual, tokenId, licenseRenewal,
      planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
      ...deliveryPaymentFacts({ environment, eventType: event.event_type, data: event.data, billingCountry, customData: data?.custom_data }),
    })
      .signal(signal)
      .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict })
      .collect();
    return { billingCountryQueued: lookupAt !== undefined };
  };
}
