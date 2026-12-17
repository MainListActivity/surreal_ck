import { quotaText } from "./rejection";
import { quotaOperationsZh as quotaOpsCopy } from "../i18n/quota-operations.zh";
import type { CustomerProductEntitlementView } from "@surreal-ck/shared";
import type {
  PlatformOperatorCapability,
  QuotaApiCount,
  QuotaApiResource,
  QuotaApiStatuses,
  QuotaCapacityState,
  QuotaCompliance,
  QuotaOperatorIntentKind,
  QuotaOperatorIntentStatusView,
  NativeQuotaResource,
  QuotaServiceMode,
  QuotaSyncState,
} from "@surreal-ck/shared/native-quota";
import { currentLocale, displayNameFor, localeTag, type Locale } from "../i18n/locale";
import { trialText } from "../i18n/trial-text";
import { quotaMessages } from "../i18n/quota";
import { QuotaApiError } from "./client";

export type QuotaTone =
  | "neutral"
  | "positive"
  | "warning"
  | "critical"
  | "unknown";

export type QuotaStatusPresentation = Readonly<{
  label: string;
  description: string;
  tone: QuotaTone;
}>;

export type QuotaOpsActionDefinition = Readonly<{
  kind: QuotaOperatorIntentKind;
  label: string;
  description: string;
  capability: PlatformOperatorCapability;
  impact: "normal" | "high";
}>;

const QUOTA_OPS_ACTIONS: readonly QuotaOpsActionDefinition[] = [
  {
    kind: "subscription_upsert",
    label: quotaOpsCopy.manualPlan,
    description: quotaOpsCopy.manualPlanHint,
    capability: "subscription.manage",
    impact: "high",
  },
  {
    kind: "subscription_end",
    label: quotaOpsCopy.endPlan,
    description: quotaOpsCopy.endPlanHint,
    capability: "subscription.manage",
    impact: "high",
  },
  {
    kind: "override_schedule",
    label: quotaOpsCopy.scheduleOverride,
    description: quotaOpsCopy.scheduleOverrideHint,
    capability: "override.manage",
    impact: "high",
  },
  {
    kind: "override_end",
    label: quotaOpsCopy.endOverride,
    description: quotaOpsCopy.endOverrideHint,
    capability: "override.manage",
    impact: "high",
  },
  {
    kind: "reconcile_now",
    label: quotaOpsCopy.reconcile,
    description: quotaOpsCopy.reconcileHint,
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "audit_now",
    label: quotaOpsCopy.audit,
    description: quotaOpsCopy.auditHint,
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "materialization_retry",
    label: quotaOpsCopy.retry,
    description: quotaOpsCopy.retryHint,
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "auto_reconcile_pause",
    label: quotaOpsCopy.pause,
    description: quotaOpsCopy.pauseHint,
    capability: "reconcile.audit",
    impact: "high",
  },
  {
    kind: "auto_reconcile_resume",
    label: quotaOpsCopy.resume,
    description: quotaOpsCopy.resumeHint,
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "drift_reapply",
    label: quotaOpsCopy.reapply,
    description: quotaOpsCopy.reapplyHint,
    capability: "drift.manage",
    impact: "high",
  },
  {
    kind: "drift_to_override",
    label: quotaOpsCopy.overrideDrift,
    description: quotaOpsCopy.overrideDriftHint,
    capability: "drift.manage",
    impact: "high",
  },
  {
    kind: "ledger_rebuild",
    label: quotaOpsCopy.rebuild,
    description: quotaOpsCopy.rebuildHint,
    capability: "ledger.rebuild",
    impact: "high",
  },
] as const;

export function availableQuotaOpsActions(
  capabilities: readonly PlatformOperatorCapability[],
): readonly QuotaOpsActionDefinition[] {
  const granted = new Set(capabilities);
  return QUOTA_OPS_ACTIONS.filter((action) => granted.has(action.capability));
}

function semanticQuotaRuleKey(resource: QuotaApiResource): string {
  if (resource.selector.kind !== "regex") return resource.key;
  const matchedTable = resource.selector.matched_tables?.find((table) =>
    resource.key.endsWith(`:${table}`)
  );
  return matchedTable
    ? resource.key.slice(0, -(matchedTable.length + 1))
    : resource.key;
}

