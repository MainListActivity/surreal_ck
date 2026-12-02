import { ENTITY_TABLE_MEMBER_PERMISSIONS } from "@surreal-ck/shared/entity-table-permissions";
import { buildSurrealFieldSchema, gridColumnToStoredDef } from "@surreal-ck/shared/field-schema";
import {
  computeEntityCapacityNeed,
  describeCapacityGaps,
  evaluateEntityCapacity,
  extractNativeQuotaError,
  mapQuotaFailure,
  type QuotaApiWorkspaceView,
} from "@surreal-ck/shared/native-quota";
import { buildRecordQuotaGuardSurql } from "@surreal-ck/shared/resource-quota";
import { ROSTER_VOTING_WEIGHT_FIELD, type RosterVotingSettings } from "@surreal-ck/shared/roster-meeting-voting";
import type { GridColumnDef } from "@surreal-ck/shared/dto";
import { StringRecordId } from "surrealdb";
import { quotaExceededMessage } from "../quota/presentation";
import { retryConflictedTransaction } from "../quota/transaction-retry";
import { toRecordId } from "../record-id";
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
export type ArchiveKind = keyof typeof archiveFields;
type ArchiveTable = { label: string; fields: string[]; rows: Record<string, unknown>[] };

export const ARCHIVE_SHEET_SPECS: Record<ArchiveKind, { label: string; columns: GridColumnDef[] }> = {
  attendance: {
    label: "《会议签到归档》",
    columns: [
      { key: "meeting_id", label: "会议ID", fieldType: "text" },
      { key: "subject_id", label: "名册主体ID", fieldType: "text" },
      { key: "name", label: "参会人姓名", fieldType: "text" },
      { key: "attended", label: "是否出席", fieldType: "checkbox" },
      { key: "duration_ms", label: "参会时长(毫秒)", fieldType: "number" },
      { key: "segments", label: "参会时段明细", fieldType: "text" },
      { key: "timeline", label: "参会流水", fieldType: "text" },
    ],
  },
  vote: {
    label: "《会议表决统计》",
    columns: [
      { key: "meeting_id", label: "会议ID", fieldType: "text" },
      { key: "poll_id", label: "议题ID", fieldType: "text" },
      { key: "title", label: "议题名称", fieldType: "text" },
      { key: "version", label: "议题版本", fieldType: "text" },
      { key: "option", label: "选项标识", fieldType: "text" },
      { key: "label", label: "选项名称", fieldType: "text" },
      { key: "count", label: "投票人数", fieldType: "number" },
      { key: "weight", label: "表决权数额", fieldType: "decimal" },
      { key: "ballots", label: "选票明细JSON", fieldType: "text" },
      { key: "legal_result", label: "法定计票结果JSON", fieldType: "text" },
    ],
  },
  ballot: {
    label: "《会议逐票明细》",
    columns: [
      { key: "meeting_id", label: "会议ID", fieldType: "text" },
      { key: "poll_id", label: "议题ID", fieldType: "text" },
      { key: "poll_title", label: "议题名称", fieldType: "text" },
      { key: "attendee_name", label: "债权人/参会人", fieldType: "text" },
      { key: "identity_hint", label: "身份尾号", fieldType: "text" },
      { key: "option_label", label: "表决选项", fieldType: "text" },
      { key: "weight", label: "表决权数额", fieldType: "decimal" },
      { key: "voted_at", label: "投票时间", fieldType: "date" },
      { key: "is_final", label: "是否最终有效票", fieldType: "checkbox" },
    ],
  },
};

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

function randomHexKey(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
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

export function buildCreateArchiveSheetsTransaction(
  workbookId: string,
  specs: readonly { kind: ArchiveKind; label: string; columns: GridColumnDef[] }[],
  options: { legacyRecordQuota?: boolean; generateKey?: () => string } = {},
): {
  sql: string;
  bindings: Record<string, unknown>;
  createdIds: Partial<Record<ArchiveKind, string>>;
} {
  const generateKey = options.generateKey ?? randomHexKey;
  const created = specs.map((spec, index) => {
    const sheetKey = generateKey();
    const sheetId = `sheet:arch_${sheetKey}`;
    const tableName = `ent_arch_${sheetKey}`;
    return { ...spec, index, sheetId, tableName };
  });

  const statements = created.map((item) => {
    const fieldDdl = item.columns
      .map((column) => {
        const schema = buildSurrealFieldSchema(column);
        return `DEFINE FIELD IF NOT EXISTS ${schema.fieldName} ON TABLE ${item.tableName} TYPE ${schema.type}${schema.assert};`;
      })
      .join("\n");
    const quotaGuard = options.legacyRecordQuota === false
      ? ""
      : buildRecordQuotaGuardSurql({ tableName: item.tableName, sheetId: toRecordId(item.sheetId) });
    return `DEFINE TABLE IF NOT EXISTS ${item.tableName} SCHEMALESS CHANGEFEED 7d
  ${ENTITY_TABLE_MEMBER_PERMISSIONS};
DEFINE FIELD IF NOT EXISTS created_at ON TABLE ${item.tableName} TYPE datetime VALUE time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE ${item.tableName} TYPE datetime VALUE time::now();
${fieldDdl}
${quotaGuard}
DEFINE EVENT OVERWRITE record_activity ON TABLE ${item.tableName} WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE" THEN { LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" }; LET $rec = IF $event = "DELETE" { $before } ELSE { $after }; CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id }; };
CREATE $sheetId${item.index} CONTENT { workbook: $workbook, label: $label${item.index}, table_name: $tableName${item.index}, column_defs: $columnDefs${item.index} };`;
  });

  const bindings: Record<string, unknown> = {
    workbook: toRecordId(workbookId),
  };
  const createdIds: Partial<Record<ArchiveKind, string>> = {};
  for (const item of created) {
    bindings[`sheetId${item.index}`] = toRecordId(item.sheetId);
    bindings[`label${item.index}`] = item.label;
    bindings[`tableName${item.index}`] = item.tableName;
    bindings[`columnDefs${item.index}`] = item.columns.map(gridColumnToStoredDef);
    createdIds[item.kind] = item.sheetId;
  }

  return {
    sql: `BEGIN TRANSACTION;\n${statements.join("\n")}\nCOMMIT TRANSACTION;`,
    bindings,
    createdIds,
  };
}

function formatArchiveQuotaError(err: unknown): string {
  if (extractNativeQuotaError(err)) {
    const failure = mapQuotaFailure(err, { kind: "workspace_admin" });
    if (failure.kind === "exceeded") {
      return `${quotaExceededMessage(failure.violations)} 如需创建 3 张会议归档表，请升级套餐或释放/删除闲置数据表后重试。`;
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
    getWorkspaceQuotaView?: () => Promise<QuotaApiWorkspaceView | null>;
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

    if (options.getWorkspaceQuotaView) {
      try {
        const view = await options.getWorkspaceQuotaView();
        if (view && "resources" in view) {
          const verdict = evaluateEntityCapacity(
            computeEntityCapacityNeed(
              missingSpecs.map((spec) => ({
                label: spec.label,
                businessFields: spec.columns.length,
                initialRecords: 0,
              })),
            ),
            view.resources,
            "ent_probe",
          );
          if (verdict.kind === "insufficient") {
            throw new Error(describeCapacityGaps(verdict.gaps));
          }
        }
      } catch (cause) {
        if (cause instanceof Error && cause.message.startsWith("当前套餐容量不足")) throw cause;
      }
    }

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
