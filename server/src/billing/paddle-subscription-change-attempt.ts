import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { HttpError } from "../http-error";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import type { ApplyOutcome } from "./paddle-subscription-preview";
import { auditId, enqueueChargeReview } from "./paddle-sandbox-charge-audit-store";

type System = Pick<SurrealSession, "query">;

export type ChangeAttempt = {
  workspace: RecordId;
  subject: string;
  customer_id: string;
  quote_id: string;
  expires_at: DateTime;
  dispatch_at?: DateTime;
  billing_event_id: string;
  provider_revision: string;
  old_price: string;
  old_plan: string;
  old_seats: number;
  old_next_bill: string;
  new_price: string;
  new_plan: string;
  new_seats: number;
  immediate_minor: string;
  next_minor: string;
  recurring_minor: string;
  state: "quoted" | "dispatching" | ApplyOutcome;
};

export type ChangeScope = Readonly<{ workspace: RecordId; subject: string; subId: string; customerId: string }>;

export function changeAttemptParams({ subId, ...scope }: ChangeScope):
  ChangeScope & Record<"attempt" | "periodEnd" | "billing" | "source", RecordId> {
  return {
    attempt: new RecordId("paddle_sandbox_change_attempt", subId),
    periodEnd: new RecordId("paddle_period_end_change", subId),
    billing: new RecordId("billing_subscription", ["sandbox", subId]),
    source: new RecordId("quota_subscription", ["paddle", "sandbox", subId]), subId, ...scope,
  };
}

const sameScope = "$row.workspace = $workspace AND $row.subject = $subject AND $row.customer_id = $customerId";
const pending = '$row.state INSIDE ["dispatching", "accepted", "unknown"]';
// Only the signed inbox (processed by the normal Paddle path) and its scoped quota projection may resolve a dispatch.
const settled = `
  LET $snapshot = SELECT latest_event_id, hosted_price_code, hosted_price_id, seat_quantity, customer_id, quota_claim,
    occurred_at, status FROM ONLY $billing;
  LET $processedEvent = type::record("billing_event_state", ["sandbox", $snapshot.latest_event_id]);
  LET $price = type::record("paddle_hosted_product_price", ["sandbox", $row.new_price]);
  LET $item = SELECT id FROM ONLY quota_subscription_item WHERE subscription = $source AND active_workspace = $workspace
    AND status = "active" AND seat_quantity = $row.new_seats AND product_plan_revision = $price.product_revision LIMIT 1;
  LET $settled = $row.workspace = $workspace AND $row.customer_id = $customerId
    AND $row.dispatch_at != NONE AND $snapshot.latest_event_id != $row.billing_event_id
    AND $snapshot.occurred_at >= $row.dispatch_at AND $snapshot.status = "active"
    AND $snapshot.customer_id = $customerId AND $snapshot.quota_claim.workspace = $workspace
    AND $snapshot.hosted_price_id = $row.new_price AND $snapshot.hosted_price_code = $row.new_plan
    AND $snapshot.seat_quantity = $row.new_seats AND $processedEvent.state = "processed"
    AND $processedEvent.billing_event.event_type = "subscription.updated" AND $processedEvent.billing_event.data.id = $subId
    AND $processedEvent.billing_event.data.customer_id = $customerId
    AND $item != NONE;
`;


export function immediateChangePendingError() {
  return new HttpError(409, "paddle-change-immediate-pending", "立即套餐或席位变更正在核对，请先完成或等待结果。");
}

export function periodEndChangePendingError() {
  return new HttpError(409, "paddle-change-period-end-pending", "已有期末套餐或席位变更待生效，请先完成或撤回。");
}

// Subscription id is the ownership boundary for the guard. Do not filter by
// subject: a new authorized caller must not hide an earlier in-flight charge.
export const assertImmediateChangeCanSchedule = `
  LET $row = SELECT * FROM ONLY $attempt FOR UPDATE;
  IF $row != NONE AND (${pending}) {
    ${settled}
    IF $settled != true { THROW "paddle-change-immediate-pending"; };
  };
`;

export function confirmsChangeWrite(value: unknown, id: RecordId): boolean {
  return Array.isArray(value)
    ? value.some(row => confirmsChangeWrite(row, id))
    : typeof value === "object" && value !== null && String(value) === String(id);
}

const periodEndChangeInFlight = (trackConflict = false) => `
  LET $period = SELECT state, old_plan, target_plan, old_seats, target_seats,
    effective_at, effective_projection_at FROM ONLY $periodEnd ${trackConflict ? "FOR UPDATE" : ""};
  LET $periodEndInFlight = $period != NONE AND (
    $period.state INSIDE ["pending", "executing", "retryable"] OR
    ($period.state = "applied" AND ($period.effective_at = NONE OR
      $period.effective_at > $now OR $period.effective_projection_at = NONE))
  ) AND ($period.target_plan != $period.old_plan OR $period.target_seats != $period.old_seats);
`;

