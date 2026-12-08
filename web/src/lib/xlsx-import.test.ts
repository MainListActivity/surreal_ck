import { describe, expect, test } from "bun:test";
import * as XLSX from "xlsx";
import { convertCsvImportRows } from "./csv-import";
import { SPREADSHEET_IMPORT_MAX_BYTES } from "./spreadsheet-import-limits";
import { parseXlsxImport } from "./xlsx-import";

function workbookBytes(): ArrayBuffer {
  const workbook = XLSX.utils.book_new();
  const claims = XLSX.utils.aoa_to_sheet([
    ["负责人姓名", "登记日期", "登记金额"],
    ...Array.from({ length: 24 }, (_, index) => [
      `负责人 ${index + 1}`,
      index === 0 ? new Date(Date.UTC(2026, 6, 1)) : `2026-07-${String(index + 1).padStart(2, "0")}`,
      index + 1,
    ]),
  ], { cellDates: true });
  XLSX.utils.book_append_sheet(workbook, claims, "事项登记表");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([]), "空白附表");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["名称", "名称"],
    ["甲", "乙"],
  ]), "重复表头");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["内部编号"], ["1"]]), "内部数据");
  workbook.Workbook = {
    ...(workbook.Workbook ?? {}),
    Sheets: workbook.SheetNames.map((name) => ({ name, Hidden: name === "内部数据" ? 1 : 0 })),
  };
  return XLSX.write(workbook, { type: "array", bookType: "xlsx", cellDates: true });
}

describe("OIP-13 XLSX 多 Sheet 解析", () => {
  test("列出所有可见中文 Sheet，并为每个 Sheet 独立生成表头与前 20 行预览", () => {
    const parsed = parseXlsxImport(workbookBytes(), "历史巡检台账.xlsx");

    expect(parsed.fileName).toBe("历史巡检台账.xlsx");
    expect(parsed.workbookName).toBe("历史巡检台账");
    expect(parsed.sheets.map(({ name, status }) => ({ name, status }))).toEqual([
      { name: "事项登记表", status: "ready" },
      { name: "空白附表", status: "empty" },
      { name: "重复表头", status: "invalid" },
    ]);
    expect(parsed.sheets[0]!.fields.map(({ label, fieldType }) => ({ label, fieldType }))).toEqual([
      { label: "负责人姓名", fieldType: "text" },
      { label: "登记日期", fieldType: "date" },
      { label: "登记金额", fieldType: "decimal" },
    ]);
    expect(parsed.sheets[0]!.previewRows).toHaveLength(20);
    expect(parsed.sheets[0]!.previewRows[0]).toEqual(["负责人 1", "2026-07-01", "1"]);
    expect(parsed.sheets[1]!.issue).toBe("Sheet 为空");
    expect(parsed.sheets[2]!.issue).toBe("存在重复表头：名称");
  });
});

describe("XLSX 行保留与输入上限", () => {
  test("中间空行保留原始行位置，转换时标为空白记录而不压缩后续行号", () => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ["债权人名称", "申报日期"],
      ["债权人 1", "2026-07-01"],
      ["", ""],
      ["债权人 2", "2026-07-02"],
    ]), "债权申报表");
    const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx" }) as ArrayBuffer;

    const parsed = parseXlsxImport(bytes, "含空行.xlsx");
    const sheet = parsed.sheets[0]!;

    expect(sheet.rows).toEqual([
      ["债权人 1", "2026-07-01"],
      ["", ""],
      ["债权人 2", "2026-07-02"],
    ]);
    const converted = convertCsvImportRows(sheet.rows, sheet.fields);
    expect(converted.skipped).toEqual([{ rowNumber: 3, reason: "空白记录" }]);
    expect(converted.records).toHaveLength(2);
  });

  test("超过 10 MiB 的 Excel 输入在解析前拒绝", () => {
    expect(() => parseXlsxImport(new ArrayBuffer(SPREADSHEET_IMPORT_MAX_BYTES + 1), "过大.xlsx"))
      .toThrow("超过 10.0 MiB 导入上限");
  });
});

describe("CV-04 XLS 旧版 Excel 格式解析", () => {
  test("解析 .xls（BIFF8）文件：中文表头、Excel 日期、多 Sheet 与隐藏 Sheet，工作簿名去扩展名", () => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ["债权人名称", "申报日期", "申报金额"],
      ["债权人 1", new Date(Date.UTC(2026, 6, 1)), 1000],
      ["债权人 2", "2026-07-15", "2,000"],
    ], { cellDates: true }), "债权申报表");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ["名称", "名称"],
      ["甲", "乙"],
    ]), "重复表头");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["内部编号"], ["1"]]), "内部数据");
    workbook.Workbook = {
      ...(workbook.Workbook ?? {}),
      Sheets: workbook.SheetNames.map((name) => ({ name, Hidden: name === "内部数据" ? 1 : 0 })),
    };
    const bytes = XLSX.write(workbook, { type: "array", bookType: "biff8", cellDates: true });

    const parsed = parseXlsxImport(bytes, "历史债权台账.xls");

    expect(parsed.fileName).toBe("历史债权台账.xls");
    expect(parsed.workbookName).toBe("历史债权台账");
    expect(parsed.sheets.map(({ name, status }) => ({ name, status }))).toEqual([
      { name: "债权申报表", status: "ready" },
      { name: "重复表头", status: "invalid" },
    ]);
    expect(parsed.sheets[0]!.fields.map(({ label, fieldType }) => ({ label, fieldType }))).toEqual([
      { label: "债权人名称", fieldType: "text" },
      { label: "申报日期", fieldType: "date" },
      { label: "申报金额", fieldType: "decimal" },
    ]);
    expect(parsed.sheets[0]!.rows).toEqual([
      ["债权人 1", "2026-07-01", "1000"],
      ["债权人 2", "2026-07-15", "2,000"],
    ]);
    expect(parsed.sheets[1]!.issue).toBe("存在重复表头：名称");
  });
});
