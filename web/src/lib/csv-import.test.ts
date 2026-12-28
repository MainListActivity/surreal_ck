import { describe, expect, test } from "bun:test";
import { convertCsvImportRows, csvImportDateFormat, parseCsvImport } from "./csv-import";

describe("parseCsvImport — UTF-8 CSV 解析与字段推断", () => {
  test("解析 BOM、中文表头、引号与至少前 20 行预览", () => {
    const body = Array.from({ length: 24 }, (_, index) =>
      `负责人${index + 1},\"备注,第 ${index + 1} 行\",${1000 + index}`
    ).join("\r\n");

    const parsed = parseCsvImport(`\uFEFF负责人姓名,备注,登记金额\r\n${body}`, "历史事项.csv");

    expect(parsed.fileName).toBe("历史事项.csv");
    expect(parsed.workbookName).toBe("历史事项");
    expect(parsed.fields.map(({ label, fieldType }) => ({ label, fieldType }))).toEqual([
      { label: "负责人姓名", fieldType: "text" },
      { label: "备注", fieldType: "text" },
      { label: "登记金额", fieldType: "decimal" },
    ]);
    expect(parsed.previewRows).toHaveLength(20);
    expect(parsed.rows).toHaveLength(24);
    expect(parsed.previewRows[0]).toEqual(["负责人1", "备注,第 1 行", "1000"]);
  });

  test("独立推断整数、金额、日期和全空字段", () => {
    const parsed = parseCsvImport(
      [
        "序号,事项金额,发生日期,补充说明",
        "1,￥1,234.50,2026-07-01,",
        "2,2000,2026/07/02,",
        "3,,2026年7月3日,",
      ].join("\n").replace("￥1,234.50", "\"￥1,234.50\""),
      "事项.csv",
    );

    expect(parsed.fields.map((field) => field.fieldType)).toEqual([
      "number",
      "decimal",
      "date",
      "text",
    ]);
  });
});

describe("convertCsvImportRows — 用户确认后的类型转换", () => {
  test("使用用户修改的字段名称和类型，空值不写入记录", () => {
    const parsed = parseCsvImport("编号,金额,日期\n001,1,2026-07-01\n002,,", "台账.csv");
    const fields = parsed.fields.map((field) =>
      field.label === "编号"
        ? { ...field, label: "事项编号", fieldType: "text" as const }
        : field
    );

    const converted = convertCsvImportRows(parsed.rows, fields);

    expect(converted.skipped).toEqual([]);
    expect(converted.records[0]).toEqual({
      field_1: "001",
      field_2: 1,
      field_3: new Date("2026-07-01T00:00:00.000Z"),
    });
    expect(converted.records[1]).toEqual({ field_1: "002" });
  });

  test("用户把字段改成不兼容类型时跳过整条记录并保留原文件行号", () => {
    const parsed = parseCsvImport("名称,金额\n甲公司,100\n乙公司,待确认\n,", "事项.csv");
    const fields = parsed.fields.map((field) =>
      field.label === "金额" ? { ...field, fieldType: "decimal" as const } : field
    );

    const converted = convertCsvImportRows(parsed.rows, fields);

    expect(converted.records).toEqual([{ field_1: "甲公司", field_2: 100 }]);
    expect(converted.skipped).toEqual([
      { rowNumber: 3, reason: "字段“金额”不是有效金额/小数" },
      { rowNumber: 4, reason: "空白记录" },
    ]);
  });
});

describe("日历日与日期时间导入", () => {
  test("纯日期和明确时刻各自推断，即使时刻恰在午夜也不降为日期", () => {
    const parsed = parseCsvImport("日历日,时刻,混合\n2026-12-31,2026-12-31T00:00:00Z,2026-12-31\n2027-01-01,2027-01-01T12:34:56+08:00,2027-01-01T12:34:56Z", "date.csv");
    expect(parsed.fields.map(({ fieldType, dateFormat }) => [fieldType, dateFormat])).toEqual([
      ["date", "YYYY-MM-DD"], ["date", "YYYY-MM-DD HH:mm:ss"], ["date", "YYYY-MM-DD HH:mm:ss"],
    ]);
    const converted = convertCsvImportRows(parsed.rows, parsed.fields);
    expect(converted.skipped).toEqual([]);
    expect(converted.records).toEqual([
      { field_1: new Date("2026-12-31T00:00:00Z"), field_2: new Date("2026-12-31T00:00:00Z"), field_3: new Date("2026-12-31T00:00:00Z") },
      { field_1: new Date("2027-01-01T00:00:00Z"), field_2: new Date("2027-01-01T04:34:56Z"), field_3: new Date("2027-01-01T12:34:56Z") },
    ]);
    expect(csvImportDateFormat(parsed.fields[1]!, parsed.rows)).toBe("YYYY-MM-DD HH:mm:ss");
  });
});
