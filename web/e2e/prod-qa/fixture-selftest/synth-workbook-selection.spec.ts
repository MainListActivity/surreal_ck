import { expect, test } from "@playwright/test";
import {
  DEFAULT_SYNTH_WORKBOOK_NAME,
  matchExactWorkbookIndex,
  resolveSynthWorkbookName,
} from "../helpers/synth-workbook";

test("qa-claims-fixture 排在首位时仍精确选中巡检自有工作簿", () => {
  expect(
    matchExactWorkbookIndex(
      ["qa-claims-fixture", "Untitled workbook", "Other workbook"],
      DEFAULT_SYNTH_WORKBOOK_NAME,
    ),
  ).toBe(1);
});

test("固定工作簿缺失时明确报错并列出可见清单", () => {
  expect(() =>
    matchExactWorkbookIndex(
      ["qa-claims-fixture", "Other workbook"],
      DEFAULT_SYNTH_WORKBOOK_NAME,
    ),
  ).toThrow(/SYNTH_WORKBOOK_NOT_FOUND.*Untitled workbook.*qa-claims-fixture/u);
});

test("存在同名工作簿时明确报错拒绝盲选", () => {
  expect(() =>
    matchExactWorkbookIndex(
      ["Untitled workbook", "Untitled workbook"],
      DEFAULT_SYNTH_WORKBOOK_NAME,
    ),
  ).toThrow(/SYNTH_WORKBOOK_AMBIGUOUS.*2 个同名/u);
});

test("QA_SYNTH_WORKBOOK_NAME 可覆盖默认名称", () => {
  expect(resolveSynthWorkbookName(undefined)).toBe("Untitled workbook");
  expect(resolveSynthWorkbookName("  ")).toBe("Untitled workbook");
  expect(resolveSynthWorkbookName("  Synth Dedicated  ")).toBe("Synth Dedicated");
});
