import {
  cloudSizes, DELIVERY_ORDER_API, type DeliveryOrderView, type DeliveryUploadTicket,
} from "@surreal-ck/shared/delivery-order";
import type { MaintenanceWindow } from "@surreal-ck/shared/delivery-upgrade";
import type { PullAgentRegistration } from "@surreal-ck/shared/delivery-pull-agent";
import { DeliveryUploadError } from "@surreal-ck/shared/delivery-credential-upload";
export { encryptCredential, submitCredential } from "@surreal-ck/shared/delivery-credential-upload";
import { authFetch as defaultAuthFetch } from "../api";
import { deliveryZh } from "../i18n/delivery.zh";
import type { DeliveryMessages } from "../i18n/delivery.zh";
import type { Locale } from "../i18n/locale";

export type Provider = NonNullable<DeliveryOrderView["cloud"]>["provider"];
export type Cloud = NonNullable<DeliveryOrderView["cloud"]>;
export { providerGuides } from "@surreal-ck/shared/delivery-cloud-authorization";

export function estimateMonthlyUsd(size: Cloud["size"], format = deliveryZh.wizard.budget): string {
  const [low, high] = cloudSizes[size].budgetUsd;
  return format(low, high);
}

export class DeliveryApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function deliveryErrorMessage(cause: unknown, language: Locale, copy: DeliveryMessages): string {
  if (cause instanceof DeliveryUploadError) return copy.wizard.uploadFailed;
  if (cause instanceof DeliveryApiError) {
    if (language === "zh") return cause.message;
    const errors: Readonly<Record<string, string>> = copy.apiErrors;
    return Object.hasOwn(errors, cause.code) ? errors[cause.code] : copy.wizard.requestFailed;
  }
  return copy.wizard.requestFailed;
}

type AuthFetch = (path: `/api/${string}`, init?: RequestInit) => Promise<Response>;

async function call<T>(authFetch: AuthFetch, path: `/api/${string}`, method: string, body?: unknown): Promise<T> {
  const response = await authFetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.ok) return response.json() as Promise<T>;
  const payload = await response.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined;
  throw new DeliveryApiError(response.status, payload?.error?.code ?? "delivery-request-failed", payload?.error?.message ?? deliveryZh.wizard.requestFailed);
}

export function createDeliveryClient(authFetch: AuthFetch = defaultAuthFetch) {
  const base = (id: string) => `${DELIVERY_ORDER_API}/${encodeURIComponent(id)}` as `/api/${string}`;
  return {
    load: (id: string) => call<DeliveryOrderView>(authFetch, base(id), "GET"),
    claim: (id: string, country?: string) => call<DeliveryOrderView>(authFetch, `${base(id)}/claim`, "POST", { country }),
    configure: (id: string, cloud: Cloud) => call<DeliveryOrderView>(authFetch, `${base(id)}/cloud`, "PUT", { cloud }),
    issueUpload: (id: string) => call<DeliveryUploadTicket>(authFetch, `${base(id)}/upload`, "POST"),
    consent: (id: string, input: { planHash: string; termsVersion: string; termsHash: string }) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/consent`, "POST", input),
    recover: (id: string, mode: "retry" | "rollback") => call<DeliveryOrderView>(authFetch, `${base(id)}/recover`, "POST", { mode }),
    bookUpgrade: (id: string, input: { id: string; manifest: string; window: MaintenanceWindow }) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/upgrade/book`, "POST", input),
    confirmUpgrade: (id: string, input: { id: string; window: MaintenanceWindow }) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/upgrade/confirm`, "POST", input),
    configurePullAgent: (id: string, registration?: PullAgentRegistration) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/upgrade/agent`, registration ? "PUT" : "DELETE", registration),
  };
}
