import { describe, expect, test } from "bun:test";
import {
  EMPTY_FIELD_TEXT,
  formatAmountValue,
  formatFieldValue,
  isBlankFieldValue,
} from "./field-display";

describe("未填写与真实 0 的区分（JJI-024）", () => {
  test("null / undefined / 空串 / 空数组都是未填写", () => {
    expect(isBlankFieldValue(null)).toBe(true);
    expect(isBlankFieldValue(undefined)).toBe(true);
    expect(isBlankFieldValue("")).toBe(true);
    expect(isBlankFieldValue("   ")).toBe(true);
    expect(isBlankFieldValue([])).toBe(true);
  });

  test("真实 0 与 false 都是已填写", () => {
    expect(isBlankFieldValue(0)).toBe(false);
    expect(isBlankFieldValue("0")).toBe(false);
    expect(isBlankFieldValue(false)).toBe(false);
  });

  test("空数字字段在卡片上显示「—」而不是「¥ 0」", () => {
    expect(formatAmountValue(null)).toBe(EMPTY_FIELD_TEXT);
    expect(formatAmountValue(undefined)).toBe(EMPTY_FIELD_TEXT);
    expect(formatAmountValue("")).toBe(EMPTY_FIELD_TEXT);
    expect(formatAmountValue(null)).not.toContain("¥");
  });

  test("真实数值 0 仍然显示「¥ 0」", () => {
    expect(formatAmountValue(0)).toBe("¥ 0");
    expect(formatAmountValue("0")).toBe("¥ 0");
    expect(formatAmountValue(1234.5)).toBe("¥ 1234.5");
  });

  test("普通字段空值显示「—」，有值原样显示", () => {
    expect(formatFieldValue(null)).toBe("—");
    expect(formatFieldValue("华辰建设")).toBe("华辰建设");
    expect(formatFieldValue(0)).toBe("0");
    expect(formatFieldValue(["a", "b"])).toBe("a；b");
  });
});
