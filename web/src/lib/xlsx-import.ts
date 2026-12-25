import * as XLSX from "xlsx";
import { parseCsvImport, type CsvImportField } from "./csv-import";
import { officeZh, type OfficeMessages } from "./i18n/office.zh";
import { excelCalendarCell } from "./excel-calendar-cell";
import { assertSpreadsheetImportSize } from "./spreadsheet-import-limits";

export type XlsxSheetStatus = "ready" | "empty" | "invalid";

export type ParsedXlsxSheet = {
  name: string;
  status: XlsxSheetStatus;
  issue: string | null;
  fields: CsvImportField[];
  rows: string[][];
  previewRows: string[][];
};

export type ParsedXlsxImport = {
  fileName: string;
  workbookName: string;
  sheets: ParsedXlsxSheet[];
};

export function parseXlsxImport(
  data: ArrayBuffer | Uint8Array,
  fileName: string,
  naming: OfficeMessages["importNaming"] = officeZh.importNaming,
): ParsedXlsxImport {
  assertSpreadsheetImportSize(data.byteLength);
  const workbook = XLSX.read(data, { type: "array", cellDates: false, cellNF: true });
  const visibility = new Map(
    (workbook.Workbook?.Sheets ?? []).map((sheet) => [sheet.name, sheet.Hidden ?? 0]),
  );
  const sheets = workbook.SheetNames
    .filter((name) => visibility.get(name) !== 1 && visibility.get(name) !== 2)
    .map((name) => parseSheet(name, workbook.Sheets[name]!, workbook.Workbook?.WBProps?.date1904 === true, naming));

  return {
    fileName,
    workbookName: fileName.replace(/\.(?:xlsx|xls)$/iu, "").trim() || naming.workbook,
    sheets,
  };
}

function parseSheet(name: string, worksheet: XLSX.WorkSheet, date1904: boolean, naming: OfficeMessages["importNaming"]): ParsedXlsxSheet {
  if (!worksheet["!ref"]) return emptySheet(name, naming.emptySheet);
  const rawRows = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
    header: 1,
    raw: true,
    defval: "",
    blankrows: true,
  });
  const range = XLSX.utils.decode_range(worksheet["!ref"]);
  const rows = rawRows.map((row, r) => row.map((value, c) =>
    excelCalendarCell(XLSX, worksheet[XLSX.utils.encode_cell({ r: range.s.r + r, c: range.s.c + c })], date1904)
      ?? (value == null ? "" : String(value))));
  if (!rows.length || rows[0]!.every((cell) => !cell.trim())) return emptySheet(name, naming.emptySheet);

  const headers = rows[0]!.map((header) => header.trim());
  const duplicates = [...new Set(headers.filter((header, index) =>
    header && headers.indexOf(header) !== index))];
  if (duplicates.length) {
    return {
      name,
      status: "invalid",
      issue: naming.duplicateHeaders(duplicates),
      fields: [],
      rows: rows.slice(1),
      previewRows: rows.slice(1, 21),
    };
  }

  const parsed = parseCsvImport(toCsv(rows), `${name}.csv`, naming);
  return {
    name,
    status: "ready",
    issue: null,
    fields: parsed.fields,
    rows: parsed.rows,
    previewRows: parsed.previewRows,
  };
}

function emptySheet(name: string, issue: string): ParsedXlsxSheet {
  return {
    name,
    status: "empty",
    issue,
    fields: [],
    rows: [],
    previewRows: [],
  };
}

function toCsv(rows: string[][]): string {
  return rows.map((row) => row.map((cell) => {
    if (!/[",\r\n]/u.test(cell)) return cell;
    return `"${cell.replace(/"/gu, '""')}"`;
  }).join(",")).join("\n");
}
