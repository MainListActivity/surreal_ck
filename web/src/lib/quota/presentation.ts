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
import { currentLocale, localeTag } from "../i18n/locale";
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
    label: "设置手工/合同计划",
    description: "创建版本化 subscription assignment，经调和后生效。",
    capability: "subscription.manage",
    impact: "high",
  },
  {
    kind: "subscription_end",
    label: "结束计划分配",
    description: "结束当前 subscription，数据不会被删除。",
    capability: "subscription.manage",
    impact: "high",
  },
  {
    kind: "override_schedule",
    label: "排期额度调整",
    description: "建立有期限的版本化 override。",
    capability: "override.manage",
    impact: "high",
  },
  {
    kind: "override_end",
    label: "结束额度调整",
    description: "停止当前 override，恢复基础计划。",
    capability: "override.manage",
    impact: "high",
  },
  {
    kind: "reconcile_now",
    label: "立即调和",
    description: "唤醒 resolver 与 native policy reconciler。",
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "audit_now",
    label: "立即审计",
    description: "重新读取 native INFO 并更新观测状态。",
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "materialization_retry",
    label: "重试应用",
    description: "重新排队最近失败的 materialization operation。",
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "auto_reconcile_pause",
    label: "暂停自动调和",
    description: "暂停自动策略修复；不会解除 native enforcement。",
    capability: "reconcile.audit",
    impact: "high",
  },
  {
    kind: "auto_reconcile_resume",
    label: "恢复自动调和",
    description: "恢复自动策略调和并立即进入 pending。",
    capability: "reconcile.audit",
    impact: "normal",
  },
  {
    kind: "drift_reapply",
    label: "重新应用 desired",
    description: "用控制面 desired policy 覆盖外部漂移。",
    capability: "drift.manage",
    impact: "high",
  },
  {
    kind: "drift_to_override",
    label: "将漂移转为 override",
    description: "把经审核的差异建模为正式临时调整。",
    capability: "drift.manage",
    impact: "high",
  },
  {
    kind: "ledger_rebuild",
    label: "重建配额账本",
    description: "重建期间用量不可确认，数据库保持 fail-closed。",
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
        ? `正则 ${resource.selector.pattern ?? resource.selector.description}`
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

type ProductEntitlementStatus = Pick<CustomerProductEntitlementView, "effectiveFrom" | "effectiveUntil"> & {
  baseSource: Pick<CustomerProductEntitlementView["baseSource"], "planName">;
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
      product.baseSource.planName ?? copy.contentPlan,
      product.content.collections.map(({ label }) => label).join(copy.listSeparator),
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

const QUOTA_RESOURCE_LABELS: Record<NativeQuotaResource, string> = {
  table: "数据表数量",
  field: "字段数量",
  record: "记录数量",
};

/**
 * 配额拒绝的用户文案。管理员视图带 limit/current，显示用量与上限；
 * 参与者视图只有资源类型（数据库裁剪），只给资源名与「联系邀请人」的引导。
 * 试用没有自助升级，因此不提「升级计划」。
 */
export function quotaExceededMessage(
  violations: readonly Readonly<{
    resource: NativeQuotaResource;
    limit?: number | bigint;
    current?: number | bigint;
  }>[],
): string {
  const tail = "本次事务未提交，草稿已保留；请删除或减少用量，或联系你的邀请人调整容量。";
  if (violations.length === 0) {
    return `当前资源已达到配额。${tail}`;
  }
  const lines = violations.map((violation) => {
    const label = QUOTA_RESOURCE_LABELS[violation.resource];
    if (violation.limit === undefined || violation.current === undefined) {
      return `${label}已达到上限`;
    }
    return `${label}：当前 ${violation.current}，上限 ${violation.limit}`;
  });
  return `${[...new Set(lines)].join("；")}。${tail}`;
}
