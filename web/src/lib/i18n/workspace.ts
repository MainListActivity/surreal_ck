import { workspaceEn } from "./workspace.en";
import { localeTag, messageScope, type Locale } from "./locale";
import { legacyTrialExpiryNotice, workspaceZh, type WorkspaceMessages } from "./workspace.zh";

export const workspaceCatalog = messageScope(workspaceZh, workspaceEn);

type WorkspaceErrorKey = keyof WorkspaceMessages["errors"];
export type WorkspaceIssue = {
  key: WorkspaceErrorKey;
  detail?: string;
  englishKey?: WorkspaceErrorKey;
};

export function workspaceError(key: WorkspaceErrorKey, error: unknown): WorkspaceIssue {
  return { key, detail: error instanceof Error ? error.message : undefined };
}

const trialErrors = new Map<string, WorkspaceErrorKey>([
  ["trial-forbidden", "trialForbidden"],
  ["trial-expired", "trialExpired"],
  ["trial-offer-changed", "trialOfferChanged"],
  ["trial-request-conflict", "trialRequestConflict"],
  ["trial-already-started", "trialAlreadyStarted"],
  ["trial-slug-conflict", "trialSlugConflict"],
  ["trial-input-invalid", "trialInputInvalid"],
  ["trial-not-configured", "previewFailed"],
  ["trial-configuration-invalid", "previewFailed"],
  ["trial-capacity-invalid", "previewFailed"],
]);

/** 后台已续跑 10 分钟仍未完成：原请求可以直接重试。 */
const interruptedTrial = /^(?:workspace-provisioning-conflict|trial-claim-conflict|trial-delivery-(?:.+-)?timeout)$/;

export function trialStartIssue(code: string, detail?: string): WorkspaceIssue {
  if (code === "trial-provisioning") return { key: "trialProvisioning" };
  if (interruptedTrial.test(code)) return { key: "trialInterrupted" };
  return { key: "startFailed", detail, englishKey: trialErrors.get(code) };
}

export function issueText({ key, detail, englishKey }: WorkspaceIssue, language: Locale, messages: WorkspaceMessages): string {
  return language === "zh" ? detail ?? messages.errors[key] : messages.errors[englishKey ?? key];
}

export function trialFormat(language: Locale) {
  const tag = localeTag(language);
  const datetime = new Intl.DateTimeFormat(tag, {
    year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
  });
  const number = new Intl.NumberFormat(tag);
  const list = new Intl.ListFormat(tag);
  return {
    datetime: (value: string) => {
      const time = Date.parse(value);
      return language === "zh" || !Number.isFinite(time) ? value : datetime.format(time);
    },
    number: (value: number) => language === "zh" ? String(value) : number.format(value),
    list: (values: string[]) => language === "zh" ? values.join("、") : list.format(values),
    clauses: (values: string[]) => values.join(language === "zh" ? "、" : "; "),
  };
}

export function trialExclusion(value: string, messages: WorkspaceMessages): string | null {
  // Web 与 origin 分开发布；旧 origin 的过时说明不再展示。
  if (value === workspaceZh.legacyTrialExclusion) return null;
  for (const key of ["speciality", "autoBilling"] as const) {
    if (workspaceZh.exclusions[key] === value) return messages.exclusions[key];
  }
  return value;
}

export function trialCapacityLabel(value: string, messages: WorkspaceMessages): string {
  for (const key of ["entityTables", "entityFields", "entityRecords"] as const) {
    if (workspaceZh.capacityLabels[key] === value) return messages.capacityLabels[key];
  }
  return value;
}

export function trialExpiryNotice(value: string, messages: WorkspaceMessages): string {
  // 旧服务端的固定提示映射到当前文案；其他自定义说明不改写。
  return value === workspaceZh.expiryNotice || value === legacyTrialExpiryNotice ? messages.expiryNotice : value;
}
