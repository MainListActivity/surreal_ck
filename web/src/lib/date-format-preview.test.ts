import { describe, test, expect } from "bun:test";
import { DateTime } from "surrealdb";
import { calendarFormatPreviewRows, calendarFormatValuesKey, onlyCalendarFormatChanged } from "./date-format-preview";
import type { GridColumnDef } from "@surreal-ck/shared/dto";

describe("仅日期格式转换预览", () => {
  test("规范、空值、非零点纳秒精确计数，候选当地日期仅为参考", () => {
    const value = new DateTime("2026-12-24T16:00:00.000000001Z");
    const rows = [{ id: "r:1", due: new DateTime("2026-03-08T00:00:00Z") },
      { id: "r:2", due: value }, { id: "r:3" }];
    const preview = calendarFormatPreviewRows(rows, "due", "YYYY-MM-DD");
    expect(preview).toMatchObject({ total: 3, canonical: 1, review: 1, empty: 1 });
    expect(preview.rows[0]).toMatchObject({ display: "2026-03-08", review: false });
    expect(preview.rows[1]).toMatchObject({ original: value.toISOString(), display: value.toISOString(), review: true });
    const local = value.toDate();
    const candidate = [local.getFullYear(), String(local.getMonth()+1).padStart(2,"0"), String(local.getDate()).padStart(2,"0")].join("-");
    expect(preview.rows[1]?.candidate).toBe(candidate);
    expect(calendarFormatValuesKey(rows, "due")).not.toBe(calendarFormatValuesKey(rows.map((row) => row.id === "r:2"
      ? { ...row, due: new DateTime("2026-12-24T16:00:00.000000002Z") } : row), "due"));
  });
  test("仅改格式的确认不能夹带字段约束或名称", () => {
    const source: GridColumnDef = { key: "due", label: "日期", fieldType: "date", dateFormat: "YYYY-MM-DD HH:mm:ss" };
    expect(onlyCalendarFormatChanged(source, { ...source, dateFormat: "YYYY-MM-DD" })).toBe(true);
    expect(onlyCalendarFormatChanged(source, { ...source, dateFormat: "YYYY-MM-DD", label: "更名" })).toBe(false);
    expect(onlyCalendarFormatChanged(source, { ...source, dateFormat: "YYYY-MM-DD", required: true })).toBe(false);
  });
});
