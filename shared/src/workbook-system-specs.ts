import type { GridColumnDef } from "./dto";

export type ArchiveKind = "attendance" | "vote" | "ballot";
export const isEntityWorkbookTable = (name: string) => /^ent_[a-z0-9_]{1,59}$/u.test(name);
/**
 * 迁移 115 为这些表建了来源列和历史事件。必须与迁移逐一对应：
 * 向没有来源列的严格结构表声明来源，会让整条写入被拒绝。
 */
const RECORD_HISTORY_TABLES = new Set(["creditor_roster", "enterprise_ledger"]);
export const tracksRecordHistory = (name: string) => RECORD_HISTORY_TABLES.has(name);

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

const archiveSheetLabelsEn: Record<ArchiveKind, string> = {
  attendance: "Meeting attendance archive",
  vote: "Meeting voting summary",
  ballot: "Meeting ballot details",
};

export function archiveSheetLabel(kind: ArchiveKind, language: "zh" | "en" = "zh"): string {
  return language === "en" ? archiveSheetLabelsEn[kind] : ARCHIVE_SHEET_SPECS[kind].label;
}

export const ROSTER_COLUMN_DEFS: GridColumnDef[] = [
  { key: "subject_type", label: "主体类型", fieldType: "single_select", required: true, options: ["enterprise", "person", "individual"] },
  { key: "name", label: "名称", fieldType: "text", required: true },
  { key: "identity_code", label: "唯一识别码", fieldType: "text", required: true },
  { key: "contact_name", label: "对接联系人", fieldType: "text", required: false },
  { key: "contact_channel", label: "联系方式", fieldType: "text", required: false },
];

export const LEDGER_COLUMN_DEFS: GridColumnDef[] = [
  { key: "identity_code", label: "唯一识别码", fieldType: "text", required: true },
  { key: "principal", label: "本金", fieldType: "decimal", required: true, constraints: { min: 0 } },
  { key: "book_interest", label: "账面利息", fieldType: "decimal", required: true, constraints: { min: 0 } },
  { key: "contract_ref", label: "合同引用", fieldType: "text", required: false },
  { key: "note", label: "备注", fieldType: "text", required: false },
];
