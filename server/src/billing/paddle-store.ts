import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { paddleCatalog } from "../../scripts/billing/paddle-catalog";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import type { ServerEnv } from "../env";
import { paddleCheckoutClaimId } from "./paddle-checkout";

export type PaddleEnvironment = NonNullable<ServerEnv["PADDLE_ENVIRONMENT"]>;

const object = z.record(z.string(), z.unknown());
const paddleDateTime = z.iso.datetime({ offset: true }).transform((value) => {
  // Paddle 的时间戳可能精确到微秒。保留秒以下精度，避免同一毫秒的事件被视为同时发生。
  const seconds = Math.floor(Date.parse(value) / 1_000);
  const fraction = value.match(/\.(\d{1,9})/u)?.[1] ?? "";
  return new DateTime([seconds, Number(fraction.padEnd(9, "0"))]);
});
const eventSchema = z.object({
  event_id: z.string().min(1),
  event_type: z.string().min(1),
  occurred_at: paddleDateTime,
  notification_id: z.string().min(1),
  data: object,
});

const countryCode = z.string().regex(/^[A-Z]{2}$/u).optional();
const stateSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  customer_id: z.string().nullish(),
  currency_code: z.string().nullish(),
  custom_data: object.nullish(),
  details: z.object({ totals: object.nullish() }).nullish(),
  address: z.object({ country_code: countryCode }).nullish().catch(undefined),
  billing_details: z.object({
    address: z.object({ country_code: countryCode }).nullish(),
  }).nullish().catch(undefined),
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
  const next = start.toDate();
  const month = next.getUTCMonth();
  next.setUTCFullYear(next.getUTCFullYear() + 1);
  // 2 月 29 日在平年回落到 2 月的最后一天，保留通知的亚毫秒精度。
  if (next.getUTCMonth() !== month) next.setUTCDate(0);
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
    const planCode = data?.custom_data?.plan_code;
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
      billing_country: data.billing_details?.address?.country_code ?? data.address?.country_code,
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
      IF $inserted != [] AND $stateId != NONE {
        IF $projectsSubscription {
          LET $claim = SELECT VALUE quota_claim FROM ONLY $stateId;
          LET $advanced = (UPSERT $stateId CONTENT object::extend($snapshot, { quota_claim: $claim })
            WHERE occurred_at < $event.occurred_at RETURN VALUE id);
          IF $advanced != [] {
            IF $claim = NONE { fn::redeem_paddle_checkout_claim($stateId, $tokenId); };
            LET $quotaState = fn::project_paddle_sandbox_quota($stateId, $planRevision);
            UPDATE $stateId SET quota_state = $quotaState RETURN NONE;
          };
        } ELSE IF $transaction {
          UPSERT $stateId MERGE $snapshot WHERE occurred_at < $event.occurred_at RETURN NONE;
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
          UPSERT $stateId CONTENT $snapshot WHERE occurred_at < $event.occurred_at RETURN NONE;
        };
      };
      COMMIT TRANSACTION; /* redact */
    `, {
      event: { ...eventForStorage(event), environment }, stateId, snapshot, projectsSubscription,
      transaction: state?.kind === "transaction", annual, tokenId,
      planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
    })
      .signal(signal)
      .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict })
      .collect();
  };
}
