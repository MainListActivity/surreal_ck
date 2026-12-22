import { RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { getRootDatabaseSession } from "../db/root-connection";
import { PaddleApiError, paddlePages, paddleTimestamp, PADDLE_API_ORIGINS, type PaddleConfig, type PaddleFetcher } from "./paddle-api";
import { paddleCheckoutClaimId } from "./paddle-checkout";
import { checkPaddleLivePrice } from "./paddle-live-payment";
import { createPaddleEventInbox, parsePaddleEvent } from "./paddle-store";

const providerId = (prefix: string) => z.string().regex(new RegExp("^" + prefix + "_[a-z0-9]{26}$", "u"));
const transactionId = providerId("txn");
const subscriptionId = providerId("sub");
const customerId = providerId("ctm");
const timestamp = z.iso.datetime({ offset: true });
const object = z.record(z.string(), z.unknown());
const notice = z.object({
  id: providerId("ntf"),
  type: z.enum(["transaction.completed", "subscription.created"]),
  origin: z.literal("event"),
  notification_setting_id: providerId("ntfset"),
  payload: z.object({
    event_id: providerId("evt"),
    notification_id: providerId("ntf"),
    event_type: z.enum(["transaction.completed", "subscription.created"]),
    occurred_at: timestamp,
    data: object,
  }),
});
const captured = z.object({ status: z.literal("captured"), captured_at: paddleTimestamp });
const paidTransaction = z.object({
  id: transactionId,
  customer_id: customerId,
  status: z.literal("completed"),
  origin: z.enum(["api", "web"]),
  collection_mode: z.literal("automatic"),
  subscription_id: subscriptionId.nullable(),
  currency_code: z.string(),
  custom_data: z.object({ workspace_checkout_intent: z.uuid().optional(), workspace_claim_token: z.string().optional() }),
  payments: z.array(z.unknown()),
});
const activeSubscription = z.object({
  id: subscriptionId,
  customer_id: customerId,
  status: z.literal("active"),
  collection_mode: z.literal("automatic"),
  current_billing_period: z.object({ starts_at: paddleTimestamp, ends_at: paddleTimestamp }),
});
const currentTotals = z.object({ total: z.string(), grand_total: z.string(), currency_code: z.string() });
const currentTransaction = z.object({
  details: z.object({ totals: currentTotals, adjusted_totals: currentTotals.nullable() }),
  adjustments: z.array(z.object({ action: z.string(), status: z.string() })).optional(),
});
const perRoundLimit = 20;
export type RecoveryPosition = readonly [order: string, occurredAt: number];
function orderByTime(a: RecoveryPosition, b: RecoveryPosition) {
  return a[1] - b[1] || a[0].localeCompare(b[0]);
}
type Db = Pick<SurrealSession, "query" | "beginTransaction">;
export type RecoveryWindow = Readonly<{ from: number; through: number; to: number }>;
type Original = z.infer<typeof notice>["payload"];

function originalNotice(input: unknown, destination: string, window: RecoveryWindow): Original | undefined {
  const { data: row } = notice.safeParse(input);
  if (!row || row.notification_setting_id !== destination || row.type !== row.payload.event_type
    || row.id !== row.payload.notification_id) return;
  const occurred = Date.parse(row.payload.occurred_at);
  if (occurred >= window.from && occurred <= window.through) return row.payload;
}

export function missingFirstPaymentOrder(input: unknown, destination: string, window: RecoveryWindow) {
  const event = originalNotice(input, destination, window);
  if (!event) return;
  if (event.event_type === "transaction.completed" && !paidTransaction.safeParse(event.data).success) return;
  return transactionId.safeParse(event.event_type === "transaction.completed" ? event.data.id : event.data.transaction_id).data;
}

function checkoutBinding(payment: z.infer<typeof paidTransaction>) {
  if (payment.origin === "api") {
    const intent = payment.custom_data.workspace_checkout_intent;
    return intent ? new RecordId("paddle_checkout_attempt", intent) : undefined;
  }
  return paddleCheckoutClaimId(payment.custom_data.workspace_claim_token);
}

function captureTime(payment: z.infer<typeof paidTransaction>) {
  return payment.payments.flatMap(payment => captured.safeParse(payment).data?.captured_at ?? [])[0];
}

async function hasOwnedCheckout(db: Db, config: PaddleConfig, payment: z.infer<typeof paidTransaction>,
  price: { priceId: string; planCode: string; quantity: number }, signal: AbortSignal) {
  const binding = checkoutBinding(payment);
  const paidAt = captureTime(payment);
  if (!binding || !paidAt) return false;
  const isFixed = payment.origin === "api";
  const results = await db.query<unknown[]>(`
    LET $fixed = IF $isFixed { SELECT * FROM ONLY $binding };
    LET $claimId = IF $isFixed { $fixed.claim } ELSE { $binding };
    LET $claim = IF $claimId != NONE { SELECT * FROM ONLY $claimId };
    RETURN $claim != NONE
      AND $claim.customer_id = $customer AND ($claim.environment ?? "sandbox") = $environment
      AND $claim.issued_at <= $paidAt AND $paidAt < $claim.expires_at
      AND $claim.workspace.status = "active" AND $claim.workspace.hosted_purge_started_at = NONE
      AND IF $isFixed {
        $fixed.environment = $environment AND $fixed.customer = $customer AND $fixed.transaction_id = $transaction
          AND $fixed.state INSIDE ["open", "canceling", "paid"] AND $fixed.workspace = $claim.workspace
          AND $fixed.billing_account = $claim.billing_account AND $fixed.subject = $claim.subject
          AND $claim.checkout_attempt = $fixed.id AND $fixed.price = $priceId AND $fixed.plan_code = $planCode
          AND $fixed.seats = $quantity
      } ELSE { $claim.checkout_attempt = NONE AND $claim.legacy_retired_at = NONE }; /* redact */
  `, { binding, isFixed, environment: config.environment, customer: payment.customer_id, transaction: payment.id,
    ...price, paidAt }).signal(signal).collect();
  return results.includes(true);
}

export async function readPaddleRecoveryEntity(config: PaddleConfig, path: string, fetcher: PaddleFetcher, signal: AbortSignal, include?: string) {
  const url = new URL(path, PADDLE_API_ORIGINS[config.environment]);
  if (include) url.searchParams.set("include", include);
  const response = await fetcher(url, { method: "GET", redirect: "error",
    headers: { Authorization: "Bearer " + config.apiKey, "Paddle-Version": "1" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) throw new PaddleApiError("Paddle 首购状态读回失败 (HTTP " + response.status + ")");
  return z.object({ data: object }).parse(await response.json()).data;
}

async function readOriginalOrder(config: PaddleConfig, destination: string, order: string, window: RecoveryWindow, fetcher: PaddleFetcher, signal: AbortSignal) {
  const payments = new Map<string, Original>();
  const subscriptions = new Map<string, Original>();
  const filters = { filter: order, notification_setting_id: destination,
    from: new Date(window.from).toISOString(), to: new Date(window.to).toISOString() };
  for await (const page of paddlePages(config, "/notifications", filters, z.unknown(), fetcher, signal)) {
    for (const row of page) {
      const item = originalNotice(row, destination, window);
      if (!item) continue;
      if (item.event_type === "transaction.completed" && item.data.id === order) payments.set(item.event_id, item);
      if (item.event_type === "subscription.created" && item.data.transaction_id === order) subscriptions.set(item.event_id, item);
    }
    if (payments.size > 1 || subscriptions.size > 1) return;
  }
  const [payment] = payments.values();
  const [subscription] = subscriptions.values();
  return payment && { payment, subscription };
}

function matchingPaidSubscription(previous: Record<string, unknown> | undefined, current: Record<string, unknown>,
  payment: z.infer<typeof paidTransaction>, price: { priceId: string; planCode: string; quantity: number; currency: string }) {
  const first = activeSubscription.safeParse(previous).data;
  const latest = activeSubscription.safeParse(current).data;
  if (!first || !latest || first.id !== payment.subscription_id || latest.id !== first.id
    || first.customer_id !== payment.customer_id || latest.customer_id !== first.customer_id
    || first.current_billing_period.starts_at.nanoseconds !== latest.current_billing_period.starts_at.nanoseconds
    || first.current_billing_period.ends_at.nanoseconds !== latest.current_billing_period.ends_at.nanoseconds
    || previous?.scheduled_change != null || current.scheduled_change != null) return false;
  const previousPrice = previous && checkPaddleLivePrice(previous, "subscription", true, false).price;
  const currentPrice = checkPaddleLivePrice(current, "subscription", true, false).price;
  return [previousPrice, currentPrice].every(item => item?.priceId === price.priceId && item.planCode === price.planCode
    && item.quantity === price.quantity && item.currency === price.currency);
}

export async function recoverPaddleFirstPaymentOrder(config: PaddleConfig, destination: string, order: string,
  window: RecoveryWindow, fetcher: PaddleFetcher, signal: AbortSignal, readMissing: (ids: string[]) => Promise<ReadonlySet<string>>,
  getDb: () => Promise<Db>, onRecovered: (id: string) => void = () => {}) {
  const recovered = new Set<string>();
  const inbox = createPaddleEventInbox(getDb);
  const pair = await readOriginalOrder(config, destination, order, window, fetcher, signal);
  if (!pair) return { recovered, complete: false };
  const original = paidTransaction.safeParse(pair.payment.data).data;
  if (!original || original.id !== order || (original.subscription_id !== null && !pair.subscription)) return { recovered, complete: false };
  const candidates = [pair.payment.event_id, ...(pair.subscription ? [pair.subscription.event_id] : [])];
  const missingEventIds = await readMissing(candidates);
  if (missingEventIds.size === 0) return { recovered, complete: true };
  const paymentKind = original.subscription_id === null ? "annual_payment" : "recurring_payment";
  const { price } = checkPaddleLivePrice(pair.payment.data, paymentKind, true);
  if (!price || !await hasOwnedCheckout(await getDb(), config, original, price, signal)) return { recovered, complete: false };

  // The event proves what Paddle reported at purchase. A separate current read prevents
  // opening access for a purchase since canceled, changed, refunded, or charged back.
  const liveData = await readPaddleRecoveryEntity(config, "/transactions/" + order, fetcher, signal, "adjustments");
  const live = paidTransaction.parse(liveData);
  const current = currentTransaction.parse(liveData);
  const totals = current.details.totals;
  const adjusted = current.details.adjusted_totals;
  const originalTotals = z.object({ details: z.object({ totals: currentTotals }) }).parse(pair.payment.data).details.totals;
  const livePrice = checkPaddleLivePrice(liveData, paymentKind, true).price;
  if (live.id !== original.id || live.customer_id !== original.customer_id || live.origin !== original.origin
    || live.subscription_id !== original.subscription_id || live.currency_code !== original.currency_code
    || !livePrice || livePrice.priceId !== price.priceId || livePrice.planCode !== price.planCode || livePrice.quantity !== price.quantity
    || String(checkoutBinding(live)) !== String(checkoutBinding(original))
    || captureTime(live)?.nanoseconds !== captureTime(original)?.nanoseconds
    || originalTotals.total !== totals.total || originalTotals.grand_total !== totals.grand_total
    || originalTotals.currency_code !== totals.currency_code
    || (adjusted && (adjusted.total !== totals.total || adjusted.grand_total !== totals.grand_total || adjusted.currency_code !== totals.currency_code))
    || current.adjustments?.some(adjustment => adjustment.status !== "rejected")) return { recovered, complete: false };
  if (original.subscription_id) {
    const liveSubscription = await readPaddleRecoveryEntity(config, "/subscriptions/" + original.subscription_id, fetcher, signal);
    if (!matchingPaidSubscription(pair.subscription?.data, liveSubscription, original, price)) return { recovered, complete: false };
  }
  const originals = original.subscription_id && pair.subscription ? [pair.subscription, pair.payment] : [pair.payment];
  for (const raw of originals) {
    if (!missingEventIds.has(raw.event_id)) continue;
    const event = parsePaddleEvent(raw);
    if (!event) throw new PaddleApiError("Paddle 首购原事件格式无效");
    signal.throwIfAborted();
    await inbox(config.environment, event, signal);
    recovered.add(raw.event_id);
    onRecovered(raw.event_id);
  }
  return { recovered, complete: true };
}

export async function recoverFirstPaddlePayments(config: PaddleConfig, destination: string, orders: ReadonlyMap<string, number>,
  window: RecoveryWindow, fetcher: PaddleFetcher, signal: AbortSignal,
  missingEventIds: ReadonlySet<string>, getDb: () => Promise<Db> = () => getRootDatabaseSession("_system"),
  continueAfter?: RecoveryPosition) {
  const recovered = new Set<string>();
  let failures = 0;
  // Prioritize older missing work. Bound extra provider traffic on any one round.
  const ordered = [...orders.entries()].sort(orderByTime);
  const start = continueAfter ? ordered.findIndex(entry => orderByTime(entry, continueAfter) > 0) : 0;
  const rotate = Math.max(0, start);
  let position = continueAfter;
  for (const entry of [...ordered.slice(rotate), ...ordered.slice(0, rotate)].slice(0, perRoundLimit)) {
    if (signal.aborted) { failures++; break; }
    const [order] = entry;
    position = entry;
    try {
      await recoverPaddleFirstPaymentOrder(config, destination, order, window, fetcher, signal,
        async ids => new Set(ids.filter(id => missingEventIds.has(id))), getDb, id => recovered.add(id));
    } catch {
      // Existing drift alerts keep every unresolved event visible. Never log provider data or credentials.
      failures++;
    }
  }
  return { recovered, failures, position };
}
