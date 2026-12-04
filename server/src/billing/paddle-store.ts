import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { paddleCatalog } from "../../scripts/billing/paddle-catalog";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import type { PaddleEnvironment } from "./paddle-api";

export type { PaddleEnvironment } from "./paddle-api";

const object = z.record(z.string(), z.unknown());
export const paddleTimestamp = z.iso.datetime({ offset: true }).transform((value) => {
  // Paddle 的时间戳可能精确到微秒。保留秒以下精度，避免同一毫秒的事件被视为同时发生。
  const seconds = Math.floor(Date.parse(value) / 1_000);
  const fraction = value.match(/\.(\d{1,9})/u)?.[1] ?? "";
  return new DateTime([seconds, Number(fraction.padEnd(9, "0"))]);
});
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
  .flatMap((product) => [...product.prices])
  .filter((price) => price.unit_price.currency_code === "USD" && price.billing_cycle !== null);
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
    const catalogPrice = hostedPrices.find((price) => price.plan_code === item.price.custom_data.plan_code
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
    hosted_candidate: matches.length > 0 || hostedPrices.some((price) => price.plan_code === checkoutPlan),
    hosted_price_code: match?.catalogPrice.plan_code,
    seat_quantity: seatQuantity,
    current_period_start: validPeriod?.starts_at,
    current_period_end: validPeriod?.ends_at,
    scheduled_end_at: details.scheduled_change?.effective_at,
  };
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
  return async (environment: PaddleEnvironment, { event, state }: PaddleEvent, signal?: AbortSignal) => {
    const table = state?.kind === "transaction" ? "billing_transaction" : "billing_subscription";
    const data = state?.data;
    const stateId = data ? new RecordId(table, [environment, data.id]) : undefined;
    const payment = (event.event_type === "transaction.paid" && data?.status === "paid") ||
      (event.event_type === "transaction.completed" && data?.status === "completed") ? data : undefined;
    const billingCountry = payment && embeddedBillingCountry(payment);
    const lookupAt = payment && ((payment.customer_id && payment.address_id) || (billingCountry && payment.subscription_id))
      ? new DateTime() : undefined;
    const planCode = data?.custom_data?.plan_code;
    const projectsQuota = environment === "sandbox" && state?.kind === "subscription";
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
      ...(projectsQuota ? {
        ...hostedSubscriptionSnapshot(event.data, planCode),
        latest_event_id: event.event_id,
      } : {}),
    };

    const db = await getDb();
    // 唯一键冲突时 INSERT IGNORE 返回空数组。事件与快照在同一事务中提交。
    await db.query(`
      BEGIN TRANSACTION;
      LET $inserted = (INSERT IGNORE INTO billing_event $event RETURN VALUE id);
      IF $inserted != [] AND $stateId != NONE {
        LET $inherited = IF $inheritsCountry {
          (SELECT VALUE billing_country FROM billing_transaction
            WHERE environment = $environment AND subscription_id = $snapshot.subscription_id AND billing_country != NONE
            ORDER BY occurred_at LIMIT 1)[0]
        };
        LET $billing = { billing_country: $stateId.billing_country ?? $billingCountry ?? $inherited };
        IF $projectsQuota {
          LET $claim = SELECT VALUE quota_claim FROM ONLY $stateId;
          LET $advanced = (UPSERT $stateId CONTENT object::extend(object::extend($snapshot, $billing), { quota_claim: $claim })
            WHERE occurred_at < $event.occurred_at RETURN VALUE id);
          IF $advanced != [] {
            LET $quotaState = fn::project_paddle_sandbox_quota($stateId, $planRevision);
            UPDATE $stateId SET quota_state = $quotaState RETURN NONE;
          };
        } ELSE {
          UPSERT $stateId CONTENT object::extend($snapshot, $billing) WHERE occurred_at < $event.occurred_at RETURN NONE;
        };
      };
      COMMIT TRANSACTION; /* redact */
    `, {
      event: { ...event, environment, billing_country_lookup_at: lookupAt }, stateId, snapshot, billingCountry,
      environment, inheritsCountry: state?.kind === "subscription", projectsQuota,
      planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
    })
      .signal(signal)
      .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict })
      .collect();
    return { billingCountryQueued: lookupAt !== undefined };
  };
}
