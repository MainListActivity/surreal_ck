import { editorRuntime } from "./i18n/editor-runtime";
import type { GridFieldType } from "@surreal-ck/shared/field-schema";
import { CALENDAR_DATE_FORMAT, DEFAULT_DATE_FORMAT, parseCalendarDateInput } from "@surreal-ck/shared/date-format";
import { officeZh, type OfficeMessages } from "./i18n/office.zh";

export type CsvImportFieldType = Extract<GridFieldType, "text" | "number" | "decimal" | "date">;

export type CsvImportField = {
  key: string;
  label: string;
  fieldType: CsvImportFieldType;
  sourceIndex: number;
  dateFormat?: string;
};

export type ParsedCsvImport = {
  fileName: string;
  workbookName: string;
  fields: CsvImportField[];
  rows: string[][];
  previewRows: string[][];
};

export type SkippedCsvRow = {
  rowNumber: number;
  reason: string;
};

export type ConvertedCsvImport = {
  records: Array<Record<string, unknown>>;
  skipped: SkippedCsvRow[];
};

const MONEY_HEADER = /(金额|价款|价格|费用|余额|收入|支出|成本|单价|合计|总计)/;
const CURRENCY_MARK = /[￥¥$€£]/;
const NUMBER_LITERAL = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

export function parseCsvImport(
  source: string,
  fileName: string,
  naming: OfficeMessages["importNaming"] = officeZh.importNaming,
): ParsedCsvImport {
  const rows = parseCsvRows(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
  if (rows.length === 0 || rows[0]!.every((cell) => cell.trim() === "")) {
    throw new Error(editorRuntime().missingHeader);
  }

  const header = rows[0]!;
  const dataRows = rows.slice(1).map((row) => normalizeRowWidth(row, header.length));
  const fields = header.map((label, sourceIndex): CsvImportField => {
    const finalLabel = label.trim() || naming.field(sourceIndex + 1);
    const values = dataRows.map((row) => row[sourceIndex] ?? "");
    const fieldType = inferFieldType(finalLabel, values);
    return {
      key: `field_${sourceIndex + 1}`,
      label: finalLabel,
      fieldType,
      sourceIndex,
      ...(fieldType === "date" ? { dateFormat: importedDateFormat(values) } : {}),
    };
  });

  const workbookName = fileName.replace(/\.csv$/i, "").trim() || naming.workbook;
  return {
    fileName,
    workbookName,
    fields,
    rows: dataRows,
    previewRows: dataRows.slice(0, 20),
  };
}

export function convertCsvImportRows(
  rows: string[][],
  fields: CsvImportField[],
): ConvertedCsvImport {
  const records: Array<Record<string, unknown>> = [];
  const skipped: SkippedCsvRow[] = [];

  for (const [index, row] of rows.entries()) {
    if (row.every((cell) => cell.trim() === "")) {
      skipped.push({ rowNumber: index + 2, reason: editorRuntime().blankRecord });
      continue;
    }

    const record: Record<string, unknown> = {};
    let failure: string | null = null;
    for (const field of fields) {
      const raw = row[field.sourceIndex]?.trim() ?? "";
      if (!raw) continue;
      const converted = convertValue(raw, field.fieldType);
      if (!converted.ok) {
        failure = editorRuntime().fieldProblem(field.label.trim() || field.key, converted.reason);
        break;
      }
      record[field.key] = converted.value;
    }

    if (failure) skipped.push({ rowNumber: index + 2, reason: failure });
    else records.push(record);
  }

  return { records, skipped };
}

export function parseCsvRows(source: string): string[][] {
  if (!source) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }

    if (char === '"' && cell === "") quoted = true;
    else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (char === "\r" && source[index + 1] === "\n") index += 1;
    } else cell += char;
  }

  if (quoted) throw new Error(editorRuntime().unclosedQuote);
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function normalizeRowWidth(row: string[], width: number): string[] {
  return Array.from({ length: width }, (_, index) => row[index] ?? "");
}

function inferFieldType(label: string, values: string[]): CsvImportFieldType {
  const present = values.map((value) => value.trim()).filter(Boolean);
  if (present.length === 0) return "text";
  if (present.every((value) => parseImportedDate(value) !== null)) return "date";
  if (present.every((value) => parseNumericValue(value) !== null)) {
    const decimal = MONEY_HEADER.test(label)
      || present.some((value) => CURRENCY_MARK.test(value) || value.replace(/,/g, "").includes("."));
    return decimal ? "decimal" : "number";
  }
  return "text";
}

function parseNumericValue(value: string): number | null {
  const normalized = value
    .trim()
    .replace(/^\((.*)\)$/, "-$1")
    .replace(/[￥¥$€£\s]/g, "");
  if (!NUMBER_LITERAL.test(normalized)) return null;
  const result = Number(normalized.replace(/,/g, ""));
  return Number.isFinite(result) ? result : null;
}

const DATE_ONLY = /^(\d{4})(?:[-/年])(\d{1,2})(?:[-/月])(\d{1,2})(?:日)?$/u;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/u;

/** CSV 无时间的日期仍写 UTC 零点；显式时刻（含可选时区）不丢失。 */
export function parseImportedDate(value: string, dateOnly = false): Date | null {
  const raw = value.trim();
  const match = DATE_ONLY.exec(raw);
  if (match) {
    const [, y, m, d] = match;
    return parseCalendarDateInput(`${y}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}`);
  }
  if (dateOnly) return null;
  const instant = DATE_TIME.exec(raw);
  if (!instant) return null;
  const [, day, hour, minute, second = "00", fraction = "", zone = ""] = instant;
  if (!parseCalendarDateInput(day!) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
  const normalized = `${day}T${hour}:${minute}:${second}${fraction}${zone}`;
  const date = new Date(normalized);
  if (!Number.isFinite(date.getTime())) return null;
  // 无时区是本地日期时间。不能把夏令时缺失的时刻悄悄滚进下一小时。
  if (!zone && (date.getHours() !== Number(hour) || date.getMinutes() !== Number(minute)
    || date.getSeconds() !== Number(second))) return null;
  return date;
}

/** 日期时间识别供导入预览复用；不另走一套解析。 */
export function importedDateHasTime(value: string): boolean {
  return DATE_TIME.test(value.trim()) && parseImportedDate(value) !== null;
}

function importedDateFormat(values: string[]): string {
  return values.some(importedDateHasTime)
    ? DEFAULT_DATE_FORMAT : CALENDAR_DATE_FORMAT;
}

/** 用户在确认界面修改字段类型后仍按当前实际文件内容确定新列格式。 */
export function csvImportDateFormat(field: CsvImportField, rows: string[][]): string | undefined {
  if (field.fieldType !== "date") return undefined;
  return importedDateFormat(rows.map((row) => row[field.sourceIndex] ?? ""));
}

function convertValue(
  value: string,
  fieldType: CsvImportFieldType,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (fieldType === "text") return { ok: true, value };
  if (fieldType === "date") {
    const date = parseImportedDate(value);
    return date ? { ok: true, value: date } : { ok: false, reason: editorRuntime().invalidDate };
  }
  const number = parseNumericValue(value);
  if (number === null) {
    return { ok: false, reason: fieldType === "number" ? editorRuntime().invalidInteger : editorRuntime().invalidDecimal };
  }
  if (fieldType === "number" && !Number.isInteger(number)) {
    return { ok: false, reason: editorRuntime().invalidInteger };
  }
  return { ok: true, value: number };
}
