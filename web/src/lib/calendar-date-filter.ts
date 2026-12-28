import { DateTime } from "surrealdb";
import { parseCalendarDateInput, calendarDateKey, CALENDAR_DATE_REVIEW, CALENDAR_DATE_EMPTY } from "@surreal-ck/shared/date-format";

// 字段名仅来自调用方已验证的列定义。
export const calendarDatePresent = (field: string) => `(${field} IS NOT NONE AND ${field} IS NOT NULL)`;
export const calendarDateCanonical = (field: string) => `(${calendarDatePresent(field)} AND ${field} = time::floor(${field},1d))`;
export const calendarDatePending = (field: string) => `(${calendarDatePresent(field)} AND ${field} != time::floor(${field},1d))`;
export const calendarDateSortRank = (field: string) =>
  `IF ${field} IS NONE OR ${field} IS NULL THEN 2 ELSE IF ${field} = time::floor(${field},1d) THEN 0 ELSE 1 END`;
export const calendarDateBucket = (field: string, format: string) =>
  `IF ${field} IS NONE OR ${field} IS NULL THEN "${CALENDAR_DATE_EMPTY}" ELSE IF ${field} = time::floor(${field},1d) THEN time::format(${field}, ${JSON.stringify(format)}) ELSE "${CALENDAR_DATE_REVIEW}" END`;

/** 纯日期筛选严格限定规范零点，不静默把待核对时刻纳入某一天。 */
export function calendarDateFilter(
  field: string,
  op: string,
  value: unknown,
  param: string,
  bindings: Record<string, unknown>,
): string | undefined {
  if (op === "is_null") return `(${field} IS NONE OR ${field} IS NULL)`;
  if (op === "is_not_null") return calendarDatePresent(field);
  const canonical = calendarDateCanonical(field);
  const pending = calendarDatePending(field);
  function bindDay(input: unknown, name: string): string | null {
    const day = typeof input === "string" ? parseCalendarDateInput(input) : parseCalendarDateInput(calendarDateKey(input));
    if (!day) return null;
    bindings[name] = new DateTime(day);
    return `$${name}`;
  }
  if (op === "in") {
    if (!Array.isArray(value) || !value.length) return "false";
    const terms: string[] = [];
    const staged: Record<string, unknown> = {};
    for (const [i, input] of value.entries()) {
      if (input === CALENDAR_DATE_REVIEW) terms.push(pending);
      else {
        const day = typeof input === "string" ? parseCalendarDateInput(input) : parseCalendarDateInput(calendarDateKey(input));
        if (!day) return "false";
        const key = `${param}_${i}`;
        staged[key] = new DateTime(day);
        terms.push(`(${canonical} AND ${field} = $${key})`);
      }
    }
    Object.assign(bindings, staged);
    return `(${terms.join(" OR ")})`;
  }
  if (value === CALENDAR_DATE_REVIEW) {
    if (op === "eq") return pending;
    if (op === "neq") return canonical;
    return "false";
  }
  const cmp: Record<string, string> = { eq: "=", neq: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=" };
  if (!Object.prototype.hasOwnProperty.call(cmp, op)) return "false";
  const day = bindDay(value, param);
  if (!day) return "false";
  return `(${canonical} AND ${field} ${cmp[op]} ${day})`;
}
