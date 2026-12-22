export type CheckoutReturnCandidate = { transaction: string; reference: string };
export type VerifiedCheckoutPayment = { kind: "received"; orderId: string; paidAt: string };
export type CheckoutPaymentReview = { kind: "none" | "checking" | "unavailable" } | VerifiedCheckoutPayment;
export type CheckoutReturnPhase = "none" | "checking" | "unavailable" | "pending" | "support" | "activated";

const waitMs = 3 * 60_000;
const lifetimeMs = 2 * 60 * 60_000;

function candidate(transaction: unknown, reference: unknown): CheckoutReturnCandidate | null {
  return typeof transaction === "string" && /^txn_[a-z0-9]{26}$/u.test(transaction)
    && typeof reference === "string" && /^[a-f0-9]{64}$/u.test(reference) ? { transaction, reference } : null;
}

export function checkoutReturnFromHash(hash: string): CheckoutReturnCandidate | null {
  if (!hash.startsWith("#")) return null;
  const params = new URLSearchParams(hash.slice(1));
  const [transaction, ...extraTransactions] = params.getAll("checkout_transaction");
  const [reference, ...extraReferences] = params.getAll("checkout_reference");
  return extraTransactions.length || extraReferences.length ? null : candidate(transaction, reference);
}

// Remember candidates only. A refreshed page still has to ask the server using its current session.
export function readCheckoutReturn(
  slug: string,
  url: URL,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  replace: (url: string) => void,
  now = Date.now(),
): CheckoutReturnCandidate | null {
  const key = `ck:checkout-return:${slug}`;
  const params = new URLSearchParams(url.hash.slice(1));
  const next = checkoutReturnFromHash(url.hash);
  if (params.has("checkout_transaction") || params.has("checkout_reference")) {
    replace(url.pathname + url.search);
    try {
      if (next) storage.setItem(key, JSON.stringify({ ...next, expiresAt: now + lifetimeMs }));
      else storage.removeItem(key);
    } catch { /* Allow immediate verification even when storage is unavailable. */ }
    return next;
  }
  try {
    const raw = storage.getItem(key);
    if (raw) {
      const record = JSON.parse(raw) as { transaction?: unknown; reference?: unknown; expiresAt?: unknown } | null;
      const saved = candidate(record?.transaction, record?.reference);
      if (saved && typeof record?.expiresAt === "number" && record.expiresAt > now) return saved;
      storage.removeItem(key);
    }
  } catch { /* An unreadable browser cache is not payment evidence. */ }
  return null;
}

export function activationPhase(review: CheckoutPaymentReview, now: number, activated: boolean): CheckoutReturnPhase {
  if (review.kind !== "received") return review.kind;
  if (activated) return "activated";
  return now - Date.parse(review.paidAt) >= waitMs ? "support" : "pending";
}

export function checkoutReturnPollDelay(phase: CheckoutReturnPhase, now: number, paidAt: number): number | null {
  return phase === "pending" ? Math.max(0, Math.min(8_000, paidAt + waitMs - now)) : null;
}
