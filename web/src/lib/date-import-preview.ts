import { importedDateHasTime } from "./csv-import";
import { isCalendarDateFormat } from "@surreal-ck/shared/date-format";
import type { Locale } from "./i18n/locale";

export const dateImportHasTime = (rows: readonly (readonly string[])[]): boolean =>
  rows.some((row) => row.some(importedDateHasTime));

/** Presentation only: preserve the UTC timestamp in a date-time conversion preview. */
export function dateImportPreviewValue(raw: string, converted: unknown, dateFormat?: string): string {
  if (!(converted instanceof Date)) return converted == null ? raw : String(converted);
  return isCalendarDateFormat(dateFormat) ? converted.toISOString().slice(0, 10) : converted.toISOString();
}

export function dateImportTimeHint(
  language: Locale, professional = false,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
): string {
  if (professional) return language === "en"
    ? "The file contains dates with times. The full value is preserved in text fields; the existing field validation still applies."
    : "文件含带时间的日期。映射为文本时保留完整值，其他字段仍按原有规则核对。";
  return language === "en"
    ? `The file contains dates with times. Dates without a time keep the calendar day. Times without an explicit offset use your browser’s local time zone (${timeZone}); an explicit offset is preserved. A UTC value ending in Z shows the actual converted time.`
    : `文件含带时间的日期。纯日期保留原日；没有时区的时间按当前浏览器当地时区（${timeZone}）解释，带时区偏移的值保留其时刻。末尾为 Z 的 UTC 值表示实际换算后的时刻。`;
}
