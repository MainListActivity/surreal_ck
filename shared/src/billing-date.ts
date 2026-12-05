/** 保留 UTC 时间，闰日顺延到下一年的二月末。 */
export function utcCalendarYearAfter(start: Date): Date {
  const next = new Date(start);
  const month = next.getUTCMonth();
  next.setUTCFullYear(next.getUTCFullYear() + 1);
  if (next.getUTCMonth() !== month) next.setUTCDate(0);
  return next;
}
