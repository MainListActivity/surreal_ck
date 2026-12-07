import type { ApiError } from "@surreal-ck/shared";
import type { InferResponseType } from "hono/client";
import { api } from "./api";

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
