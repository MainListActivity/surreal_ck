import { describe, expect, test } from "bun:test";
import { claimCsvCell } from "./claims-portal";

describe("claimCsvCell", () => {
  test.each(["=", "+", "-", "@", "＝", "＋", "－", "＠"])("转义公式前缀 %s 及其前导空白", (prefix) => {
    expect(claimCsvCell(`${prefix}1`)).toBe(`'${prefix}1`);
    expect(claimCsvCell(`  ${prefix}1`)).toBe(`'  ${prefix}1`);
    expect(claimCsvCell(` \t${prefix}1`)).toBe(`' \t${prefix}1`);
    expect(claimCsvCell(` \n${prefix}1`)).toBe(`"' \n${prefix}1"`);
    expect(claimCsvCell(`\uFEFF${prefix}1`)).toBe(`'\uFEFF${prefix}1`);
  });

  test("转义开头的制表符、换行符和回车符", () => {
    expect(claimCsvCell("\t债权人")).toBe("'\t债权人");
    expect(claimCsvCell("\n债权人")).toBe('"\'\n债权人"');
    expect(claimCsvCell("\r债权人")).toBe('"\'\r债权人"');
  });

  test("保留正常文本、数值与空单元格", () => {
    expect(claimCsvCell(" 债权人-甲")).toBe(" 债权人-甲");
    expect(claimCsvCell("00123")).toBe("00123");
    expect(claimCsvCell(123.5)).toBe("123.5");
    expect(claimCsvCell(-123.5)).toBe("-123.5");
    expect(claimCsvCell(0)).toBe("0");
    expect(claimCsvCell("")).toBe("");
    expect(claimCsvCell(null)).toBe("");
    expect(claimCsvCell(undefined)).toBe("");
  });

  test("公式前缀转义与 CSV 引号、逗号及换行转义同时生效", () => {
    expect(claimCsvCell('名称,"备注"\r\n补充')).toBe('"名称,""备注""\r\n补充"');
    expect(claimCsvCell('＝"备注",\r\n补充')).toBe('"\'＝""备注"",\r\n补充"');
  });
});
