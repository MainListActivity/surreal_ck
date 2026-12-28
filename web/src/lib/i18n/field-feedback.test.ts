import { expect, test } from "bun:test";
import type { GridColumnDef } from "@surreal-ck/shared/dto";
import { summarizeGridField, validateGridFieldValue } from "@surreal-ck/shared/field-schema";
import { fieldHints, fieldIssue } from "./field-feedback";
import { professionalEntryOptions } from "../professional-field-label";
import { editorZh } from "./editor.zh";
import { editorEn } from "./editor.en";
import { dashboardEn } from "./dashboard.en";
import { dashboardZh } from "./dashboard.zh";

test("表单与详情页的动态约束保留中文兼容性和英文数字边界", () => {
  const base = { key: "qa", label: "原名", required: true };
  const cols: GridColumnDef[] = [
    { ...base, fieldType: "text", constraints: { minLength: 1, maxLength: 5 } },
    { ...base, fieldType: "single_select", options: ["原文"] },
    { ...base, fieldType: "number", constraints: { min: 0, max: 10, step: 2 } },
    { ...base, fieldType: "date", constraints: { minDate: "2026-01-01T00:00:00Z" } },
    { ...base, fieldType: "checkbox" },
    { ...base, fieldType: "reference", referenceMultiple: true },
  ];
  for (const col of cols) {
    expect(fieldHints(col, editorZh)).toEqual(summarizeGridField(col));
    expect(fieldHints(col, editorEn).join(" ")).not.toMatch(/\p{Script=Han}/u);
    expect(fieldIssue(validateGridFieldValue(null, col)[0], editorEn)).toBe("Required");
  }
  expect(fieldHints(cols[1], editorEn)).toEqual(["Required", "1 option"]);
  expect(fieldHints(cols[2], editorEn)).toEqual(["Required", "Minimum: 0", "Maximum: 10", "Step: 2", "Integer"]);
  expect(fieldIssue(validateGridFieldValue(-1, cols[2])[0], editorEn)).toBe("Enter a value of at least 0.");
  expect(fieldIssue("原样 $&", editorEn)).toBe("原样 $&");
});

test("名册数量根据录入列表而不是兼容枚举，两种语言和普通表均准确", () => {
  const column: GridColumnDef = { key: "subject_type", label: "主体类型", required: true, fieldType: "single_select", options: ["enterprise", "person", "individual"] };
  const entry = professionalEntryOptions("creditor_roster", column.key, column.options);
  expect(fieldHints(column, editorZh, entry)).toEqual(["必填", "2 个选项"]);
  expect(fieldHints(column, editorEn, entry)).toEqual(["Required", "2 options"]);
  const ordinary = professionalEntryOptions("ent_fixture", column.key, column.options);
  expect(fieldHints(column, editorZh, ordinary)).toEqual(["必填", "3 个选项"]);
  expect(fieldHints(column, editorEn, ordinary)).toEqual(["Required", "3 options"]);
  expect(column.options).toEqual(["enterprise", "person", "individual"]);
});

test("图表预览行数按实际数量使用单复数", () => {
  expect([0, 1, 2].map(dashboardEn.previewRows)).toEqual(["0 rows", "1 row", "2 rows"]);
  expect(dashboardZh.previewRows(1)).toBe("1 行");
});
