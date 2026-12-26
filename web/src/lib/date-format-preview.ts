import { calendarDateKey, calendarDateReviewValue, formatDateValue, isCalendarDateFormat } from "@surreal-ck/shared/date-format";
import { gridColumnToStoredDef, normalizeGridColumnDef } from "@surreal-ck/shared/field-schema";
import type { GridColumnDef } from "@surreal-ck/shared/dto";

export type CalendarFormatPreviewRow = {
  recordId: string;
  original: string;
  candidate: string;
  display: string;
  review: boolean;
};
export type CalendarFormatPreview = {
  token: string;
  fieldKey: string;
  fieldLabel: string;
  dateFormat: string;
  total: number;
  canonical: number;
  review: number;
  empty: number;
  rows: CalendarFormatPreviewRow[];
};

export function isCalendarFormatChange(before: GridColumnDef, after: GridColumnDef): boolean {
  return before.fieldType === "date" && after.fieldType === "date"
    && !isCalendarDateFormat(before.dateFormat) && isCalendarDateFormat(after.dateFormat);
}

export function onlyCalendarFormatChanged(before: GridColumnDef, after: GridColumnDef): boolean {
  if (!isCalendarFormatChange(before, after)) return false;
  const withoutFormat = (column: GridColumnDef) => JSON.stringify(gridColumnToStoredDef(normalizeGridColumnDef({ ...column, dateFormat: undefined })));
  return withoutFormat(before) === withoutFormat(after);
}

/** Exact comparison uses the actual ISO representation, including SDK nanoseconds. */
export function calendarFormatValuesKey(rows: readonly Record<string, unknown>[], field: string): string {
  return JSON.stringify(rows.map((row) => [String(row.id), row[field] == null ? null : String(row[field])]));
}

export function calendarFormatPreviewRows(rows: readonly Record<string, unknown>[], field: string, format: string) {
  const result: CalendarFormatPreviewRow[] = [];
  let empty = 0;
  let review = 0;
  for (const row of rows) {
    const value = row[field];
    if (value == null || value === "") { empty++; continue; }
    const prior = calendarDateReviewValue(value);
    const key = calendarDateKey(value);
    if (!prior && !key) throw new Error("invalid-date");
    if (prior) review++;
    result.push({
      recordId: String(row.id), original: String(value),
      candidate: prior ? formatDateValue(value, "YYYY-MM-DD HH:mm:ss").slice(0, 10) : key,
      // Legacy value is never assigned to the candidate day.
      display: formatDateValue(value, format),
      review: prior !== null,
    });
  }
  return { total: rows.length, empty, review, canonical: result.length - review, rows: result };
}
