import type { GridColumnDef, GridRow, RecordIdString } from "@surreal-ck/shared/dto";
import { isDraftRowId } from "./record-drafts";
import { parseRecordIdentity, recordIdentityEquals } from "./record-id";
import { loadDrafts, recordDraftNamespace, recordDraftScope, removeDraft, saveDraft } from "./session-draft";

export type RowDraftSheet = { id: RecordIdString; tableName: string; columns: GridColumnDef[] };
export type RowDraftBuckets = Record<string, GridRow[]>;
export type RowDraftPending = Map<string, Map<string, string>>;
export type RowDraftSnapshot = { draftsBySheet: RowDraftBuckets; pendingCreatesBySheet: RowDraftPending };
export type RowDraftPersistence = {
  namespace(): string | null;
  load(namespace: string, workbookId: string, sheets: readonly RowDraftSheet[]): RowDraftSnapshot;
  save(namespace: string, workbookId: string, sheets: readonly RowDraftSheet[], snapshot: RowDraftSnapshot): boolean;
};

type EncodedValue = null | string | number | boolean | { date: string } | EncodedValue[];
type StoredRow = { id: string; values: Record<string, EncodedValue>; pendingId?: string };
type StoredSheet = { sheetId: string; rows: StoredRow[] };
type StoredWorkbook = { workbookId: string; sheets: StoredSheet[] };

function encode(value: unknown): EncodedValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return { date: value.toISOString() };
  if (Array.isArray(value)) return value.map(encode);
  // Never silently drop an unfamiliar value or serialize arbitrary objects
  // (e.g. an SDK handle). The editor can still be used, but must not reload
  // on the assumption that this draft was durably captured.
  throw new Error("Unsupported new-record draft value");
}

function decode(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean"
      || (typeof value === "number" && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object" && "date" in value && typeof value.date === "string") {
    const parsed = new Date(value.date);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString() === value.date) return parsed;
  }
  throw new Error("Invalid stored new-record draft value");
}

function storageKey(workbookId: string): string | null {
  const id = parseRecordIdentity(workbookId);
  return id?.table.name === "workbook" ? "workbook/" + id.toString() : null;
}

function emptySnapshot(): RowDraftSnapshot {
  return { draftsBySheet: {}, pendingCreatesBySheet: new Map() };
}

function recordValues(row: GridRow, sheet: RowDraftSheet): Record<string, EncodedValue> {
  return Object.fromEntries(sheet.columns
    .filter(column => column.fieldType !== "formula")
    .map(column => [column.key, encode(row.values[column.key])]));
}

function restoreValues(values: unknown, sheet: RowDraftSheet): Record<string, unknown> {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("Invalid stored row values");
  const saved = values as Record<string, unknown>;
  return Object.fromEntries(sheet.columns
    .filter(column => column.fieldType !== "formula")
    .map(column => [column.key, Object.hasOwn(saved, column.key)
      ? decode(saved[column.key]) : column.fieldType === "checkbox" ? false : null]));
}

function pendingRecord(value: unknown, sheet: RowDraftSheet): string | undefined {
  return typeof value === "string" && parseRecordIdentity(value)?.table.name === sheet.tableName ? value : undefined;
}

/** Local tab storage is exclusively for unfinished grid rows. It shares the
 * existing authenticated account/workspace namespace; workbook and sheet
 * identity are checked against the actual open workbook's returned sheets.
 * No session credentials, business records, or unrelated UI are captured. */
export const workbookRowDraftPersistence: RowDraftPersistence = {
  namespace: recordDraftScope,
  load(scope, workbookId, sheets) {
    const result = emptySnapshot();
    const key = storageKey(workbookId);
    const namespace = recordDraftNamespace();
    if (!key || !namespace || scope !== recordDraftScope()) return result;
    const entry = loadDrafts("grid-row", namespace).find(item => item.key === key);
    if (!entry?.value || typeof entry.value !== "object") return result;
    const stored = entry.value as Partial<StoredWorkbook>;
    if (!recordIdentityEquals(stored.workbookId, workbookId) || !Array.isArray(stored.sheets)) return result;
    for (const sheet of sheets) {
      const matched = stored.sheets.find(item => item && recordIdentityEquals(item.sheetId, sheet.id));
      if (!matched || !Array.isArray(matched.rows)) continue;
      const ids = new Set<string>();
      const rows: GridRow[] = [];
      const pending = new Map<string, string>();
      for (const row of matched.rows) {
        if (!row || !isDraftRowId(row.id) || ids.has(row.id)) continue;
        try {
          const values = restoreValues(row.values, sheet);
          ids.add(row.id);
          rows.push({ id: row.id as RecordIdString, values });
          const pendingId = pendingRecord(row.pendingId, sheet);
          if (pendingId) pending.set(row.id, pendingId);
        } catch { /* Malformed local entries are not restored as actionable rows. */ }
      }
      if (rows.length) result.draftsBySheet[sheet.id] = rows;
      if (pending.size) result.pendingCreatesBySheet.set(sheet.id, pending);
    }
    return result;
  },
  save(scope, workbookId, sheets, snapshot) {
    const key = storageKey(workbookId);
    const namespace = recordDraftNamespace();
    if (!key || !namespace || scope !== recordDraftScope()) return false;
    try {
      const stored: StoredWorkbook = {
        workbookId,
        sheets: sheets.flatMap(sheet => {
          const drafts = snapshot.draftsBySheet[sheet.id] ?? [];
          const pending = snapshot.pendingCreatesBySheet.get(sheet.id);
          const rows = drafts.filter(row => isDraftRowId(row.id)).map(row => {
            const pendingId = pendingRecord(pending?.get(row.id), sheet);
            return {
              id: row.id,
              values: recordValues(row, sheet),
              ...(pendingId ? { pendingId } : {}),
            };
          });
          return rows.length ? [{ sheetId: sheet.id, rows }] : [];
        }),
      };
      if (!stored.sheets.length) return removeDraft("grid-row", key, namespace);
      return saveDraft({ kind: "grid-row", key, label: "record drafts", value: stored, pagePath: "" }, namespace);
    } catch { return false; }
  },
};
