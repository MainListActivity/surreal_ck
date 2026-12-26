import type { GridColumnDef, GridRow, RecordIdString, ReferenceTargetPreview } from "@surreal-ck/shared/dto";
import { untrack } from "svelte";
import { editorRuntime } from "../../../lib/i18n/editor-runtime";
import { professionalOptionLabel } from "../../../lib/professional-field-label";
import type { Locale } from "../../../lib/i18n/locale";
import { formatDateValue } from "@surreal-ck/shared/date-format";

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

export type ReferenceDisplayCache = {
  ensure(ids: Iterable<RecordIdString>, displayKey?: string): void;
  get(id: RecordIdString): Pick<ReferenceTargetPreview, "primaryLabel" | "missing"> | null | undefined;
};

function referenceIds(value: unknown): RecordIdString[] {
  const ids: readonly unknown[] = Array.isArray(value) ? value : [value];
  return ids.filter((id): id is RecordIdString => typeof id === "string" && id.trim() !== "");
}

/** 按列收集可见行的引用，交给缓存合并查询。 */
export function preloadReferenceFields(
  rows: readonly Pick<GridRow, "values">[],
  columns: readonly (GridColumnDef | null | undefined)[],
  referenceCache: Pick<ReferenceDisplayCache, "ensure">,
): void {
  for (const col of columns) {
    if (col?.fieldType !== "reference") continue;
    const ids = new Set(rows.flatMap((row) => referenceIds(row.values[col.key])));
    if (ids.size === 0) continue;
    const displayKey = col.referenceDisplayKey;
    // 预加载跟踪行和列的变化，缓存写回只触发展示更新。
    untrack(() => referenceCache.ensure(ids, displayKey));
  }
}

export function formatColumnValue(
  value: unknown,
  col: (Pick<GridColumnDef, "fieldType" | "dateFormat"> & { key?: string }) | null | undefined,
  referenceCache: Pick<ReferenceDisplayCache, "get">,
  { resolvedReferencesOnly = false, tableName, locale }: { resolvedReferencesOnly?: boolean; tableName?: string; locale?: Locale } = {},
): string {
  if (col?.fieldType === "date") return formatDateValue(value, col.dateFormat, editorRuntime().calendarDateReview) || EMPTY_FIELD_TEXT;
  if (col?.fieldType === "single_select" && typeof value === "string" && locale) return professionalOptionLabel(tableName, col.key, value, locale);
  if (col?.fieldType !== "reference") return formatFieldValue(value);
  const ids = referenceIds(value);
  const labels = ids.flatMap((id) => {
    const preview = referenceCache.get(id);
    if (!resolvedReferencesOnly) return [preview?.primaryLabel ?? id];
    const label = preview?.primaryLabel.trim();
    return !preview?.missing && label && label !== id.trim() ? [label] : [];
  });
  return labels.length ? labels.join("；") : EMPTY_FIELD_TEXT;
}
