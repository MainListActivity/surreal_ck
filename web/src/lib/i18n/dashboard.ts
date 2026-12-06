import type { DashboardBuilderMetricOp, DashboardDraftIntent } from "@surreal-ck/shared/dto";
import { localeTag, messageScope, type Locale } from "./locale";
import { dashboardZh, type DashboardMessages } from "./dashboard.zh";

export const dashboardCatalog = messageScope(
  dashboardZh,
  () => import("./dashboard.en").then(({ dashboardEn }) => dashboardEn),
);

export function dashboardMetricLabel(op: DashboardBuilderMetricOp, field: string | undefined, copy: DashboardMessages): string {
  if (op === "count") return copy.recordsCount;
  const label = ({ count_distinct: copy.countDistinct, sum: copy.sum, avg: copy.average, min: copy.minimum, max: copy.maximum })[op];
  return field ? `${label}: ${field}` : label;
}

const englishTimestamp = new Intl.DateTimeFormat(localeTag("en"), {
  dateStyle: "medium", timeStyle: "long", timeZone: "UTC",
});

export function dashboardTimestamp(timestamp: string, language: Locale): string {
  const date = new Date(timestamp);
  return language === "zh" ? date.toLocaleString("zh-CN") : englishTimestamp.format(date);
}

export function dashboardDraftCopy(intent: DashboardDraftIntent, copy: DashboardMessages): { title: string; explanation: string } {
  if (!intent.presentation) return { title: intent.title, explanation: intent.explanation };
  const { tableLabel, metricFieldLabel, dimensionLabel, trend } = intent.presentation;
  const bucket = intent.widgetSpec.dimensions?.[0]?.bucket;
  const bucketLabel = bucket && copy.draftBuckets[bucket];
  const metric = dashboardMetricLabel(intent.widgetSpec.metric.op, metricFieldLabel, copy);
  return {
    title: trend ? copy.draftTrend(metric, bucketLabel) : copy.draftTitle(tableLabel, metric),
    explanation: copy.draftExplanation(tableLabel, metric, (bucketLabel) || dimensionLabel),
  };
}

export function dashboardMetricDisplay(
  display: Record<string, unknown> | undefined,
  type: string,
  metric: { op: DashboardBuilderMetricOp; field?: string },
  { language, messages }: { language: Locale; messages: DashboardMessages },
): Record<string, unknown> | undefined {
  return language === "en" && type === "kpi" && typeof display?.metricLabel !== "string"
    ? { ...display, metricLabel: dashboardMetricLabel(metric.op, metric.field, messages) }
    : display;
}
