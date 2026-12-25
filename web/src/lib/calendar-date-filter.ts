import { DateTime } from "surrealdb";
import { parseCalendarDateInput, calendarDateKey } from "@surreal-ck/shared/date-format";

/**
 * 日历日筛选按 UTC 当日半开区间比较，保持索引友好的 datetime 绑定。
 * 字段名必须由调用方已验证的列定义给出；本函数不接受原始 SQL。
 * 即使旧日期值含非零点时刻，筛选也与其纯日期显示日保持一致。
 */
export function calendarDateFilter(
  field: string,
  op: string,
  value: unknown,
  param: string,
  bindings: Record<string, unknown>,
): string | undefined {
  function bounds(input: unknown): [DateTime, DateTime] | null {
    const start = typeof input === "string"
      ? parseCalendarDateInput(input) : parseCalendarDateInput(calendarDateKey(input));
    if (!start) return null;
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 1);
    return [new DateTime(start), new DateTime(end)];
  }
  const range = (key: string) => `(${field} >= $${key}_lo AND ${field} < $${key}_hi)`;
  function bindRange(key: string, pair: [DateTime, DateTime]) {
    bindings[`${key}_lo`] = pair[0];
    bindings[`${key}_hi`] = pair[1];
  }

  if (op === "in") {
    if (!Array.isArray(value) || !value.length) return undefined;
    const pairs = value.map(bounds);
    if (pairs.some((pair) => !pair)) return undefined;
    for (const [index, pair] of pairs.entries()) bindRange(`${param}_${index}`, pair!);
    return `(${pairs.map((_, index) => range(`${param}_${index}`)).join(" OR ")})`;
  }
  if (!["eq", "neq", "gt", "gte", "lt", "lte"].includes(op)) return undefined;
  const pair = bounds(value);
  if (!pair) return undefined;
  if (op === "eq" || op === "neq") {
    bindRange(param, pair);
    return op === "eq" ? range(param) : `NOT ${range(param)}`;
  }
  // > D、<= D 分别从 D+1 零点开始、到该零点之前；不使用本地 24 小时脚本。
  bindings[param] = op === "gt" || op === "lte" ? pair[1] : pair[0];
  return `${field} ${op === "gt" || op === "gte" ? ">=" : "<"} $${param}`;
}
