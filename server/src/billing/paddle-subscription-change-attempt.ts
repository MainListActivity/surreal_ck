import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import type { ApplyOutcome } from "./paddle-subscription-preview";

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
  confirmed_currency?: string;
  confirmed_unit_minor?: string;
  next_minor: string;
  recurring_minor: string;
  state: "quoted" | "dispatching" | ApplyOutcome;
};

export type ChangeScope = Readonly<{ workspace: RecordId; subject: string; subId: string; customerId: string }>;

function params({ subId, ...scope }: ChangeScope) {
  return {
    id: new RecordId("paddle_sandbox_change_attempt", subId),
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
  LET $settled = $row.dispatch_at != NONE AND $snapshot.latest_event_id != $row.billing_event_id
    AND $snapshot.occurred_at >= $row.dispatch_at AND $snapshot.status = "active"
    AND $snapshot.customer_id = $customerId AND $snapshot.quota_claim.workspace = $workspace
    AND $snapshot.hosted_price_id = $row.new_price AND $snapshot.hosted_price_code = $row.new_plan
    AND $snapshot.seat_quantity = $row.new_seats AND $processedEvent.state = "processed"
    AND $processedEvent.billing_event.event_type = "subscription.updated" AND $processedEvent.billing_event.data.id = $subId
    AND $processedEvent.billing_event.data.customer_id = $customerId
    AND $item != NONE;
`;

export async function getLatestChangeAttempt(db: System, scope: ChangeScope) {
  return (await db.query<[{ row: ChangeAttempt; settled: boolean } | undefined]>(`
    RETURN {
      LET $row = SELECT * FROM ONLY $id;
      IF $row = NONE OR !(${sameScope}) { RETURN NONE; };
      IF !(${pending}) { RETURN { row: $row, settled: false }; };
      ${settled}
      RETURN { row: $row, settled: $settled = true };
    };
  `, params(scope)).collect())[0];
}

export async function saveChangeQuote(db: System, scope: ChangeScope, quote: ChangeAttempt) {
  const result = await retryAtomicConflict(() => db.query<(boolean | undefined)[]>(`
    BEGIN TRANSACTION;
    RETURN {
      LET $row = SELECT * FROM ONLY $id;
      IF $row != NONE AND !(${sameScope}) { RETURN false; };
      IF $row != NONE AND (${pending}) {
        ${settled}
        IF $settled != true { RETURN false; };
      };
      IF $billing.latest_event_id != $quote.billing_event_id OR $billing.status != "active"
        OR $billing.quota_claim.workspace != $workspace OR $billing.customer_id != $customerId { RETURN false; };
      UPSERT $id CONTENT $quote RETURN NONE;
      RETURN true;
    };
    COMMIT TRANSACTION;
  `, { ...params(scope), quote }).collect(), undefined, 3);
  return result.includes(true);
}

export async function claimChangeDispatch(db: System, scope: ChangeScope, quoteId: string, eventId: string) {
  return await retryAtomicConflict(async () => {
    // An uncertain database receipt must not lead to a provider call. Only this UPDATE returning one row admits it.
    const [rows] = await db.query<[RecordId[]]>(`
      UPDATE $id SET state = "dispatching", dispatch_at = time::now()
      WHERE state = "quoted" AND quote_id = $quoteId AND expires_at > time::now() AND billing_event_id = $eventId
        AND workspace = $workspace AND subject = $subject AND customer_id = $customerId
        AND $billing.latest_event_id = $eventId AND $billing.status = "active"
        AND $billing.quota_claim.workspace = $workspace AND $billing.customer_id = $customerId
      RETURN VALUE id;
    `, { ...params(scope), quoteId, eventId }).collect();
    return rows?.length === 1;
  }, undefined, 3);
}

export async function recordChangeOutcome(db: System, scope: ChangeScope, quoteId: string, outcome: ApplyOutcome) {
  await db.query(`
    UPDATE $id SET state = $outcome WHERE state = "dispatching" AND quote_id = $quoteId
      AND workspace = $workspace AND subject = $subject AND customer_id = $customerId RETURN NONE;
  `, { ...params(scope), quoteId, outcome }).collect();
}
