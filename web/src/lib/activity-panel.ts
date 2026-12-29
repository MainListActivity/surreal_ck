import { activityRelativeEn } from "./i18n/activity.en";
import { activityRelativeZh } from "./i18n/activity.zh";
import type { SurrealConn } from "./surreal";
import { currentLocale, localeTag } from "./i18n/locale";

export type ActivityTab = "activity" | "overview" | "notifications";

export type ChartBar = {
  date: Date;
  value: number;
};

const relativeTimeEn = new Intl.RelativeTimeFormat("en-US");

export function formatRelativeTime(ts: Date, now: Date = new Date(), language = currentLocale.current): string {
  const diffMs = Math.max(0, now.getTime() - ts.getTime());
  const diffMin = Math.floor(diffMs / 60000);

  if (diffMin < 1) return language === "en" ? activityRelativeEn.now : activityRelativeZh.now;
  if (diffMin < 60) return language === "en" ? relativeTimeEn.format(-diffMin, "minute") : activityRelativeZh.minutes(diffMin);

  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startDate = new Date(ts.getFullYear(), ts.getMonth(), ts.getDate()).getTime();
  const dayDiff = Math.round((startToday - startDate) / 86400000);

  if (dayDiff === 1) return language === "en" ? activityRelativeEn.yesterday : activityRelativeZh.yesterday;

  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return language === "en" ? relativeTimeEn.format(-diffH, "hour") : activityRelativeZh.hours(diffH);
  if (dayDiff < 7) return language === "en" ? relativeTimeEn.format(-dayDiff, "day") : activityRelativeZh.days(dayDiff);

  return ts.toLocaleDateString(localeTag(language));
}

export async function countWorkbooks(conn: Pick<SurrealConn, "query">, signal?: AbortSignal): Promise<number> {
  const rows = await conn.query<{ count: number }>(
    "SELECT count() FROM workbook GROUP ALL", undefined, { signal },
  );
  return rows[0]?.count ?? 0;
}

/** 一天对应的本地日期 key（YYYY-MM-DD），与 SurrealDB time::format 同口径但按本地时区。 */
function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const weekdayFormats = {
  zh: { axis: new Intl.DateTimeFormat("zh-CN", { weekday: "narrow" }), tooltip: new Intl.DateTimeFormat("zh-CN", { weekday: "short" }) },
  en: { axis: new Intl.DateTimeFormat("en-US", { weekday: "short" }), tooltip: new Intl.DateTimeFormat("en-US", { weekday: "short" }) },
};

export function activityWeekdayLabel(date: Date, language: keyof typeof weekdayFormats, kind: "axis" | "tooltip"): string {
  return weekdayFormats[language][kind].format(date);
}

/** SurrealDB 按天聚合返回的一行。 */
export type DailyCountRow = { day: string; value: number };

/**
 * 纯逻辑：把按天聚合结果补成连续 `days` 天的桶（最旧→最新，含今天），缺失日期补 0，
 * `day` 为 YYYY-MM-DD（按本地时区比对，与 localDayKey 一致）。
 */
export function buildTrendBuckets(rows: DailyCountRow[], days: number, now: Date = new Date()): ChartBar[] {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.day, (counts.get(r.day) ?? 0) + (r.value ?? 0));

  const bars: ChartBar[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = localDayKey(date);
    bars.push({ date, value: counts.get(key) ?? 0 });
  }
  return bars;
}

/**
 * 读最近 `days` 天每天的动态事件数，补零后返回 `ChartBar[]`（供数据概览迷你 bar chart）。
 * 单表 + created_at 索引，比跨所有实体表聚合轻。PERMISSIONS 兜底，查询不带鉴权过滤。
 */
export async function loadDailyActivityTrend(
  conn: Pick<SurrealConn, "query">,
  days = 7,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<ChartBar[]> {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  const rows = await conn.query<DailyCountRow>(
    'SELECT time::format(created_at, "%Y-%m-%d") AS day, count() AS value FROM activity_event WHERE created_at >= $since GROUP BY day ORDER BY day',
    { since: start }, { signal },
  );
  return buildTrendBuckets(rows, days, now);
}
