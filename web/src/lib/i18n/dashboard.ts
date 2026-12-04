import type { DashboardBuilderMetricOp } from "@surreal-ck/shared/dto";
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
