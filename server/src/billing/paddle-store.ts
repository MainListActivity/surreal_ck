import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import type { ServerEnv } from "../env";
import { deliveryPaymentFacts, parseDeliveryPurchase } from "./paddle-delivery-payment";

export type PaddleEnvironment = NonNullable<ServerEnv["PADDLE_ENVIRONMENT"]>;

const object = z.record(z.string(), z.unknown());
const eventSchema = z.object({
  event_id: z.string().min(1),
  event_type: z.string().min(1),
  occurred_at: z.iso.datetime({ offset: true }).transform((value) => {
    // Paddle 的时间戳可能精确到微秒。保留秒以下精度，避免同一毫秒的事件被视为同时发生。
    const seconds = Math.floor(Date.parse(value) / 1_000);
    const fraction = value.match(/\.(\d{1,9})/u)?.[1] ?? "";
    return new DateTime([seconds, Number(fraction.padEnd(9, "0"))]);
  }),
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
    const planCode = (state?.kind === "transaction" && parseDeliveryPurchase(event.data)?.plan)
      || data?.custom_data?.plan_code;
    const billingCountry = data?.billing_details?.address?.country_code ?? data?.address?.country_code;
    const snapshot = data && {
      [state?.kind === "transaction" ? "transaction_id" : "subscription_id"]: data.id,
      status: data.status,
      customer_id: data.customer_id ?? undefined,
      currency: data.currency_code ?? undefined,
      totals: data.details?.totals ?? undefined,
      plan_code: typeof planCode === "string" ? planCode : undefined,
      billing_country: billingCountry,
      occurred_at: event.occurred_at,
      environment,
    };

    const db = await getDb();
    // 唯一键冲突时 INSERT IGNORE 返回空数组。事件与快照在同一事务中提交。
    await db.query(`
      BEGIN TRANSACTION;
      LET $inserted = (INSERT IGNORE INTO billing_event $event RETURN VALUE id);
      IF $inserted != [] {
        IF $stateId != NONE {
          UPSERT $stateId CONTENT $snapshot WHERE occurred_at < $event.occurred_at RETURN NONE;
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
        };
      };
      COMMIT TRANSACTION; /* redact */
    `, {
      event: { ...event, environment }, stateId, snapshot,
      ...deliveryPaymentFacts({ environment, eventType: event.event_type, data: event.data, billingCountry, customData: data?.custom_data }),
    })
      .signal(signal)
      .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict })
      .collect();
  };
}