export function overrideRuleOptions(
  resources: readonly QuotaApiResource[],
): readonly Readonly<{ key: string; label: string }>[] {
  const options = new Map<string, string>();
  for (const resource of resources) {
    const key = semanticQuotaRuleKey(resource);
    if (!options.has(key)) {
      const selector = resource.selector.kind === "regex"
        ? `${quotaOpsCopy.regexPrefix}${resource.selector.pattern ?? resource.selector.description}`
        : resource.selector.description;
      options.set(key, `${resource.label} · ${selector}`);
    }
  }
  return [...options].map(([key, label]) => ({ key, label }));
}

export function capacityPresentation(
  value: QuotaCapacityState,
  language = currentLocale.current,
): QuotaStatusPresentation {
  const tones: Record<QuotaCapacityState, QuotaTone> = {
    normal: "positive",
    warning: "warning",
    critical: "critical",
    at_limit: "critical",
    over_limit: "critical",
    unknown: "unknown",
  };
  return { ...quotaMessages[language].capacity[value], tone: tones[value] };
}

export function syncPresentation(
  value: QuotaSyncState,
  language = currentLocale.current,
): QuotaStatusPresentation {
  const tones: Record<QuotaSyncState, QuotaTone> = {
    pending: "warning",
    applying: "warning",
    in_sync: "positive",
    error: "critical",
    external_drift: "critical",
    paused: "warning",
  };
  return { ...quotaMessages[language].sync[value], tone: tones[value] };
}

const LEGACY_PLAN = /^(?:(?:lawyer|律师)[ _-]*)?(?:plus|pro|max)(?:_v[0-9]+)?$/iu;

export function resourcePlanLabel(name: string, key: string | null, language: Locale): string {
  // 现售 Team 和 Business 共享历史资源模板，不能把资源名转换为商品名。
  return LEGACY_PLAN.test(key ?? "") || LEGACY_PLAN.test(name)
    ? quotaMessages[language].workspaceResourceRules : trialText(name, language);
}

export function productPlanLabel(name: string, key: string | null | undefined, language: Locale, nameEn?: string | null): string {
  if (key === "hosted_team") return "Hosted Team";
  if (key === "hosted_business") return "Hosted Business";
  if (key === "pro_trial") return quotaMessages[language].proTrialProductPlan;
  const label = displayNameFor(language, trialText(name, language), nameEn) ?? name;
  return LEGACY_PLAN.test(key ?? "") || LEGACY_PLAN.test(label) || LEGACY_PLAN.test(name)
    ? quotaMessages[language].legacyProductPlan : label;
}

type ProductEntitlementStatus = Pick<CustomerProductEntitlementView, "effectiveFrom" | "effectiveUntil"> & {
  baseSource: Pick<CustomerProductEntitlementView["baseSource"], "planName" | "planNameEn">
    & Partial<Pick<CustomerProductEntitlementView["baseSource"], "planKey">>;
  content: Pick<CustomerProductEntitlementView["content"], "projectionStatus" | "collections">;
  ai: Pick<CustomerProductEntitlementView["ai"], "ledger">;
  resource: Pick<CustomerProductEntitlementView["resource"], "status" | "syncState">;
};

export function productEntitlementPresentation(product: ProductEntitlementStatus, language = currentLocale.current) {
  const copy = quotaMessages[language];
  const projection = copy.contentProjection[product.content.projectionStatus] ?? copy.contentProjection.unconfirmed;
  const syncState = product.resource.syncState;
  const sync = syncState && Object.hasOwn(copy.sync, syncState)
    ? syncPresentation(syncState as QuotaSyncState, language).label
    : syncState;
  return {
    summary: product.content.projectionStatus === "none" ? projection : [
      productPlanLabel(product.baseSource.planName ?? copy.contentPlan, product.baseSource.planKey, language, product.baseSource.planNameEn),
      product.content.collections.map(({ label, labelEn }) => displayNameFor(language, trialText(label, language), labelEn)).join(copy.listSeparator),
    ].join(" · "),
    projection,
    contentDetail: product.content.projectionStatus === "none" ? null : [
      projection,
      product.effectiveFrom && copy.from(product.effectiveFrom.slice(0, 10)),
      product.effectiveUntil && copy.until(product.effectiveUntil.slice(0, 10)),
    ].filter(Boolean).join(" · "),
    aiLedger: copy.contentAiLedger[product.ai.ledger],
    resourceStatus: [copy.contentResourceStatus[product.resource.status], sync].filter(Boolean).join(" · "),
  };
}

