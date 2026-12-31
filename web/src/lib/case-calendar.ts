import { displayTimeZone } from "@surreal-ck/shared/date-format";

export const legacyZone = "Asia/Shanghai";
export function caseZone(value: string): string {
  const zone = displayTimeZone(value);
  if (!zone) throw new Error("请选择有效的案件时区");
  return zone;
}

export function browserCaseZone(): string {
  return caseZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
}

// 寻找截止日之后的首个当地时刻，避免用当前偏移或固定 24 小时推算夏令时边界。
export function filingCutoff(day: string, zone: string): number {
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone: caseZone(zone) });
  const midnight = Date.parse(day + "T00:00:00Z");
  let left = midnight - 86400000;
  let right = midnight + 3 * 86400000;
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    if (local.format(mid) > day) right = mid;
    else left = mid;
  }
  return right;
}

type PublishedDate = { notice: string; deadline: string };
export type CalendarConfirmation = { previous: string; zone: string; notices: PublishedDate[] };
export function calendarConfirmation(previous: string | undefined, zone: string, notices: PublishedDate[]): CalendarConfirmation | undefined {
  const before = previous ?? legacyZone;
  if (!notices.length || before === zone) return;
  return { previous: before, zone, notices };
}
