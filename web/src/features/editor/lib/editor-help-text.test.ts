import { describe, expect, test } from "bun:test";
import {
  EXPORT_FORMAT_TEXT,
  FIELD_TYPE_FORMULA_NOTE,
  FORMULA_SUPPORT_TEXT,
  IMPORT_FORMAT_TEXT,
} from "./editor-help-text";

describe("公式与导出格式边界文案（JJI-019 / JJI-020）", () => {
  test("公式提示提供可运行示例及字段引用方法", () => {
    expect(FORMULA_SUPPORT_TEXT).toContain("字段标识");
    expect(FIELD_TYPE_FORMULA_NOTE).toContain("=1+2");
    expect(FIELD_TYPE_FORMULA_NOTE).toContain("在每行自动计算");
    expect(FIELD_TYPE_FORMULA_NOTE).toContain("只读");
  });

  test("导出格式写明只有 CSV，没有 XLSX 导出", () => {
    expect(EXPORT_FORMAT_TEXT).toContain("仅支持 CSV");
    expect(EXPORT_FORMAT_TEXT).toContain("暂不提供 XLSX 导出");
  });

  test("导入格式写明支持 CSV 与 Excel，并与导出区分", () => {
    expect(IMPORT_FORMAT_TEXT).toContain("CSV");
    expect(IMPORT_FORMAT_TEXT).toContain(".xlsx");
    expect(IMPORT_FORMAT_TEXT).toContain("导出只有 CSV");
  });
});
