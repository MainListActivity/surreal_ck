import { meetingRuntime } from "../i18n/meeting-runtime";
import { buildCreateArchiveSheetsTransaction } from "@surreal-ck/shared/roster-archive-provisioning";
import {
  extractNativeQuotaError,
  mapQuotaFailure,
} from "@surreal-ck/shared/native-quota";
import { ROSTER_VOTING_WEIGHT_FIELD, type RosterVotingSettings } from "@surreal-ck/shared/roster-meeting-voting";
import {
  ABSENT_AND_ABSTAIN_RULE_TEXT, POLL_MATTER_TYPES, REORG_VOTING_GROUP_KEYS, SECURED_ONLY_INELIGIBLE_REASON,
  VOTING_WEIGHT_BASIS_KINDS, describeDualVotingBases, type ReorganizationGroupedSummary,
} from "@surreal-ck/shared/roster-polls";
import { readArchivedEvaluation, readTallyNotice, TALLY_NOTICE_KINDS, type ArchivedEvaluation, type TallyNotice } from "@surreal-ck/shared/roster-meeting-tally";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";
import { ARCHIVE_SHEET_SPECS, type ArchiveKind } from "@surreal-ck/shared/workbook-system-specs";
import { StringRecordId } from "surrealdb";
import { ballotChoiceText, ballotIneligibleReasonText, rosterIdentityHintText } from "../i18n/meeting";
import { meetingZh, type MeetingMessages } from "../i18n/meeting.zh";
import { localeTag, type Locale } from "../i18n/locale";
import { quotaExceededMessage } from "../quota/presentation";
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
  archived?: boolean;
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
type ArchiveTable = { label: string; fields: string[]; rows: Record<string, unknown>[]; notices?: string[] };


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
    return meetingRuntime().archiveTables;
  }
  if (/quota-fields-exceeded/iu.test(message)) {
    return meetingRuntime().archiveFields;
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
      await conn.query(txn.sql, txn.bindings);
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
  if (!sheetId.startsWith("sheet:")) throw new Error(meetingRuntime().archiveInvalid);
  const [sheet] = await conn.query<Pick<RosterWorkbookSheet, "table_name">>(
    "SELECT table_name FROM $sheet", { sheet: new StringRecordId(sheetId) },
  );
  if (!sheet?.table_name) throw new Error(meetingRuntime().archiveMissing);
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
  const label = meetingZh.rosterExports.archiveTitles[kind];
  const fields = Object.keys(archiveFields[kind]);
  if (kind === "vote" && rows.some((row) => typeof row.legal_result === "string")) fields.push("legal_result");
  const notices = [...archivedTallyNotices(rows).values()].map(({ title, notice }) => meetingZh.tallyNotice.titled(title, tallyNoticeLabel(notice, meetingZh.tallyNotice)));
  return { label, fields, rows, ...(notices.length ? { notices } : {}) };
}

/** 计票说明的展示文字。更正过的结果附更正时间，有归档后补录的线下票时一并标明。 */
export function tallyNoticeLabel(notice: TallyNotice, copy: MeetingMessages["tallyNotice"]): string {
  return [copy.kinds[notice.kind], ...(notice.correctedAt ? [copy.correctedAt(formatBeijingTime(notice.correctedAt))] : []),
    ...(notice.offlineBackfilled ? [copy.offlineBackfilled] : [])].join(copy.separator);
}

/** 归档时保存的判定结果，按议题编号索引。历史归档的自由文本不含判定明细。 */
export function archivedEvaluations(rows: readonly Record<string, unknown>[]): Map<string, ArchivedEvaluation> {
  const found = new Map<string, ArchivedEvaluation>();
  for (const { poll_id, legal_result } of rows) {
    if (typeof poll_id !== "string" || typeof legal_result !== "string") continue;
    try {
      const evaluation = readArchivedEvaluation(JSON.parse(legal_result));
      if (evaluation) found.set(poll_id, evaluation);
    } catch { /* 历史归档的自由文本。 */ }
  }
  return found;
}

/** 归档时保存的计票说明，按议题编号索引。旧归档没有说明。 */
export function archivedTallyNotices(rows: readonly Record<string, unknown>[]): Map<string, { title: string; notice: TallyNotice }> {
  const found = new Map<string, { title: string; notice: TallyNotice }>();
  for (const { poll_id, title, legal_result } of rows) {
    if (typeof poll_id !== "string" || typeof legal_result !== "string") continue;
    try {
      const notice = readTallyNotice(JSON.parse(legal_result));
      if (notice) found.set(poll_id, { title: String(title ?? ""), notice });
    } catch { /* 历史归档的自由文本不含计票说明。 */ }
  }
  return found;
}

const archivedIneligibleSuffix = meetingZh.rosterExports.annotatedChoice("", SECURED_ONLY_INELIGIBLE_REASON);

type ArchiveCopy = Pick<MeetingMessages, "tallyNotice" | "rosterExports" | "votingBasisList" | "votingDetails" | "resolutionNotice">;

function localizeArchiveVotingJson(value: unknown, copy: ArchiveCopy): unknown {
  if (typeof value !== "string") return value;
  try {
    let translated = false;
    const data: unknown = JSON.parse(value, function (this: Record<string, unknown>, key, entry: unknown) {
      if (typeof entry !== "string") return entry;
      const localized = localizeArchiveVotingText(this, key, entry, copy);
      translated ||= localized !== entry;
      return localized;
    });
    return translated ? JSON.stringify(data) : value;
  } catch {
    return value;
  }
}

