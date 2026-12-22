import type { ApiError } from "@surreal-ck/shared";
import type { InferResponseType } from "hono/client";
import { api, authFetch } from "./api";
import type { CheckoutPaymentReview, CheckoutReturnCandidate } from "./billing-checkout-return";

const endpoint = api.api.workspaces[":slug"].billing;

export type WorkspaceBilling = InferResponseType<typeof endpoint.$get, 200>;
export type BillingState =
  | { kind: "loading" | "forbidden" | "error" }
  | { kind: "ready"; billing: WorkspaceBilling };

export async function loadWorkspaceBilling(slug: string, signal: AbortSignal): Promise<BillingState> {
  const response = await endpoint.$get({ param: { slug } }, { init: { signal, cache: "no-store" } });
  if (response.ok) return { kind: "ready", billing: await response.json() };
  return { kind: Number(response.status) === 403 ? "forbidden" : "error" };
}

export async function loadCheckoutPaymentReturn(slug: string, candidate: CheckoutReturnCandidate, signal: AbortSignal): Promise<CheckoutPaymentReview> {
  const query = new URLSearchParams(candidate).toString();
  const response = await authFetch(`/api/workspaces/${encodeURIComponent(slug)}/billing/checkout-return?${query}`, {
    method: "GET", cache: "no-store", signal,
  });
  if (response.status === 403 || response.status === 404) return { kind: "none" };
  if (!response.ok) return { kind: "unavailable" };
  const body = await response.json() as Partial<{ kind: string; orderId: string; paidAt: string }>;
  if (body.kind === "received" && body.orderId === candidate.transaction && typeof body.paidAt === "string"
      && Number.isFinite(Date.parse(body.paidAt))) return { kind: "received", orderId: body.orderId, paidAt: body.paidAt };
  return { kind: body.kind === "checking" ? "checking" : "none" };
}

export type BillingPortalIssue = "popupBlocked" | "portalFailed" | "portalUnavailable" | "portalPermission" | "forbidden";

type BillingPopup = {
  opener: unknown;
  location: Pick<Location, "replace">;
  close(): void;
  closed: boolean;
};

async function startPortalSession(slug: string, signal: AbortSignal) {
  const response = await endpoint["portal-session"].$post({ param: { slug } }, { init: { signal, cache: "no-store" } });
  if (response.ok) return { status: 200, url: (await response.json()).url };
  const body = await response.json().catch(() => null) as ApiError | null;
  return { status: Number(response.status), code: body?.error?.code };
}

export async function openWorkspaceBillingPortal(
  slug: string,
  signal: AbortSignal,
  startSession = startPortalSession,
  openWindow: () => BillingPopup | null = () => window.open("about:blank", "_blank"),
): Promise<BillingPortalIssue | null> {
  // 必须在点击事件内开窗，拿到临时链接后再导航。
  const popup = openWindow();
  if (!popup) return "popupBlocked";
  let navigated = false;
  try {
    popup.opener = null;
    const response = await startSession(slug, signal);
    if (signal.aborted || popup.closed) return null;
    if (response.url) {
      popup.location.replace(response.url);
      navigated = true;
      return null;
    }
    if (response.code === "paddle-portal-permission") return "portalPermission";
    if (response.code === "paddle-portal-forbidden") return "portalUnavailable";
    if (response.status === 403) return "forbidden";
    return response.status === 409 || response.status === 503 ? "portalUnavailable" : "portalFailed";
  } catch {
    return signal.aborted ? null : "portalFailed";
  } finally {
    if (!navigated) popup.close();
  }
}

export type SandboxBillingRequest = { kind: "plan"; tier: "business" } | { kind: "seats"; seats: number };
export type SandboxBillingState = "accepted" | "dispatching" | "unknown" | "applied" | "payment_declined" | "permission_denied" | null;
export type SandboxBillingQuote = {
  quoteId: string; expiresAt: string; effective: "immediately"; currency: "USD";
  planCode: string; seats: number; dueNowMinor: string; nextDueMinor: string; recurringMinor: string; nextBilledAt: string;
};

export const sandboxBillingPath = (slug: string): `/api/${string}` =>
  `/api/workspaces/${encodeURIComponent(slug)}/billing/sandbox-change`;

export class SandboxBillingIssue extends Error {
  constructor(readonly code: string) { super(code); }
}

async function readSandboxReply<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok || body === null || typeof body !== "object") {
    throw new SandboxBillingIssue(typeof body?.error?.code === "string" ? body.error.code : "unknown");
  }
  return body as T;
}

export async function readSandboxBillingChange(slug: string, signal: AbortSignal) {
  return readSandboxReply<{ state: SandboxBillingState; activePlan: string; seats: number }>(
    await authFetch(sandboxBillingPath(slug), { signal, cache: "no-store" }),
  );
}
export async function quoteSandboxBillingChange(slug: string, signal: AbortSignal, requested: SandboxBillingRequest) {
  return readSandboxReply<SandboxBillingQuote>(await authFetch(`${sandboxBillingPath(slug)}/preview`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(requested), cache: "no-store", signal,
  }));
}
export async function confirmSandboxBillingChange(slug: string, signal: AbortSignal, quoteId: string) {
  return readSandboxReply<{ state: SandboxBillingState }>(await authFetch(`${sandboxBillingPath(slug)}/confirm`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ quoteId, confirm: true }), cache: "no-store", signal,
  }));
}

export type SandboxPeriodEndState = "pending" | "executing" | "retryable" | "applied" | "canceled" | "failed" | "missed" | null;
export type SandboxPeriodEndChange = {
  state: SandboxPeriodEndState;
  inFlight: boolean;
  targetPlan: string | null;
  targetSeats: number | null;
  effectiveAt: string | null;
  cancelDeadlineAt: string | null;
  effectiveProjectionAt: string | null;
  providerAppliedAt: string | null;
  cancelable: boolean;
};
export type SandboxPeriodEndRequest =
  | { kind: "plan"; tier: "team" }
  | { kind: "seats"; seats: number };

export const sandboxPeriodEndPath = (slug: string): `/api/${string}` =>
  `${sandboxBillingPath(slug)}/period-end`;

export async function readSandboxPeriodEndChange(slug: string, signal: AbortSignal) {
  return readSandboxReply<SandboxPeriodEndChange>(await authFetch(sandboxPeriodEndPath(slug), {
    signal, cache: "no-store",
  }));
}

export async function scheduleSandboxPeriodEndChange(
  slug: string,
  signal: AbortSignal,
  requested: SandboxPeriodEndRequest,
) {
  return readSandboxReply<{
    state: Exclude<SandboxPeriodEndState, null>;
    effectiveAt: string;
    cancelDeadlineAt: string;
    planCode: string;
    seats: number;
  }>(await authFetch(`${sandboxPeriodEndPath(slug)}/schedule`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(requested), cache: "no-store", signal,
  }));
}

export async function cancelSandboxPeriodEndChange(slug: string, signal: AbortSignal) {
  return readSandboxReply<{ state: "canceled" }>(await authFetch(sandboxPeriodEndPath(slug), {
    method: "DELETE", cache: "no-store", signal,
  }));
}