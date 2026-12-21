import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";

type System = Pick<SurrealSession, "query">;

export type ChargeReview = {
  id: RecordId;
  reference: string;
  subscription_id: string;
  customer_id: string;
  currency: "USD";
  confirmed_minor: string;
  captured_minor?: string;
  transaction_id?: string;
  window_start: DateTime;
  window_end: DateTime;
  deadline: DateTime;
  lease_token?: string;
  state: "pending" | "matched" | "overcharge" | "unverified" | "declined";
  candidate_count?: number;
  reason?: string;
};

export type ChargeReviewOutcome = Readonly<{
  state: "matched" | "overcharge" | "unverified";
  count?: number;
  reason?: string;
  capturedMinor?: string;
  transactionId?: string;
}>;

export const auditId = (quoteId: string): RecordId => new RecordId("paddle_sandbox_charge_audit", quoteId);

// Called only within the committed claim that authorizes a real PATCH. No
// network access occurs in this transaction. The next admitted charge can
// shorten an open predecessor window, but can never make the windows overlap.
export const enqueueChargeReview = `
  UPDATE paddle_sandbox_charge_audit SET window_end = $now, next_at = $now
    WHERE subscription_id = $subId AND state = "pending" AND window_end > $now RETURN NONE;
  CREATE $audit CONTENT {
    reference: $reference, subscription_id: $subId, customer_id: $customerId,
    currency: "USD", confirmed_minor: $attempt.immediate_minor,
    window_start: $now, window_end: $now + 20s, next_at: $now + 20s, deadline: $now + 90s,
    state: "pending", alert_state: "none"
  } RETURN NONE;
`;

export async function claimDueChargeReview(db: System, now: Date) {
  const claimNonce = crypto.randomUUID();
  const [rows] = await retryAtomicConflict(() => db.query<[ChargeReview[]]>(`
    UPDATE (SELECT VALUE id FROM paddle_sandbox_charge_audit
      WHERE state = "pending" AND next_at <= $now AND window_end <= $now
        AND (lease_until = NONE OR lease_until <= $now)
      ORDER BY next_at ASC LIMIT 1)
      SET lease_token = $claim_nonce, lease_until = $until
      WHERE state = "pending" AND next_at <= $now AND window_end <= $now
        AND (lease_until = NONE OR lease_until <= $now)
      RETURN AFTER;
  `, { claim_nonce: claimNonce, now: new DateTime(now), until: new DateTime(new Date(now.getTime() + 15_000)) }).collect(), undefined, 3);
  return rows?.[0];
}

export async function retryChargeReview(db: System, row: ChargeReview, next: Date, outcome: ChargeReviewOutcome) {
  await db.query(`
    UPDATE $id SET next_at = $next, lease_token = NONE, lease_until = NONE,
      candidate_count = $count, reason = $reason
      WHERE state = "pending" AND lease_token = $claim_nonce RETURN NONE;
  `, { id: row.id, claim_nonce: row.lease_token, next: new DateTime(next), count: outcome.count, reason: outcome.reason }).collect();
}

export async function finishChargeReview(db: System, row: ChargeReview, result: ChargeReviewOutcome, now: Date) {
  await db.query(`
    UPDATE $id SET state = $state, captured_minor = $captured, candidate_count = $count, reason = $reason,
      transaction_id = $transaction, finished_at = $now, lease_token = NONE, lease_until = NONE,
      alert_state = IF $state = "matched" { "none" } ELSE { "pending" }
      WHERE state = "pending" AND lease_token = $claim_nonce RETURN NONE;
  `, {
    id: row.id, claim_nonce: row.lease_token, now: new DateTime(now), state: result.state,
    captured: result.capturedMinor, count: result.count, reason: result.reason, transaction: result.transactionId,
  }).collect();
}

export async function claimChargeReviewAlert(db: System, now: Date) {
  // Company ingress creates a delivery on every call. Claim before sending so
  // a restart, an overlapping runner or an uncertain RPC receipt won't resend.
  const [rows] = await retryAtomicConflict(() => db.query<[ChargeReview[]]>(`
    UPDATE (SELECT VALUE id FROM paddle_sandbox_charge_audit WHERE alert_state = "pending"
      ORDER BY finished_at ASC LIMIT 1)
      SET alert_state = "claimed", alert_claimed_at = $now
      WHERE alert_state = "pending" RETURN AFTER;
  `, { now: new DateTime(now) }).collect(), undefined, 3);
  return rows?.[0];
}

export async function recordChargeReviewAlert(db: System, id: RecordId, status: "sent" | "unknown") {
  await db.query("UPDATE $id SET alert_state = $status WHERE alert_state = 'claimed' RETURN NONE;", { id, status }).collect();
}
