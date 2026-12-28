import { coerceGridFieldValue, validateGridFieldValue, buildGridFieldDraft, commitGridFieldDraft } from "./field-schema";
import { DateTime } from "surrealdb";
import { describe, expect, test } from "bun:test";
import type { GridColumnDef } from "./dto/editor";
import { buildSurrealFieldSchema } from "./field-schema";

const columns: GridColumnDef[] = [
  { key: "a", label: "数量", fieldType: "number" },
  { key: "b", label: "金额", fieldType: "decimal" },
];
const formulaColumn = (formula: string): GridColumnDef => ({
  key: "total", label: "合计", fieldType: "formula", formula,
});

describe("公式字段的 DDL 白名单", () => {
  test.each([
    "a; REMOVE TABLE x",
    "a -- x",
    "a--1",
    "fn::x()",
    "$auth",
    "<-edge",
    "a->edge",
    "a`b",
    "a⟨b⟩",
    "`a`",
    "⟨a⟩",
    "'a'",
  ])("拒绝公式 %s 并给出中文说明", (formula) => {
    const source = { key: formula, label: "非法标识", fieldType: "number" };
    expect(() => buildSurrealFieldSchema(formulaColumn(formula), [...columns, source]))
      .toThrow("公式只支持数字、字段标识、括号和 + - * /");
  });

  test("限制输入长度及括号嵌套深度", () => {
    expect(() => buildSurrealFieldSchema(formulaColumn("1+".repeat(128) + "1"), columns))
      .toThrow("公式不能超过 256 个字符");
    expect(() => buildSurrealFieldSchema(formulaColumn("(".repeat(17) + "a" + ")".repeat(17)), columns))
      .toThrow("公式嵌套不能超过 16 层");
  });

  test("由 AST 重建带引用转义和运算优先级的 SurrealQL 表达式", () => {
    const schema = buildSurrealFieldSchema(formulaColumn("=a + 002.50 * (b - .5)"), columns);
    expect(schema.definition).toContain("((<float>$this.`a`) + (2.5f * ((<float>$this.`b`) - 0.5f)))");
    expect(schema.definition).not.toContain("002.50");
  });
});

describe("新字段日期格式默认值", () => {
  test("普通新建日期默认日历日，旧缺省日期保留原日期时间格式", () => {
    const draft = buildGridFieldDraft({ key: "day", label: "日期", fieldType: "text" });
    expect(commitGridFieldDraft({ ...draft, fieldType: "date" }).dateFormat).toBe("YYYY-MM-DD");
    const existing = buildGridFieldDraft({ key: "old", label: "旧日期", fieldType: "date" });
    expect(commitGridFieldDraft(existing).dateFormat).toBe("YYYY-MM-DD HH:mm:ss");
    const explicitTime = commitGridFieldDraft({ ...draft, fieldType: "date", dateFormat: "YYYY-MM-DD HH:mm" });
    expect(explicitTime.dateFormat).toBe("YYYY-MM-DD HH:mm");
  });
});

test("新纯日期字符串不写入非零点，而历史 DateTime 原值及真时刻列保留", () => {
  const column: GridColumnDef = { key: "date", label: "日期", fieldType: "date", dateFormat: "YYYY-MM-DD" };
  const old = new DateTime("2026-12-25T00:00:00.000000001Z");
  expect(coerceGridFieldValue(old, column)).toBe(old);
  expect(validateGridFieldValue(old, column)).toEqual([]);
  const invalid = coerceGridFieldValue("2026-12-25T14:30:00Z", column);
  expect(validateGridFieldValue(invalid, column)).toHaveLength(1);
  const pure = coerceGridFieldValue("2026-12-25", column);
  expect((pure as Date).toISOString()).toBe("2026-12-25T00:00:00.000Z");
  expect(validateGridFieldValue(pure, column)).toEqual([]);
  const time = coerceGridFieldValue("2026-12-25T14:30:00Z", { ...column, dateFormat: "YYYY-MM-DD HH:mm:ss" });
  expect((time as Date).toISOString()).toBe("2026-12-25T14:30:00.000Z");
});
