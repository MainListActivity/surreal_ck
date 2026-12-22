import { getWebRuntimeConfig } from "../runtime-config";
import { workspacePath } from "./route";

type Action = "checkout" | "contact-admin" | "payment-method" | "none";

export function checkoutEntry({ canManage, subscriptionStatus, hasPaidAccess }: {
  canManage: boolean; subscriptionStatus: string | null; hasPaidAccess: boolean;
}): Action {
  if (subscriptionStatus === "past_due") return canManage ? "payment-method" : "contact-admin";
  if ((!subscriptionStatus || subscriptionStatus === "canceled") && !hasPaidAccess) {
    return canManage ? "checkout" : "contact-admin";
  }
  return "none";
}

export function workspaceCheckoutPath(slug: string): string {
  return workspacePath(slug, "admin") + "#workspace-checkout";
}

export function verifiedCheckoutLink(body: unknown, slug: string, allowedOrigin = getWebRuntimeConfig()?.hosted?.checkoutOrigin): string | undefined {
  if (!body || typeof body !== "object" || !("checkoutUrl" in body) || typeof body.checkoutUrl !== "string"
    || !("transactionId" in body) || typeof body.transactionId !== "string" || !/^txn_[a-z0-9]{26}$/u.test(body.transactionId)) return;
  const url = URL.parse(body.checkoutUrl);
  if (!url || url.origin !== allowedOrigin || url.username || url.password
    || !["/pricing/", "/zh/pricing/"].includes(url.pathname)) return;
  const [tx, ...duplicates] = url.searchParams.getAll("_ptxn");
  const hash = new URLSearchParams(url.hash.slice(1));
  const [workspace, ...extraWorkspaces] = hash.getAll("return_workspace");
  const [reference, ...extraRefs] = hash.getAll("workspace_checkout_ref");
  if (tx !== body.transactionId || duplicates.length || workspace !== slug || extraWorkspaces.length
    || !reference || !/^[a-f0-9]{64}$/u.test(reference) || extraRefs.length || hash.has("workspace_checkout")) return;
  return url.href;
}
