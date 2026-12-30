import { localTimestamp } from "./local-time";
import { claimCsvCell } from "@surreal-ck/shared/claims-portal";
import { DateTime } from "surrealdb";
import { toRecordId } from "./record-id";
import type { EditorMessages } from "./i18n/editor.zh";
import type { SurrealConn } from "./surreal";

type HistoryCopy = EditorMessages["history"];
export type RecordChange = { field: string; before?: unknown; after?: unknown };
export type RecordHistoryEntry = {
  id: string;
  at: string;
  /** 数据库归因的操作人；系统写入时没有。 */
  actor: string | null;
  hasActor: boolean;
  kind: "create" | "update" | "delete";
  source: keyof HistoryCopy["sources"];
  batch: string | null;
  changes: RecordChange[];
};
type HistoryReader = Pick<SurrealConn, "query">;

function dateTimeIso(value: unknown): string | null {
  const date = value instanceof DateTime ? value.toDate() : value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

const PAGE = 500;
const SOURCES = new Set(["sheet", "bulk", "ai", "import", "review", "sync"]);

function toEntry(row: Record<string, unknown>): RecordHistoryEntry {
  const [source = "", batch] = typeof row.change_source === "string" ? row.change_source.split(":") : [];
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
  return {
    id: String(row.id),
    at: dateTimeIso(row.created_at) ?? "",
    actor: text(row.actor_name) ?? text(row.actor_email),
    hasActor: row.actor != null,
    kind: row.change_kind === "create" || row.change_kind === "delete" ? row.change_kind : "update",
    source: SOURCES.has(source) ? source as RecordHistoryEntry["source"] : "direct",
    batch: batch ?? null,
    changes: Array.isArray(row.changes) ? row.changes as RecordChange[] : [],
  };
}

/** 可见范围由数据库权限决定；这里只按目标记录筛选。 */
export async function loadRecordHistory(
  conn: HistoryReader, recordId: string, options: { limit: number; start?: number },
): Promise<RecordHistoryEntry[]> {
  const rows = await conn.query<Record<string, unknown>>(
    `SELECT id, actor, actor.display_name AS actor_name, actor.email AS actor_email, change_kind, change_source, changes, created_at
     FROM activity_event WHERE target = $target AND change_kind != NONE
     ORDER BY created_at DESC, id DESC LIMIT $limit START $start`,
    { target: toRecordId(recordId), limit: options.limit, start: options.start ?? 0 },
  );
  return rows.map(toEntry);
}

/** 导出读完整历史；期间新增的记录可能让分页错位，按 id 去重。 */
export async function loadFullRecordHistory(conn: HistoryReader, recordId: string): Promise<RecordHistoryEntry[]> {
  const entries = new Map<string, RecordHistoryEntry>();
  for (let start = 0; ; start += PAGE) {
    const page = await loadRecordHistory(conn, recordId, { limit: PAGE, start });
    for (const entry of page) entries.set(entry.id, entry);
    if (page.length < PAGE) return [...entries.values()];
  }
}

export function historyActor(entry: RecordHistoryEntry, copy: HistoryCopy): string {
  return entry.actor ?? (entry.hasActor ? copy.unknownUser : copy.system);
}

export function historyColumn(field: string, labels: ReadonlyMap<string, string>, copy: HistoryCopy): string {
  return labels.get(field) ?? (Object.hasOwn(copy.columns, field) ? copy.columns[field as keyof HistoryCopy["columns"]] : field);
}

export function historyValue(value: unknown, copy: HistoryCopy): string {
  if (value === null || value === undefined || value === "") return copy.blank;
  if (typeof value === "boolean") return value ? copy.yes : copy.no;
  if (Array.isArray(value)) return value.map((item) => historyValue(item, copy)).join("、");
  return (typeof value === "object" ? dateTimeIso(value) : null) ?? String(value);
}

export function buildRecordHistoryCsv(
  recordId: string, entries: readonly RecordHistoryEntry[], labels: ReadonlyMap<string, string>, copy: HistoryCopy,
): string {
  const lines = [[...copy.csv]];
  for (const entry of entries) {
    const head = [localTimestamp(entry.at), historyActor(entry, copy), recordId, copy.kinds[entry.kind], copy.sources[entry.source], entry.batch ?? ""];
    if (!entry.changes.length) lines.push([...head, "", "", ""]);
    for (const change of entry.changes) {
      lines.push([...head, historyColumn(change.field, labels, copy), historyValue(change.before, copy), historyValue(change.after, copy)]);
    }
  }
  return "﻿" + lines.map((line) => line.map(claimCsvCell).join(",")).join("\r\n") + "\r\n";
}
