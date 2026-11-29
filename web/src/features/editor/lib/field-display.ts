/**
 * 字段取值展示口径（JJI-024）。
 *
 * 「未填写」与「真实数值 0」必须分开：null / undefined / 空串是未填写，
 * 数字 0 是真实取值。表格、看板、画廊卡片共用同一套判定，
 * 未填写统一显示「—」，不再出现「¥ 0」这种凭空造出来的金额。
 */

/** 未填写时的统一占位文案。 */
export const EMPTY_FIELD_TEXT = "—";

/** 是否属于「未填写」。真实数值 0、false 都是已填写。 */
export function isBlankFieldValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** 通用取值文案：未填写显示「—」。 */
export function formatFieldValue(value: unknown): string {
  if (isBlankFieldValue(value)) return EMPTY_FIELD_TEXT;
  if (Array.isArray(value)) return value.map((item) => String(item)).join("；");
  return String(value);
}

/** 金额 / 数字取值文案：未填写显示「—」，真实 0 显示「¥ 0」。 */
export function formatAmountValue(value: unknown): string {
  if (isBlankFieldValue(value)) return EMPTY_FIELD_TEXT;
  return `¥ ${String(value)}`;
}
