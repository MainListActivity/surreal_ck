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
      index === 0 ? (Date.UTC(2026, 6, 1) - Date.UTC(1899, 11, 30)) / 86400000 : `2026-07-${String(index + 1).padStart(2, "0")}`,
      index + 1,
    ]),
  ], { cellDates: true });
  claims.B2!.z = "yyyy-mm-dd";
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
    const sheet = XLSX.utils.aoa_to_sheet([
      ["债权人名称", "申报日期", "申报金额"],
      ["债权人 1", (Date.UTC(2026, 6, 1) - Date.UTC(1899, 11, 30)) / 86400000, 1000],
      ["债权人 2", "2026-07-15", "2,000"],
    ]);
    sheet.B2!.z = "yyyy-mm-dd";
    XLSX.utils.book_append_sheet(workbook, sheet, "债权申报表");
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


describe("Excel 原始日历序列解析", () => {
  for (const date1904 of [false, true]) test(`日期系统 ${date1904 ? 1904 : 1900} 保留纯日、显式午夜、时分秒与混合列`, () => {
    const workbook = XLSX.utils.book_new();
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    const serial = (Date.UTC(2026, 11, 25) - epoch) / 86400000;
    const time = serial + (12 * 3600 + 34 * 60 + 56) / 86400;
    const sheet = XLSX.utils.aoa_to_sheet([
      ["纯日", "明确午夜", "时间", "混合", "文本日期"],
      [serial, serial, time, serial, "2026-12-25"],
      [serial + 1, serial + 1, time + 1, time, "2026-12-26"],
    ]);
    for (const cell of ["A2", "A3", "D2"]) sheet[cell]!.z = "yyyy-mm-dd";
    for (const cell of ["B2", "B3", "C2", "C3", "D3"]) sheet[cell]!.z = "yyyy-mm-dd hh:mm:ss";
    workbook.Workbook = { WBProps: { date1904 } };
    XLSX.utils.book_append_sheet(workbook, sheet, "日期合成");
    const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx" });
    const parsed = parseXlsxImport(bytes, "日期合成.xlsx").sheets[0]!;
    expect(parsed.rows).toEqual([
      ["2026-12-25", "2026-12-25T00:00:00", "2026-12-25T12:34:56", "2026-12-25", "2026-12-25"],
      ["2026-12-26", "2026-12-26T00:00:00", "2026-12-26T12:34:56", "2026-12-25T12:34:56", "2026-12-26"],
    ]);
    expect(parsed.fields.map(({ dateFormat }) => dateFormat)).toEqual([
      "YYYY-MM-DD", "YYYY-MM-DD HH:mm:ss", "YYYY-MM-DD HH:mm:ss",
      "YYYY-MM-DD HH:mm:ss", "YYYY-MM-DD",
    ]);
    const converted = convertCsvImportRows(parsed.rows, parsed.fields);
    expect(converted.skipped).toHaveLength(0);
    expect((converted.records[0]!.field_1 as Date).toISOString()).toBe("2026-12-25T00:00:00.000Z");
    expect((converted.records[0]!.field_5 as Date).toISOString()).toBe("2026-12-25T00:00:00.000Z");
    // An Excel serial has no absolute time zone. Unqualified date-times retain the importing local wall clock.
    const dateTime = converted.records[0]!.field_3 as Date;
    expect([dateTime.getFullYear(), dateTime.getMonth() + 1, dateTime.getDate(), dateTime.getHours(), dateTime.getMinutes(), dateTime.getSeconds()])
      .toEqual([2026, 12, 25, 12, 34, 56]);
  });
});
