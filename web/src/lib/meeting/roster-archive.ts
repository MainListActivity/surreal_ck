import { buildCreateArchiveSheetsTransaction } from "@surreal-ck/shared/roster-archive-provisioning";
import {
  extractNativeQuotaError,
  mapQuotaFailure,
} from "@surreal-ck/shared/native-quota";
import { ROSTER_VOTING_WEIGHT_FIELD, type RosterVotingSettings } from "@surreal-ck/shared/roster-meeting-voting";
import { ARCHIVE_SHEET_SPECS, type ArchiveKind } from "@surreal-ck/shared/workbook-system-specs";
import { StringRecordId } from "surrealdb";
import { quotaExceededMessage } from "../quota/presentation";
import { retryConflictedTransaction } from "../quota/transaction-retry";
import type { SurrealConn } from "../surreal";
import { describeWriteError } from "../workbook-data";
import type { RosterPollAgenda } from "./roster-polls";

export type RosterArchiveSheets = {
  attendanceSheet: string;
  voteSheet: string;
  ballotSheet?: string | null;
};
export type RosterArchiveConfig = Partial<RosterArchiveSheets> & {
  weightField?: string;
  votingSettings?: RosterVotingSettings;
  defaults?: { agenda?: RosterPollAgenda[]; weightField?: string };
};
export type RosterWorkbookSheet = {
  id: unknown; label: string; workbook?: unknown; workbook_name?: string; table_name: string;
  column_defs?: { key: string; label?: string; field_type?: string }[];
};

export function defaultRosterWeightField(weightColumns: readonly { key: string; label?: string }[], preferred?: string): string | undefined {
  return weightColumns.find(({ key }) => key === preferred)?.key
    ?? weightColumns.find(({ key }) => key === ROSTER_VOTING_WEIGHT_FIELD)?.key
    ?? weightColumns.find(({ key, label }) => key === "weight" || label?.trim() === "表决权数额")?.key;
}

export const archiveFields = {
  attendance: {
    meeting_id: "text", subject_id: "text", name: "text", attended: "checkbox",
    duration_ms: "number", segments: "text", timeline: "text",
  },
  vote: {
    meeting_id: "text", poll_id: "text", title: "text", version: "text", option: "text",
    label: "text", count: "number", weight: "number", ballots: "text",
  },
  ballot: {
    meeting_id: "text", poll_id: "text", poll_title: "text",
    attendee_name: "text", identity_hint: "text",
    option_label: "text", weight: "decimal",
    voted_at: "date", is_final: "checkbox",
  },
};
export { ARCHIVE_SHEET_SPECS, type ArchiveKind };
type ArchiveTable = { label: string; fields: string[]; rows: Record<string, unknown>[] };


function matchesArchiveFieldType(actual: string | undefined, key: string, expected: string): boolean {
  if (key === "weight" && (expected === "number" || expected === "decimal")) {
    return actual === "number" || actual === "decimal";
  }
  return actual === expected;
}

export function isRosterArchiveSheet(sheet: RosterWorkbookSheet, kind: ArchiveKind): boolean {
  return Object.entries(archiveFields[kind]).every(([key, type]) =>
    sheet.column_defs?.some((column) => column.key === key && matchesArchiveFieldType(column.field_type, key, type)));
}

function pickReusableSheet(
  candidates: readonly RosterWorkbookSheet[],
  kind: ArchiveKind,
  usedIds: Set<string>,
): RosterWorkbookSheet | undefined {
  const matching = candidates.filter((sheet) => !usedIds.has(String(sheet.id)) && isRosterArchiveSheet(sheet, kind));
  const preferredLabel = ARCHIVE_SHEET_SPECS[kind].label;
  return matching.find((sheet) => sheet.label === preferredLabel) ?? matching[0];
}


function formatArchiveQuotaError(err: unknown): string {
  if (extractNativeQuotaError(err)) {
    const failure = mapQuotaFailure(err, { kind: "workspace_admin" });
    if (failure.kind === "exceeded") {
      return quotaExceededMessage(failure.violations);
    }
  }
  const message = describeWriteError(err);
  if (/quota-sheets-exceeded/iu.test(message)) {
    return "当前套餐的数据表数量已达上限，无法新建归档表。请升级套餐或删除闲置数据表后重试。";
  }
  if (/quota-fields-exceeded/iu.test(message)) {
    return "当前套餐的单表字段数已达上限，无法新建归档表。请升级套餐后重试。";
  }
  return message;
}