export async function rejectIfImmediateChangeInFlight(db: System, scope: ChangeScope) {
  const [inFlight] = await db.query<[boolean]>(`
    RETURN {
      LET $row = SELECT * FROM ONLY $attempt;
      IF $row = NONE OR !(${pending}) { RETURN false; };
      ${settled}
      RETURN $settled != true;
    };
  `, changeAttemptParams(scope)).collect();
  if (inFlight) throw immediateChangePendingError();
}

export async function rejectIfPeriodEndChangePending(db: System, scope: ChangeScope, now: Date) {
  const [inFlight] = await db.query<[boolean]>(`
    RETURN { ${periodEndChangeInFlight()} RETURN $periodEndInFlight; };
  `, { ...changeAttemptParams(scope), now: new DateTime(now) }).collect();
  if (inFlight) throw periodEndChangePendingError();
}

export async function getLatestChangeAttempt(db: System, scope: ChangeScope) {
  return (await db.query<[{ row: ChangeAttempt; settled: boolean } | undefined]>(`
    RETURN {
      LET $row = SELECT * FROM ONLY $attempt;
      IF $row = NONE OR !(${sameScope}) { RETURN NONE; };
      IF !(${pending}) { RETURN { row: $row, settled: false }; };
      ${settled}
      RETURN { row: $row, settled: $settled = true };
    };
  `, changeAttemptParams(scope)).collect())[0];
}

export async function saveChangeQuote(db: System, scope: ChangeScope, quote: ChangeAttempt) {
  const result = await retryAtomicConflict(() => db.query<(boolean | undefined)[]>(`
    BEGIN TRANSACTION;
    RETURN {
      LET $row = SELECT * FROM ONLY $attempt;
      IF $row != NONE AND !(${sameScope}) { RETURN false; };
      IF $row != NONE AND (${pending}) {
        ${settled}
        IF $settled != true { RETURN false; };
      };
      IF $billing.latest_event_id != $quote.billing_event_id OR $billing.status != "active"
        OR $billing.quota_claim.workspace != $workspace OR $billing.customer_id != $customerId { RETURN false; };
      UPSERT $attempt CONTENT $quote RETURN NONE;
      RETURN true;
    };
    COMMIT TRANSACTION;
  `, { ...changeAttemptParams(scope), quote }).collect(), undefined, 3);
  return result.includes(true);
}


export async function claimChangeDispatch(db: System, scope: ChangeScope, quoteId: string, eventId: string) {
  const params = { ...changeAttemptParams(scope), audit: auditId(quoteId), reference: crypto.randomUUID() };
  try {
    const receipt = await retryAtomicConflict(() => db.query<unknown[]>(`
      BEGIN TRANSACTION;
      LET $now = time::now();
      -- A point FOR UPDATE checks even a currently absent record at COMMIT.
      -- Booking tracks the reverse dependency, so concurrent cross-table
      -- decisions cannot both commit from stale snapshots.
      ${periodEndChangeInFlight(true)}
      IF $periodEndInFlight { THROW "paddle-change-period-end-pending"; };
      RETURN {
        LET $claimed = UPDATE $attempt SET state = "dispatching", dispatch_at = $now
          WHERE state = "quoted" AND quote_id = $quoteId AND expires_at > $now AND billing_event_id = $eventId
            AND workspace = $workspace AND subject = $subject AND customer_id = $customerId
            AND $billing.latest_event_id = $eventId AND $billing.status = "active"
            AND $billing.quota_claim.workspace = $workspace AND $billing.customer_id = $customerId
          RETURN VALUE id;
        IF array::len($claimed) = 1 {
          ${enqueueChargeReview}
        };
        RETURN $claimed;
      };
      COMMIT TRANSACTION;
    `, { ...params, quoteId, eventId }).collect(), undefined, 3);
    // Do not call Paddle without a confirmed committed dispatch.
    return confirmsChangeWrite(receipt, params.attempt);
  } catch (error) {
    if (String(error).includes("paddle-change-period-end-pending")) throw periodEndChangePendingError();
    throw error;
  }
}

export async function recordChangeOutcome(db: System, scope: ChangeScope, quoteId: string, outcome: ApplyOutcome) {
  await retryAtomicConflict(() => db.query(`
    BEGIN TRANSACTION;
    UPDATE $attempt SET state = $outcome WHERE state = "dispatching" AND quote_id = $quoteId
      AND workspace = $workspace AND subject = $subject AND customer_id = $customerId RETURN NONE;
    IF $outcome INSIDE ["payment_declined", "permission_denied"] {
      UPDATE $audit SET state = "declined", lease_token = NONE, lease_until = NONE, finished_at = time::now()
        WHERE state = "pending" RETURN NONE;
    };
    COMMIT TRANSACTION;
  `, { ...changeAttemptParams(scope), quoteId, outcome, audit: auditId(quoteId) }).collect(), undefined, 3);
}
