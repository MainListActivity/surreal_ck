import { type RecordId, type SurrealSession } from "surrealdb";
import { withPinnedRootDatabaseSession } from "../db/root-connection";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { env } from "../env";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import { startQuotaLoop } from "../quota/sweeps";
import { paddleHostedEnvironment, type PaddleEnvironment } from "./paddle-api";
import {
  exactTransaction, expireUnsentCheckout, markCheckout, stampTransaction, transactionState,
  type CheckoutAttempt,
} from "./paddle-checkout";
import { paddleCheckoutProvider, type PaddleCheckoutProvider } from "./paddle-checkout-provider";

type Db = Pick<SurrealSession, "query">;
const reviewIntervalMs = 60_000;
const reviewAfterMs = 5 * 60_000;
const states = ["creating", "canceling"] as const;

function checkRetry(attempt: CheckoutAttempt) {
  const entered = attempt.state === "canceling" ? attempt.cancellation_started_at : attempt.dispatch_started_at;
  return (entered ?? attempt.issued_at).toDate().getTime() + reviewAfterMs <= Date.now();
}

export async function reconcileWorkspaceCheckouts(
  db: Db, environment: PaddleEnvironment, provider: PaddleCheckoutProvider, alert = deliverCompanyOpsAlert,
) {
  const [due] = await db.query<[CheckoutAttempt[]]>(`
    SELECT * FROM paddle_checkout_attempt
    WHERE environment = $environment AND next_check_at <= time::now()
      AND (state INSIDE $states OR (state INSIDE ["open", "reserved"] AND expires_at <= time::now()))
    ORDER BY next_check_at LIMIT 10; /* redact */
  `, { environment, states }).collect();
  for (const previous of due) {
    const [attempt] = await db.query<[CheckoutAttempt | undefined]>(`
      UPDATE ONLY $id SET next_check_at = time::now() + 1m
        WHERE state = $state AND next_check_at <= time::now() RETURN AFTER; /* redact */
    `, { id: previous.id, state: previous.state }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
    if (!attempt) continue;
    if (attempt.state === "reserved") {
      // An expired intent never entered the provider-send state; any later payer can start fresh.
      await expireUnsentCheckout(db, attempt);
      continue;
    }

    let reason: string;
    if (attempt.transaction_id) {
      const row = await provider.get(attempt.transaction_id).catch(() => undefined);
      const result = row && exactTransaction(attempt, row) ? transactionState(row) : "unknown";
      if (result === "paid" || result === "canceled") {
        await markCheckout(db, attempt, result);
        continue;
      }
      if (attempt.state === "open" && result === "open") {
        const [canceling] = await db.query<[CheckoutAttempt | undefined]>(`
          UPDATE ONLY $id SET state = "canceling", cancellation_started_at = time::now(), next_check_at = time::now() + 1m
            WHERE state = "open" AND expires_at <= time::now() AND transaction_id = $transaction
              AND type::record("paddle_checkout_slot", record::id(workspace)).attempt = id
            RETURN AFTER; /* redact */
        `, { id: attempt.id, transaction: attempt.transaction_id }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
        if (!canceling) continue;
        await provider.cancel(attempt.transaction_id).catch(() => undefined);
        const readback = await provider.get(attempt.transaction_id).catch(() => undefined);
        const closed = readback && exactTransaction(attempt, readback) ? transactionState(readback) : "unknown";
        if (closed === "paid" || closed === "canceled") await markCheckout(db, attempt, closed);
        // If the PATCH outcome is unknown, only GET is allowed on later ticks.
        continue;
      }
      reason = result === "open" ? "still_payable" : "readback_inconclusive";
    } else {
      const matches = await provider.find({
        intent: String(attempt.id.id), customer: attempt.customer, issuedAt: attempt.issued_at.toDate(),
      }).catch(() => undefined);
      if (matches?.length === 1 && exactTransaction(attempt, matches[0]!)) {
        const row = matches[0]!;
        const owned = await stampTransaction(db, attempt, row);
        const result = transactionState(row);
        if (result === "paid" || result === "canceled") await markCheckout(db, owned, result);
        if (result !== "unknown") continue;
        reason = "readback_inconclusive";
      } else {
        reason = !matches ? "readback_inconclusive" : matches.length === 0 ? "not_found" : "ambiguous";
      }
    }
    if (attempt.review_sent_at || !checkRetry(attempt)) continue;
    try {
      // No customer data, checkout URL, or claim reference leaves the private DB.
      await alert({
        key: `paddle-workspace-checkout-review:${attempt.environment}:${String(attempt.id.id)}`,
        severity: "warning",
        title: "工作区结账结果仍未确认，未开出第二笔交易",
        detail: { environment, privateAttemptRef: String(attempt.id.id), reason },
      });
      await db.query(`
        UPDATE ONLY $id SET review_sent_at = time::now()
          WHERE state = $state AND review_sent_at = NONE RETURN NONE; /* redact */
      `, { id: attempt.id, state: attempt.state }).collect();
    } catch (error) {
      console.warn("[paddle-workspace-checkout] 公司告警未确认，将重试", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
}

/** An intentional, root-only action after documented Paddle support evidence; never called by an HTTP handler or worker. */
export async function releaseCheckoutAfterProviderAttestation(
  db: Db, provider: PaddleCheckoutProvider, input: {
    attemptId: RecordId<"paddle_checkout_attempt">; environment: PaddleEnvironment;
    supportCase: string; requestedBy: string; reviewedBy: string;
  },
): Promise<"released" | "held"> {
  if (input.requestedBy === input.reviewedBy || !/^[A-Za-z0-9_-]{6,100}$/u.test(input.supportCase)
    || !input.requestedBy.trim() || !input.reviewedBy.trim()) return "held";
  const [attempt] = await db.query<[CheckoutAttempt | undefined]>(`
    SELECT * FROM ONLY $id WHERE environment = $environment AND state = "creating"
      AND transaction_id = NONE AND dispatch_started_at <= time::now() - 5m
      AND type::record("paddle_checkout_slot", record::id(workspace)).attempt = id; /* redact */
  `, { id: input.attemptId, environment: input.environment }).collect();
  if (!attempt) return "held";
  // This check is a veto, not proof of non-creation. Operators must verify the authoritative,
  // scope-specific Paddle confirmation in the cited support case before invoking the command.
  const matches = await provider.find({
    intent: String(attempt.id.id), customer: attempt.customer, issuedAt: attempt.issued_at.toDate(),
  }).catch(() => undefined);
  if (!matches || matches.length !== 0) return "held";

  const [released] = await db.query<[RecordId | undefined]>(`
    UPDATE ONLY $id SET state = "canceled", ops_release_receipt = $receipt, ops_release_actor = $actor, ops_released_at = time::now()
    WHERE environment = $environment AND state = "creating" AND transaction_id = NONE
      AND dispatch_started_at = $dispatched AND type::record("paddle_checkout_slot", record::id(workspace)).attempt = id
    RETURN VALUE id; /* redact */
  `, { id: attempt.id, environment: input.environment, dispatched: attempt.dispatch_started_at,
    receipt: input.supportCase, actor: input.requestedBy + " / " + input.reviewedBy })
    .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
  return released ? "released" : "held";
}

/** Explicit nearby-cutover review for outstanding pre-cutover links. It cannot grant or revoke access. */
export async function reviewLegacyCheckout(
  db: Db, provider: PaddleCheckoutProvider, input: {
    claimId: RecordId<"paddle_checkout_claim">; environment: PaddleEnvironment;
    supportCase: string; requestedBy: string; reviewedBy: string;
  },
): Promise<"released" | "held"> {
  if (input.requestedBy === input.reviewedBy || !/^[A-Za-z0-9_-]{6,100}$/u.test(input.supportCase)
    || !input.requestedBy.trim() || !input.reviewedBy.trim() || !provider.findLegacy) return "held";
  const [claim] = await db.query<[Pick<CheckoutAttempt, "issued_at"> & { customer_id: string } | undefined]>(`
    SELECT customer_id, issued_at FROM ONLY $id
      WHERE checkout_attempt = NONE AND consumed_by = NONE AND legacy_retired_at = NONE
        AND (environment = $environment OR ($environment = "sandbox" AND environment = NONE))
        AND expires_at <= time::now(); /* redact */
  `, { id: input.claimId, environment: input.environment }).collect();
  if (!claim) return "held";
  const rows = await provider.findLegacy({ claimHash: String(input.claimId.id), customer: claim.customer_id,
    issuedAt: claim.issued_at.toDate() }).catch(() => undefined);
  // Every verified match must be known-canceled without payment. An empty list, if complete, is
  // only an additional veto check; the supplied authoritative Paddle case must cover this legacy link too.
  if (!rows || rows.some(row => row.customer_id !== claim.customer_id || row.origin !== "web"
      || row.collection_mode !== "automatic" || transactionState(row) !== "canceled")) return "held";
  const [marked] = await db.query<[RecordId | undefined]>(`
    UPDATE ONLY $id SET legacy_retired_at = time::now(), legacy_retirement_receipt = $receipt, legacy_retirement_actor = $actor
      WHERE checkout_attempt = NONE AND consumed_by = NONE AND legacy_retired_at = NONE
        AND (environment = $environment OR ($environment = "sandbox" AND environment = NONE))
        AND expires_at <= time::now()
      RETURN VALUE id; /* redact */
  `, { id: input.claimId, environment: input.environment, receipt: input.supportCase, actor: input.requestedBy + " / " + input.reviewedBy })
    .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
  return marked ? "released" : "held";
}

export function startPaddleCheckoutRecoveryLoop() {
  const environment = paddleHostedEnvironment();
  if (!environment || !env.PADDLE_API_KEY) return undefined;
  const provider = paddleCheckoutProvider({ environment, apiKey: env.PADDLE_API_KEY });
  return startQuotaLoop({
    name: "paddle-checkout-recovery", intervalMs: reviewIntervalMs,
    runOnce: async () => withPinnedRootDatabaseSession("_system", env.SURREAL_NS,
      db => reconcileWorkspaceCheckouts(db, environment, provider)),
    onError: (error) => console.warn("[paddle-workspace-checkout] 复核循环未完成", {
      errorType: error instanceof Error ? error.name : typeof error,
    }),
  });
}
