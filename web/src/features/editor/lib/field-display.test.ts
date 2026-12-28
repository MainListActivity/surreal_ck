import { describe, expect, mock, test } from "bun:test";
import type { GridColumnDef, RecordIdString } from "@surreal-ck/shared/dto";
import {
  EMPTY_FIELD_TEXT,
  formatAmountValue,
  formatColumnValue,
  formatFieldValue,
  isBlankFieldValue,
  preloadReferenceFields,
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

describe("引用列标题和副标题（JJI-025）", () => {
  const creditorColumn: GridColumnDef = {
    key: "creditor",
    label: "债权人",
    fieldType: "reference",
    referenceDisplayKey: "creditor_name",
  };
  const noteColumn: GridColumnDef = { key: "note", label: "备注", fieldType: "text" };
  const huachen = "ent_claims_creditors:huachen";
  const tax = "ent_claims_creditors:tax";

  test("按 creditor_name 批量去重预加载，单选和多选按原顺序显示债权人名称", () => {
    const labels = new Map([
      [huachen, "华辰建设有限公司"],
      [tax, "江州市税务局"],
    ]);
    const previews = new Map<RecordIdString, { primaryLabel: string }>();
    const cache = {
      ensure: mock((ids: Iterable<RecordIdString>, displayKey?: string) => {
        if (displayKey !== "creditor_name") return;
        for (const id of ids) {
          const primaryLabel = labels.get(id);
          if (primaryLabel) previews.set(id, { primaryLabel });
        }
      }),
      get: (id: RecordIdString) => previews.get(id),
    };
    const single = { values: { creditor: huachen, note: "ent_claims_creditors:note" } };
    const multiple = { values: { creditor: [tax, huachen] } };

    expect(formatColumnValue(single.values.creditor, creditorColumn, cache)).toBe(huachen);
    preloadReferenceFields([single, multiple], [creditorColumn, noteColumn, null], cache);

    expect(cache.ensure).toHaveBeenCalledTimes(1);
    expect(cache.ensure).toHaveBeenCalledWith(new Set([huachen, tax]), "creditor_name");
    expect(formatColumnValue(single.values.creditor, creditorColumn, cache)).toBe("华辰建设有限公司");
    expect(formatColumnValue(multiple.values.creditor, creditorColumn, cache)).toBe("江州市税务局；华辰建设有限公司");
  });

  test("空引用统一显示「—」且无需查询缓存", () => {
    const cache = { ensure: mock(() => {}), get: mock(() => undefined) };
    const emptyValues = [null, undefined, "", "   ", []];

    preloadReferenceFields(emptyValues.map((creditor) => ({ values: { creditor } })), [creditorColumn], cache);
    for (const value of emptyValues) {
      expect(formatColumnValue(value, creditorColumn, cache)).toBe(EMPTY_FIELD_TEXT);
    }

    expect(cache.ensure).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
  });

  test("数字 0、日期和文本沿用通用格式，记录 ID 形状的文本原样显示", () => {
    const cache = { get: mock(() => ({ primaryLabel: "华辰建设有限公司" })) };

    expect(formatColumnValue(0, { fieldType: "number" }, cache)).toBe("0");
    expect(formatColumnValue("2026-06-02T00:00:00Z", { fieldType: "date", dateFormat: "YYYY-MM-DD" }, cache)).toBe("2026-06-02");
    expect(formatColumnValue("已申报", noteColumn, cache)).toBe("已申报");
    expect(formatColumnValue(huachen, noteColumn, cache)).toBe(huachen);
    expect(cache.get).not.toHaveBeenCalled();
  });
});
