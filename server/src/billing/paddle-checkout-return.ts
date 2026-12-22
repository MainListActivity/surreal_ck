import { createHash } from "node:crypto";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { HttpError } from "../http-error";
import { PADDLE_API_ORIGINS, type PaddleEnvironment, type PaddleFetcher } from "./paddle-api";
import type { queueCheckoutReturnProbe } from "./paddle-checkout-return-probe";

const returnLifetimeMs = 2 * 60 * 60_000;
const transactionPattern = /^txn_[a-z0-9]{26}$/u;
const referencePattern = /^[a-f0-9]{64}$/u;
const providerTransaction = z.object({
  data: z.object({
    id: z.string(),
    customer_id: z.string().nullish(),
    origin: z.string(),
    collection_mode: z.string(),
    created_at: z.iso.datetime({ offset: true }),
    status: z.string(),
    custom_data: z.object({
      workspace_claim_token: z.string().optional(),
      workspace_checkout_intent: z.string().optional(),
    }).nullish(),
    payments: z.array(z.object({ status: z.string(), captured_at: z.iso.datetime({ offset: true }).nullish() })),
  }),
});

type ReturnRequest = {
  system: Pick<SurrealSession, "query">;
  workspace: RecordId;
  subject: string;
  environment?: PaddleEnvironment;
  apiKey?: string;
  reference: string;
  transaction: string;
  signal: AbortSignal;
  enqueueRecovery?: (input: Parameters<typeof queueCheckoutReturnProbe>[1]) => Promise<void>;
};

export type CheckoutPaymentReturn =
  | { kind: "none" | "checking" }
  | { kind: "received"; orderId: string; paidAt: string };

type Claim = {
  customer_id: string;
  issued_at: DateTime;
  expires_at: DateTime;
  checkout_attempt?: RecordId;
};

const unavailable = () => new HttpError(503, "paddle-payment-verification-unavailable", "暂时无法核对付款结果。");

export async function readCheckoutPaymentReturn(
  { system, workspace, subject, environment, apiKey, reference, transaction, signal, enqueueRecovery }: ReturnRequest,
  fetcher: PaddleFetcher = fetch,
  now = Date.now,
): Promise<CheckoutPaymentReturn> {
  if (!environment || !referencePattern.test(reference) || !transactionPattern.test(transaction)) return { kind: "none" };

  // The reference is a lookup key, not a credential. Check the current payer and selected workspace
  // before making a provider request. Do not reuse the write-side checkout redemption.
  const [claim] = await system.query<[Claim | undefined]>(`
    SELECT customer_id, issued_at, expires_at, checkout_attempt FROM ONLY $claim
    WHERE workspace = $workspace AND workspace.hosted_purge_started_at = NONE
      AND subject = $subject AND environment = $environment
      AND issued_at <= time::now() AND expires_at > time::now() - 2h
      AND (checkout_attempt = NONE OR (
        checkout_attempt.transaction_id = $transaction AND checkout_attempt.claim = id
        AND checkout_attempt.workspace = $workspace AND checkout_attempt.billing_account = billing_account
        AND checkout_attempt.subject = $subject AND checkout_attempt.environment = $environment
        AND checkout_attempt.customer = customer_id AND checkout_attempt.state INSIDE ["open", "canceling", "paid"]
      ))
      AND billing_account IN (SELECT VALUE billing_account FROM billing_account_member
        WHERE billing_account.status = "active" AND subject = $subject
          AND status = "active" AND role INSIDE ["admin", "owner"]); /* redact */
  `, { workspace, subject, environment, transaction, claim: new RecordId("paddle_checkout_claim", reference) }).collect();
  if (!claim) return { kind: "none" };
  if (!apiKey) throw unavailable();

  const response = await fetcher(new URL(`/transactions/${transaction}`, PADDLE_API_ORIGINS[environment]), {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1" },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  }).catch(() => { throw unavailable(); });
  if (response.status === 404) return { kind: "none" };
  if (!response.ok) throw unavailable();
  const { data } = providerTransaction.safeParse(await response.json().catch(() => null));
  if (!data) throw unavailable();
  const tx = data.data;
  const checkoutAt = Date.parse(tx.created_at);
  const issuedAt = claim.issued_at.toDate().getTime();
  const expiry = claim.expires_at.toDate().getTime();
  const token = tx.custom_data?.workspace_claim_token ?? "";
  if (tx.id !== transaction || tx.customer_id !== claim.customer_id || tx.collection_mode !== "automatic"
    || checkoutAt < issuedAt || checkoutAt >= expiry || checkoutAt > now()) return { kind: "none" };
  if (claim.checkout_attempt) {
    if (tx.origin !== "api" || tx.custom_data?.workspace_checkout_intent !== claim.checkout_attempt.id) return { kind: "none" };
  } else if (tx.origin !== "web" || !/^[A-Za-z0-9_-]{43}$/u.test(token)
    || createHash("sha256").update(token).digest("hex") !== reference) {
    return { kind: "none" };
  }

  if (tx.status !== "paid" && tx.status !== "completed") {
    return ["draft", "ready", "billed"].includes(tx.status) ? { kind: "checking" } : { kind: "none" };
  }

  // "checkout.completed" can also be emitted for deferred capture. Only the server-side paid status
  // and a captured payment are allowed to become "Payment received".
  const paidAt = Math.max(...tx.payments.flatMap(({ status, captured_at }) =>
    status === "captured" && captured_at ? [Date.parse(captured_at)] : []));
  if (!Number.isFinite(paidAt)) return { kind: "checking" };
  if (paidAt < checkoutAt || paidAt > now() || now() - paidAt >= returnLifetimeMs) return { kind: "none" };
  const confirmedAt = new Date(paidAt).toISOString();
  if (enqueueRecovery && claim.checkout_attempt && paidAt < expiry) {
    try {
      await enqueueRecovery({ attempt: claim.checkout_attempt, workspace, subject, environment,
        order: tx.id, capturedAt: new DateTime(confirmedAt) });
    } catch {
      // Keep the verified receipt visible; the ordinary webhook and six-hour reconciliation still apply.
      console.warn("[paddle-reconciliation] 无法登记首购单笔复核", { environment });
    }
  }
  return { kind: "received", orderId: transaction, paidAt: confirmedAt };
}
