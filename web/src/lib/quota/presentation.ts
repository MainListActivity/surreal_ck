import { quotaText } from "./rejection";
import { quotaOperationsZh as quotaOpsCopy } from "../i18n/quota-operations.zh";
import type { CustomerProductEntitlementView } from "@surreal-ck/shared";
import type {
  PlatformOperatorCapability,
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
import { currentLocale, displayNameFor, type Locale } from "../i18n/locale";
import { trialText } from "../i18n/trial-text";
import type { WorkspaceWriteStatus } from "../workspace-write-state";
import { quotaMessages } from "../i18n/quota";
export { formatQuotaCount, formatQuotaDate, quotaApiErrorMessage } from "./notice";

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
  if (/^trial(?:_v[0-9]+)?$/i.test(key ?? "") || /^trial(?: v[0-9]+)?$/i.test(name)) return quotaMessages[language].trialResourceRules;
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

type WorkspaceServiceAccess = {
  writeStatus: WorkspaceWriteStatus;
  trialEnded: boolean;
  subscriptionStatus: string | null;
};

export function statusCards(statuses: QuotaApiStatuses, language = currentLocale.current, access?: WorkspaceServiceAccess) {
  const copy = quotaMessages[language];
  let service = serviceModePresentation(statuses.service_mode, language);
  // 资源策略可能仍显示 standard；以浏览器同一个控制写操作的 LIVE 状态为准。
  if (access?.writeStatus === "lapsed") {
    const reason = access.subscriptionStatus === "past_due" ? "pastDue"
      : access.subscriptionStatus === "canceled" ? "canceled"
      : access.trialEnded ? "trialEnded" : "expired";
    service = { label: copy.readOnlyService.label, description: copy.readOnlyService[reason], tone: "warning" };
  } else if (access?.writeStatus === "checking" || access?.writeStatus === "unverified") {
    service = { label: copy.readOnlyService.label, description: copy.readOnlyService.unverified, tone: "unknown" };
  }
  const capacity = { ...capacityPresentation(statuses.capacity, language) };
  if (statuses.capacity === "over_limit" && (statuses.service_mode === "retention" || access?.trialEnded || (access && access.writeStatus !== "writable"))) {
    capacity.description = copy.compliance.over_limit.description;
  }
  return [
    { key: "capacity", title: copy.capacityTitle, ...capacity },
    { key: "compliance", title: copy.complianceTitle, ...compliancePresentation(statuses.compliance, language) },
    { key: "sync", title: copy.syncTitle, ...syncPresentation(statuses.sync, language) },
    { key: "service", title: copy.serviceTitle, ...service },
  ] as const;
}

const CUSTOMER_QUOTA_KEYS = ["entity-tables", "entity-fields", "entity-records"] as const;

/** One customer-facing card per commercial rule. Never expose physical table names. */
export function customerQuotaHighlights(resources: readonly QuotaApiResource[]): readonly {
  key: (typeof CUSTOMER_QUOTA_KEYS)[number]; usage: QuotaApiResource["usage"]; incomplete: boolean; perTable: boolean;
}[] {
  return CUSTOMER_QUOTA_KEYS.flatMap(key => {
    const matches = resources.filter(resource => resource.key === key || resource.key.startsWith(`${key}:`));
    if (!matches.length) return [];
    const usages = matches.map(resource => resource.usage);
    const finite = usages.filter(usage => usage.kind === "finite");
    const comparable = finite.filter(usage => usage.utilization_percent !== null);
    // For per-table limits use the highest observed utilization, not a sum of
    // different tables (which would suggest a nonexistent workspace-wide limit).
    const highest = comparable.reduce<(typeof comparable)[number] | undefined>((best, usage) =>
      !best || (usage.utilization_percent ?? -1) > (best.utilization_percent ?? -1) ? usage : best, undefined);
    const usage = highest ?? finite[0] ?? usages.reduce((best, next) =>
      next.used !== null && (best.used === null || BigInt(next.used) > BigInt(best.used)) ? next : best);
    return [{ key, usage, incomplete: usages.some(value => value.used === null), perTable: key !== "entity-tables" }];
  });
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