export function formatQuotaAiActions(actions: readonly string[], language = currentLocale.current): string {
  const copy = quotaMessages[language];
  return actions.map((action) => action === "generate" || action === "research"
    ? copy.aiActions[action]
    : copy.aiActions.unknown).join(copy.listSeparator) || copy.noActions;
}

function compliancePresentation(
  value: QuotaCompliance,
  language = currentLocale.current,
): QuotaStatusPresentation {
  const tones: Record<QuotaCompliance, QuotaTone> = {
    compliant: "positive",
    over_limit: "critical",
    unknown: "unknown",
  };
  return { ...quotaMessages[language].compliance[value], tone: tones[value] };
}

function serviceModePresentation(
  value: QuotaServiceMode,
  language = currentLocale.current,
): QuotaStatusPresentation {
  const tones: Record<QuotaServiceMode, QuotaTone> = {
    standard: "positive",
    grace: "warning",
    retention: "critical",
  };
  return { ...quotaMessages[language].service[value], tone: tones[value] };
}

export function statusCards(statuses: QuotaApiStatuses, language = currentLocale.current) {
  const copy = quotaMessages[language];
  return [
    { key: "capacity", title: copy.capacityTitle, ...capacityPresentation(statuses.capacity, language) },
    { key: "compliance", title: copy.complianceTitle, ...compliancePresentation(statuses.compliance, language) },
    { key: "sync", title: copy.syncTitle, ...syncPresentation(statuses.sync, language) },
    { key: "service", title: copy.serviceTitle, ...serviceModePresentation(statuses.service_mode, language) },
  ] as const;
}

export function formatQuotaCount(value: QuotaApiCount | null, language = currentLocale.current): string {
  if (value === null) return quotaMessages[language].unknownCount;
  const number = typeof value === "string" ? Number(value) : value;
  if (Number.isSafeInteger(number)) {
    return new Intl.NumberFormat(localeTag(language)).format(number);
  }
  return String(value);
}

export function formatQuotaDate(value: string | null, language = currentLocale.current): string {
  if (!value) return quotaMessages[language].unobserved;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return quotaMessages[language].invalidDate;
  return new Intl.DateTimeFormat(localeTag(language), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function quotaApiErrorMessage(error: unknown, language = currentLocale.current): string {
  const copy = quotaMessages[language];
  if (!(error instanceof QuotaApiError)) {
    return language === "en" ? copy.genericError : error instanceof Error ? error.message : String(error);
  }
  if (error.status === 429) return copy.rateLimit;
  if (error.status === 404) return copy.notFound;
  if (error.status === 403) return copy.forbidden;
  if (error.code.includes("preflight")) {
    return copy.preflight;
  }
  return (language === "zh" && error.message) || copy.genericError;
}

export function quotaResourceLabel(resource: Pick<QuotaApiResource, "label" | "key">, language = currentLocale.current): string {
  if (language === "zh") return resource.label;
  const [key, ...suffix] = resource.key.split(":");
  const labels: Readonly<Partial<Record<string, string>>> = quotaMessages.zh.resourceLabels;
  if (!Object.hasOwn(labels, key)) return resource.label;
  const table = suffix.length ? ` · ${suffix.join(":")}` : "";
  if (resource.label !== labels[key] + table) return resource.label;
  const english: Readonly<Partial<Record<string, string>>> = quotaMessages.en.resourceLabels;
  return english[key] + table;
}

export function summarizeQuotaMatches(tables: readonly string[]): { names: string[]; more: number } {
  const uniqueTables = new Set(tables);
  const names = [...uniqueTables].slice(0, 3);
  return { names, more: uniqueTables.size - names.length };
}

export function isIntentTerminal(
  value: QuotaOperatorIntentStatusView["state"],
): boolean {
  return value === "processed" || value === "terminal_failed";
}

/** 详情沿用同一口径；只有引擎拒绝才承诺未提交，容量预检不做此承诺。 */
export function quotaExceededMessage(
  violations: readonly Readonly<{
    resource: NativeQuotaResource;
    limit?: number | bigint;
    current?: number | bigint;
  }>[],
  language = currentLocale.current,
): string {
  const reason = quotaText({ reason: "capacity", usage: [...violations] }, language);
  return reason + quotaMessages[language].rejection.blocked;
}
