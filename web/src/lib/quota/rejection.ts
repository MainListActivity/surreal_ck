import { quotaNotice } from "../i18n/quota-notice";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota/errors";
import { mapQuotaFailure } from "@surreal-ck/shared/native-quota/failures";
import type { NativeQuotaResource, QuotaFailure } from "@surreal-ck/shared/native-quota";
import type { Locale } from "../i18n/locale";

type Resource = NativeQuotaResource | "storage" | "ai" | "seat" | "transcript";
type Count = number | bigint | string;
export type Usage = { resource: Resource; current?: Count; limit?: Count; needed?: Count };
type Reason = "capacity" | "refresh" | "wait" | "admin" | "temporaryStorage" | "aiWait";
export type QuotaNotice = { reason: Reason; usage: Usage[] };

export function quotaText(notice: QuotaNotice, language: Locale): string {
  const copy = quotaNotice[language].rejection;
  if (notice.reason !== "capacity") return copy.other[notice.reason];
  const first = notice.usage[0];
  if (!first) return copy.generic;
  // 4409 covers an exhausted meter, an absent entitlement and failed admission.
  if (first.resource === "transcript" && first.limit == null && first.current == null) return copy.transcriptionStopped;
  if (["record", "field", "table"].includes(first.resource) && String(first.limit) === "0") return copy.zeroGrowth;
  const lines = notice.usage.map(({ resource, current, limit, needed }) => {
    const counts: string[] = [];
    if (current != null) counts.push(copy.current(String(current)));
    if (limit != null) counts.push(copy.limit(String(limit)));
    if (needed != null) counts.push(copy.needed(String(needed)));
    const detail = counts.length ? copy.colon + counts.join(copy.comma) : copy.reached;
    return copy.labels[resource] + detail + (resource === "field" ? copy.system : "");
  });
  return copy.prefix + [...new Set(lines)].join(copy.separator) + copy.period + copy.advice[first.resource];
}

export function quotaPresentation(notice: QuotaNotice, language: Locale) {
  const copy = quotaNotice[language].rejection;
  const summary = quotaText({ ...notice, usage: notice.usage.slice(0, 1) }, language);
  const details = new Set<string>();
  for (const usage of notice.usage.slice(1)) {
    const line = quotaText({ ...notice, usage: [usage] }, language);
    if (line !== summary) details.add(line);
  }
  if (notice.usage.some(item => item.resource === "field")) details.add(copy.fieldDetail);
  details.add(notice.reason === "capacity" ? copy.capacityDetail : copy.supportDetail);
  return { summary, details: [...details] };
}

export function nativeNotice(failure: QuotaFailure): QuotaNotice {
  if (failure.kind === "exceeded") {
    return { reason: "capacity", usage: failure.violations.map(({ resource, limit, current }) => ({ resource, limit, current })) };
  }
  const reason = failure.kind === "policy_changed" || failure.kind === "generation_mismatch" ? "refresh"
    : failure.kind === "ledger_unavailable" ? "wait" : "admin";
  return { reason, usage: [] };
}

const resources = new Map<string, Resource>([
  ["quota-records-exceeded", "record"], ["quota-fields-exceeded", "field"], ["quota-sheets-exceeded", "table"],
  ["meeting-roster-quota", "record"], ["meeting-archive-quota", "record"], ["meeting-vote-quota", "record"],
  ["claims-token-quota", "record"], ["attachment-storage-full", "storage"], ["storage-quota-exceeded", "storage"],
  ["ai-allowance-insufficient", "ai"], ["research-quota-exceeded", "ai"], ["member-seat-limit-reached", "seat"],
  ["seat-limit-reached", "seat"], ["meeting-transcript-quota", "transcript"],
]);
const reasons = new Map<string, Reason>([
  ["quota-exceeded", "capacity"], ["quota-insufficient", "capacity"], ["quota-exhausted", "capacity"], ["quota-unavailable", "wait"],
  ["upload-insufficient-storage", "temporaryStorage"], ["ai-allowance-unavailable", "aiWait"],
  ["meeting-roster-quota-unavailable", "wait"], ["meeting-archive-quota-unavailable", "wait"],
  ["meeting-vote-quota-unavailable", "wait"], ["claims-token-quota-unavailable", "wait"],
  ["quota-conflict", "refresh"], ["quota-policy-changed", "refresh"], ["quota-generation-mismatch", "refresh"],
  ["quota-ledger-rebuilding", "wait"], ["quota-ledger-unavailable", "wait"],
  ["quota-policy-invalid", "admin"], ["quota-policy-exists", "admin"], ["quota-policy-not-found", "admin"],
  ["quota-rule-not-found", "admin"], ["quota-backend-incompatible", "admin"], ["native-quota-contract-incompatible", "admin"],
]);

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}
function count(value: unknown): Count | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d{1,20}$/u.test(value)) return value;
}

export function apiNotice(input: unknown): QuotaNotice | null {
  const root = object(input);
  const body = object(root.error ?? root);
  const raw = typeof input === "string" ? input : typeof root.error === "string" ? root.error : body.code;
  if (typeof raw !== "string") return null;
  const code = raw.replaceAll("_", "-");
  const details = object(body.details ?? body);
  const specified = details.resource;
  const resource = code === "quota-exceeded" && (specified === "record" || specified === "field" || specified === "table"
    || specified === "storage" || specified === "ai") ? specified : resources.get(code);
  if (resource) {
    return { reason: "capacity", usage: [{
      resource, current: count(details.current ?? details.used ?? details.memberCount),
      limit: count(details.limit ?? details.seatLimit), needed: count(details.required),
    }] };
  }
  const reason = reasons.get(code);
  return reason ? { reason, usage: [] } : null;
}

type Listener = {
  viewer: (database?: string) => "workspace_admin" | "participant" | null;
  show: (notice: QuotaNotice) => void;
};
let listener: Listener | undefined;
export function listenQuota(next: Listener) {
  listener = next;
  return () => { if (listener === next) listener = undefined; };
}
export function notifyQuota(notice: QuotaNotice | null) {
  if (notice) listener?.show(notice);
}

export function notifyDatabase(error: unknown, database?: string) {
  if (!listener) return;
  const kind = listener.viewer(database);
  if (!kind) return;
  const envelope = extractNativeQuotaError(error);
  if (envelope) {
    // 可重试的冲突由上层最终失败路径提示，避免成功重试仍然误报。
    if (envelope.code === "quota_conflict" && envelope.retryable) return;
    notifyQuota(nativeNotice(mapQuotaFailure(error, { kind })));
  } else if (error instanceof Error) {
    const legacy = error.message.match(/\bquota-(?:records|fields|sheets)-exceeded\b/u);
    if (legacy) notifyQuota(apiNotice(legacy[0]));
  }
}

export async function checkQuotaResponse(response: Response): Promise<Response> {
  if (listener && !response.ok && response.headers.get("content-type")?.includes("json")) {
    const body: unknown = await response.clone().json().catch(() => null);
    notifyQuota(apiNotice(body));
  }
  return response;
}

export function notifyCapacityGaps(gaps: readonly { resource: NativeQuotaResource; used: number; limit: number; needed: number }[]) {
  notifyQuota({ reason: "capacity", usage: gaps.map(({ resource, used, limit, needed }) => ({ resource, current: used, limit, needed })) });
}