function localizeArchiveVotingText(row: Record<string, unknown>, key: string, entry: string, copy: ArchiveCopy): string {
  if (key === "tallyNoticeText") {
    const kind = TALLY_NOTICE_KINDS.find((entry) => entry === row.kind);
    return kind ? copy.tallyNotice.kinds[kind] : entry;
  }
  if (key === "ineligibleReason") return ballotIneligibleReasonText(entry, copy.rosterExports);
  if (key === "absentAndAbstainRuleText" && entry === ABSENT_AND_ABSTAIN_RULE_TEXT) return copy.resolutionNotice.absentRule;
  if (key === "weightBasisLabel") {
    const weightBasis = VOTING_WEIGHT_BASIS_KINDS.find(basis => basis === row.weightBasis);
    return weightBasis ? copy.votingDetails.weightBases[weightBasis] : entry;
  }
  if (key === "headcountBasisText" || key === "amountBasisText") {
    const matterType = POLL_MATTER_TYPES.find(type => describeDualVotingBases(type)[key] === entry);
    return matterType ? copy.votingBasisList.describe(matterType)[key] : entry;
  }
  if (key === "matterTypeLabel") {
    const matterType = POLL_MATTER_TYPES.find(type => type === row.matterType);
    return matterType ? copy.votingDetails.matterType({
      matterType, matterTypeLabel: entry, matterTypeIsLegacyDefault: row.matterTypeIsLegacyDefault === true,
    }) : entry;
  }
  const { approveCount, totalAttendees, countPercentText, countPassed, approveWeight,
    totalUnsecuredWeight, weightPercentText, requiredWeightLabel, weightPassed, basisInsufficient, passed } = row;
  if (key === "countConditionText" && typeof approveCount === "number" && typeof totalAttendees === "number"
    && typeof countPercentText === "string" && typeof countPassed === "boolean") {
    return copy.votingDetails.countCondition({ approveCount, totalAttendees, countPercentText, countPassed, countConditionText: entry });
  }
  if (key === "weightConditionText" && typeof approveWeight === "number" && typeof totalUnsecuredWeight === "number"
    && typeof weightPercentText === "string" && typeof requiredWeightLabel === "string" && typeof weightPassed === "boolean") {
    return copy.votingDetails.weightCondition({
      approveWeight, totalUnsecuredWeight, weightPercentText, requiredWeightLabel, weightPassed, weightConditionText: entry,
    });
  }
  if (key === "summaryText") {
    if (typeof basisInsufficient === "boolean" && typeof passed === "boolean") {
      return copy.resolutionNotice.verdict({ basisInsufficient, passed });
    }
    const { status, groups } = row;
    if (Array.isArray(groups) && (status === "all_passed" || status === "all_failed" || status === "partial_failed" || status === "basis_insufficient")) {
      const groupResults = groups.flatMap((group: unknown): ReorganizationGroupedSummary["groups"] => {
        if (!group || typeof group !== "object" || !("key" in group) || !("status" in group)) return [];
        const groupKey = REORG_VOTING_GROUP_KEYS.find(key => group.key === key);
        const groupStatus = group.status;
        return groupKey && (groupStatus === "passed" || groupStatus === "failed" || groupStatus === "basis_insufficient")
          ? [{ key: groupKey, status: groupStatus }] : [];
      });
      return copy.resolutionNotice.groupedVerdict({ status, groups: groupResults, summaryText: entry });
    }
  }
  return entry;
}

export function localizeRosterArchive(
  table: ArchiveTable,
  kind: ArchiveKind,
  language: Locale,
  copy: ArchiveCopy,
): ArchiveTable {
  if (language === "zh") return table;
  const { rosterExports } = copy;
  const notices = [...archivedTallyNotices(table.rows).values()].map(({ title, notice }) => copy.tallyNotice.titled(title, tallyNoticeLabel(notice, copy.tallyNotice)));
  return {
    ...table,
    ...(notices.length ? { notices } : {}),
    label: rosterExports.archiveTitles[kind],
    rows: table.rows.map(row => {
      if (kind === "attendance" && typeof row.attended === "boolean") {
        return { ...row, attended: row.attended ? rosterExports.archiveAttendance.attended : rosterExports.archiveAttendance.absent };
      }
      if (kind === "ballot") {
        const { option_label, identity_hint } = row;
        return {
          ...row,
          option_label: typeof option_label === "string" && option_label.endsWith(archivedIneligibleSuffix)
            ? ballotChoiceText(option_label.slice(0, -archivedIneligibleSuffix.length), SECURED_ONLY_INELIGIBLE_REASON, rosterExports)
            : option_label,
          identity_hint: typeof identity_hint === "string" ? rosterIdentityHintText(identity_hint, rosterExports) : identity_hint,
        };
      }
      if (kind === "vote") {
        return {
          ...row,
          legal_result: localizeArchiveVotingJson(row.legal_result, copy),
          ballots: localizeArchiveVotingJson(row.ballots, copy),
        };
      }
      return row;
    }),
  };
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

export function printRosterArchive(target: Window, meetingTitle: string, table: ArchiveTable, language: Locale = "zh") {
  const doc = target.document;
  doc.documentElement.lang = localeTag(language);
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
  const notices = (table.notices ?? []).map((text) => {
    const line = doc.createElement("p");
    line.textContent = text;
    return line;
  });
  doc.body.replaceChildren(heading, ...notices, grid);
  target.focus();
  target.print();
}
