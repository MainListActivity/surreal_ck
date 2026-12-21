import { z } from "zod";
import type { SurrealSession } from "surrealdb";
import { getRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { createOpsAlertSendersFromEnv, sanitizeOpsAlert, type OpsAlertSender } from "../ops-alert/ops-alert";
import { paddlePages, paddleTimestamp, type PaddleConfig, type PaddleFetcher } from "./paddle-api";
import {
  claimChargeReviewAlert, claimDueChargeReview, finishChargeReview, recordChargeReviewAlert, retryChargeReview,
  type ChargeReview, type ChargeReviewOutcome,
} from "./paddle-sandbox-charge-audit-store";

const minor = z.string().regex(/^(?:0|[1-9]\d{0,17})$/u);
const transactionSchema = z.object({
  id: z.string().regex(/^txn_[a-z0-9]{26}$/u),
  origin: z.string(), subscription_id: z.string().nullable(), customer_id: z.string().nullable(),
  status: z.string(), collection_mode: z.string(), currency_code: z.string(),
  created_at: paddleTimestamp,
  details: z.object({ totals: z.object({
    currency_code: z.string(), grand_total: minor, balance: minor, credit: minor,
  }) }),
  payments: z.array(z.object({
    payment_attempt_id: z.string().min(1), status: z.string(), amount: minor,
    captured_at: paddleTimestamp.nullable(),
  })),
});

type Transaction = z.infer<typeof transactionSchema>;
type Observation = { final: boolean; result: ChargeReviewOutcome };
type System = Pick<SurrealSession, "query">;
const POLL_MS = 5_000;
const API_BUDGET_MS = 6_000;
const MAX_PAGES = 5;

function unverified(reason: string, count?: number, final = false): Observation {
  return { final, result: { state: "unverified", reason, count } };
}

/** Scope the transaction, not a preview or an invoice total. Counts include
 * non-completed candidates; filtering them out would hide ambiguity. */
export async function observeSandboxCharge(
  config: PaddleConfig, row: ChargeReview, fetcher: PaddleFetcher, signal: AbortSignal,
): Promise<Observation> {
  if (config.environment !== "sandbox" || !config.apiKey.startsWith("pdl_sdbx_apikey_")) {
    return unverified("sandbox-unavailable", undefined, true);
  }
  const matches = new Map<string, Transaction>();
  let pageCount = 0;
  try {
    for await (const page of paddlePages(config, "/transactions", {
      subscription_id: row.subscription_id, customer_id: row.customer_id, origin: "subscription_update",
      "created_at[GTE]": row.window_start.toISOString(), "created_at[LT]": row.window_end.toISOString(),
      order_by: "id[ASC]",
    }, transactionSchema, fetcher, signal)) {
      pageCount++;
      for (const transaction of page) {
        if (transaction.origin !== "subscription_update" || transaction.subscription_id !== row.subscription_id
          || transaction.customer_id !== row.customer_id || transaction.created_at.nanoseconds < row.window_start.nanoseconds
          || transaction.created_at.nanoseconds >= row.window_end.nanoseconds) {
          return unverified("provider-filter-mismatch");
        }
        const previous = matches.get(transaction.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(transaction)) return unverified("inconsistent-pages");
        matches.set(transaction.id, transaction);
      }
      if (matches.size > 1) return unverified("multiple-candidates", matches.size, true);
      // The following iteration would fetch another page. Five full pages
      // containing <=1 distinct id mean the cursor evidence is not trustworthy.
      if (pageCount >= MAX_PAGES) return unverified("pagination-bound");
    }
  } catch {
    return unverified("provider-read-unavailable");
  }
  const transaction = matches.values().next().value;
  if (!transaction) return unverified("no-candidate", 0);
  if (transaction.status !== "completed" || transaction.collection_mode !== "automatic") {
    return unverified("not-completed", 1);
  }
  const totals = transaction.details.totals;
  if (transaction.currency_code !== row.currency || totals.currency_code !== row.currency) {
    return unverified("currency-mismatch", 1, true);
  }
  if (totals.balance !== "0") return unverified("unsettled-balance", 1);
  const captures = new Map<string, { amount: string; at: string }>();
  for (const payment of transaction.payments) {
    if (payment.status !== "captured") continue;
    if (!payment.captured_at) return unverified("capture-not-proven", 1);
    const at = payment.captured_at.toISOString();
    const previous = captures.get(payment.payment_attempt_id);
    if (previous && (previous.amount !== payment.amount || previous.at !== at)) {
      return unverified("inconsistent-captures", 1, true);
    }
    captures.set(payment.payment_attempt_id, { amount: payment.amount, at });
  }
  if (captures.size === 0 && !(totals.grand_total === "0" && BigInt(totals.credit) > 0n)) {
    return unverified("capture-not-proven", 1);
  }
  const confirmed = minor.safeParse(row.confirmed_minor);
  if (!confirmed.success) return unverified("invalid-confirmed-amount", 1, true);
  const captured = [...captures.values()].reduce((sum, payment) => sum + BigInt(payment.amount), 0n);
  return {
    final: true,
    result: {
      state: captured > BigInt(confirmed.data) ? "overcharge" : "matched",
      count: 1, transactionId: transaction.id, capturedMinor: String(captured),
    },
  };
}

export async function runSandboxChargeAudit({
  config, getDb, fetcher = fetch, company, signal = new AbortController().signal, now = () => new Date(),
}: {
  config: PaddleConfig; getDb: () => Promise<System>; fetcher?: PaddleFetcher;
  company?: OpsAlertSender; signal?: AbortSignal; now?: () => Date;
}) {
  if (config.environment !== "sandbox" || !config.apiKey.startsWith("pdl_sdbx_apikey_") || signal.aborted) return;
  const before = now();
  const row = await claimDueChargeReview(await getDb(), before);
  if (row) {
    const deadline = row.deadline.toDate().getTime();
    const budget = Math.min(API_BUDGET_MS, deadline - before.getTime());
    const observation = budget > 0
      ? await observeSandboxCharge(config, row, fetcher, AbortSignal.any([signal, AbortSignal.timeout(budget)]))
      : unverified(row.reason ?? "reconciliation-timeout", row.candidate_count);
    const after = now();
    const store = await getDb();
    if (!observation.final && after.getTime() < deadline) {
      await retryChargeReview(store, row, new Date(Math.min(after.getTime() + POLL_MS, deadline)), observation.result);
    } else {
      const late = budget > 0 && after.getTime() > deadline;
      await finishChargeReview(store, row, !late && observation.final ? observation.result : {
        state: "unverified", count: observation.result.count,
        reason: late ? "reconciliation-timeout" : observation.result.reason ?? "reconciliation-timeout",
      }, after);
    }
  }

  if (!company || signal.aborted) return;
  const alert = await claimChargeReviewAlert(await getDb(), now());
  if (!alert) return;
  // Company ingress only keeps a defined numeric/enum allowlist, and creates
  // one item per send. The opaque ref links to the durable origin audit receipt.
  const overcharge = alert.state === "overcharge";
  try {
    await company.send(sanitizeOpsAlert({
      key: `paddle-sandbox-charge-audit:${alert.reference}`,
      severity: overcharge ? "warning" : "info",
      title: overcharge ? "Paddle 沙盒实扣高于确认金额" : "Paddle 沙盒实扣未能核对",
      detail: { environment: "sandbox", kind: "processing", ...(alert.candidate_count === undefined ? {} : { count: alert.candidate_count }) },
    }), now());
  } catch {
    await recordChargeReviewAlert(await getDb(), alert.id, "unknown");
    return;
  }
  await recordChargeReviewAlert(await getDb(), alert.id, "sent");
}

export function startSandboxChargeAuditLoop(config: { environment?: PaddleConfig["environment"]; apiKey?: string }) {
  if (config.environment !== "sandbox" || !config.apiKey?.startsWith("pdl_sdbx_apikey_")) return;
  const sandbox: PaddleConfig = { environment: "sandbox", apiKey: config.apiKey };
  const company = createOpsAlertSendersFromEnv(env, { companyOnly: true })[0];
  const abort = new AbortController();
  let running: Promise<void> | undefined;
  const tick = () => {
    if (abort.signal.aborted || running) return;
    running = runSandboxChargeAudit({
      config: sandbox, company, getDb: () => getRootDatabaseSession("_system"), signal: abort.signal,
    }).catch(() => console.warn("[paddle-charge-audit] sandbox reconciliation round failed"))
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, POLL_MS);
  tick();
  return {
    async stop() {
      clearInterval(timer);
      abort.abort();
      await running;
    },
  };
}