export async function createMissingArchiveSheets(
  conn: Pick<SurrealConn, "query">,
  workbookId: string,
  existingSheets: readonly RosterWorkbookSheet[],
  rosterSheetId: string,
  options: {
    generateKey?: () => string;
  } = {},
): Promise<{
  attendanceSheet: string;
  voteSheet: string;
  ballotSheet: string;
  createdCount: number;
  reusedCount: number;
}> {
  const sameWorkbook = existingSheets.filter(
    (sheet) => String(sheet.workbook ?? "") === workbookId && String(sheet.id) !== rosterSheetId,
  );
  const used = new Set<string>([rosterSheetId]);
  const resolved: Partial<Record<ArchiveKind, string>> = {};
  const missingKinds: ArchiveKind[] = [];

  for (const kind of ["attendance", "vote", "ballot"] as const) {
    const reusable = pickReusableSheet(sameWorkbook, kind, used);
    if (reusable) {
      const id = String(reusable.id);
      used.add(id);
      resolved[kind] = id;
    } else {
      missingKinds.push(kind);
    }
  }

  if (missingKinds.length > 0) {
    const missingSpecs = missingKinds.map((kind) => ({
      kind,
      label: ARCHIVE_SHEET_SPECS[kind].label,
      columns: ARCHIVE_SHEET_SPECS[kind].columns,
    }));

    let legacyRecordQuota = true;
    try {
      const result = await conn.query<boolean>("RETURN record::exists(workspace_resource_quota:current);");
      const exists = Array.isArray(result) ? result[0] : result;
      legacyRecordQuota = exists === true;
    } catch {
      legacyRecordQuota = true;
    }

    const txn = buildCreateArchiveSheetsTransaction(workbookId, missingSpecs, {
      legacyRecordQuota,
      generateKey: options.generateKey,
    });
    try {
      await retryConflictedTransaction(() => conn.query(txn.sql, txn.bindings));
    } catch (err) {
      throw new Error(formatArchiveQuotaError(err), { cause: err });
    }
    for (const kind of missingKinds) {
      resolved[kind] = txn.createdIds[kind];
    }
  }

  return {
    attendanceSheet: resolved.attendance!,
    voteSheet: resolved.vote!,
    ballotSheet: resolved.ballot!,
    createdCount: missingKinds.length,
    reusedCount: 3 - missingKinds.length,
  };
}

export async function readRosterArchive(
  conn: Pick<SurrealConn, "query">, meeting: string, sheetId: string, kind: ArchiveKind,
): Promise<ArchiveTable> {
  if (!sheetId.startsWith("sheet:")) throw new Error("归档数据表标识无效。");
  const [sheet] = await conn.query<Pick<RosterWorkbookSheet, "table_name">>(
    "SELECT table_name FROM $sheet", { sheet: new StringRecordId(sheetId) },
  );
  if (!sheet?.table_name) throw new Error("找不到对应的归档数据表。");
  const bareMeeting = meeting.replace(/^([^:]+):⟨(.+)⟩$/u, "$1:$2");
  const rows: ArchiveTable["rows"] = [];
  const limit = 500;
  for (let offset = 0; ; offset += limit) {
    const page = await conn.query<Record<string, unknown>>(
      "SELECT * FROM type::table($table) WHERE meeting_id IN [$meeting, $bareMeeting] ORDER BY id LIMIT $limit START $offset",
      { table: sheet.table_name, meeting, bareMeeting, limit, offset },
    );
    rows.push(...page);
    if (page.length < limit) break;
  }
  const label = kind === "attendance" ? "会议签到" : kind === "vote" ? "表决统计" : "逐票明细";
  const fields = Object.keys(archiveFields[kind]);
  if (kind === "vote" && rows.some((row) => typeof row.legal_result === "string")) fields.push("legal_result");
  return { label, fields, rows };
}

function archiveText(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    if ("toISOString" in value && typeof (value as { toISOString?: unknown }).toISOString === "function") {
      return (value as { toISOString(): string }).toISOString();
    }
    return JSON.stringify(value);
  }
  return String(value);
}

function csvCell(value: unknown): string {
  let text = archiveText(value);
  if (typeof value === "string" && (/^[\s\uFEFF]*[=+@－＝＋＠-]/u.test(text) || /^[\t\r\n]/u.test(text))) {
    text = "'" + text;
  }
  return /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function buildRosterArchiveCsv(table: ArchiveTable): string {
  const lines = [table.fields.map(csvCell).join(",")];
  for (const row of table.rows) lines.push(table.fields.map((field) => csvCell(row[field])).join(","));
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export function printRosterArchive(target: Window, meetingTitle: string, table: ArchiveTable) {
  const doc = target.document;
  doc.documentElement.lang = "zh-CN";
  doc.title = `${meetingTitle} · ${table.label}`;
  const style = doc.createElement("style");
  style.textContent = "@page{size:A4 landscape;margin:12mm}body{font:11px sans-serif}table{width:100%;table-layout:fixed;border-collapse:collapse}th,td{border:1px solid #888;padding:3px;vertical-align:top;overflow-wrap:anywhere}td{white-space:pre-wrap}";
  doc.head.append(style);
  const heading = doc.createElement("h1");
  heading.textContent = doc.title;
  const grid = doc.createElement("table");
  const header = grid.createTHead().insertRow();
  for (const field of table.fields) {
    const cell = doc.createElement("th");
    cell.scope = "col";
    cell.textContent = field;
    header.append(cell);
  }
  const body = grid.createTBody();
  for (const row of table.rows) {
    const line = body.insertRow();
    for (const field of table.fields) line.insertCell().textContent = archiveText(row[field]);
  }
  doc.body.replaceChildren(heading, grid);
  target.focus();
  target.print();
}
