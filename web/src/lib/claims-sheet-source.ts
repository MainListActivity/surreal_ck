import type { SurrealConn } from "./surreal";

/**
 * 「从台账表导入名册」的数据来源：把工作区里某张表的行转成 CSV 字节，
 * 交给债权对账导入现有的「解析 → 人工确认列映射 → 逐行校验写入」流程。
 * 这里只读台账，不新增写入路径。
 */

export type LedgerSheetColumn = { key: string; label?: string; fieldType?: string; field_type?: string };
export type LedgerSheetOption = {
  id: string;
  label: string;
  tableName: string;
  workbookName?: string;
  columns: LedgerSheetColumn[];
};

/** 一次最多带入的行数；超出时提示改用文件导入，避免一次性把大表拉进浏览器。 */
export const SHEET_IMPORT_MAX_ROWS = 5000;

type SheetRecord = {
  id: unknown;
  label?: string;
  table_name?: string;
  workbook_name?: string;
  column_defs?: LedgerSheetColumn[];
};

function columnType(column: LedgerSheetColumn): string {
  return column.fieldType ?? column.field_type ?? "text";
}

/** 可作为名册来源的列：引用、附件等存的是记录 ID 或对象，带进 CSV 没有意义。 */
export function importableColumns(columns: readonly LedgerSheetColumn[]): LedgerSheetColumn[] {
  return columns.filter((column) => !["reference", "attachment", "formula"].includes(columnType(column)));
}

export async function listLedgerSheets(conn: SurrealConn): Promise<LedgerSheetOption[]> {
  const records = await conn.query<SheetRecord>(
    "SELECT id, label, table_name, column_defs, workbook.name AS workbook_name FROM sheet ORDER BY label",
  );
  return records
    .filter((record): record is SheetRecord & { table_name: string } => typeof record.table_name === "string")
    .map((record) => ({
      id: String(record.id),
      label: record.label || record.table_name,
      tableName: record.table_name,
      workbookName: record.workbook_name,
      columns: importableColumns(record.column_defs ?? []),
    }))
    .filter((sheet) => sheet.columns.length > 0);
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function csvCell(text: string): string {
  return /[",\r\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
}

/** 表头用列的显示名，便于按同义表头自动建议映射；空行不输出。 */
export function sheetRowsToCsv(columns: readonly LedgerSheetColumn[], rows: readonly Record<string, unknown>[]): string {
  const header = columns.map((column) => csvCell(column.label || column.key)).join(",");
  const body = rows
    .map((row) => columns.map((column) => cellText(row[column.key]).trim()))
    .filter((cells) => cells.some((cell) => cell.length > 0))
    .map((cells) => cells.map(csvCell).join(","));
  return [header, ...body].join("\r\n");
}

export async function readSheetAsCsv(conn: SurrealConn, sheet: LedgerSheetOption): Promise<{ data: ArrayBuffer; rowCount: number }> {
  const rows = await conn.query<Record<string, unknown>>(
    "SELECT * FROM type::table($table) ORDER BY id LIMIT $limit",
    { table: sheet.tableName, limit: SHEET_IMPORT_MAX_ROWS + 1 },
  );
  if (rows.length > SHEET_IMPORT_MAX_ROWS) {
    throw new Error(`「${sheet.label}」超过 ${SHEET_IMPORT_MAX_ROWS} 行，请导出为文件后用「导入名册」上传。`);
  }
  const bytes = new TextEncoder().encode(sheetRowsToCsv(sheet.columns, rows));
  return { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, rowCount: rows.length };
}
