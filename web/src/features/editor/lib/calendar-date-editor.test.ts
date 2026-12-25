import { describe, expect, test } from "bun:test";
import { DateTime } from "surrealdb";
import { CalendarDateEditor } from "./calendar-date-editor";

describe("日历日网格编辑", () => {
  test("仅初始化日历日文本，不自动归零已有时刻；再次编辑正常提交日期字符串", () => {
    const original = new DateTime("2026-12-25T12:34:56Z");
    const editor = new CalendarDateEditor({} as never, () => {});
    editor.editCell = { prop: "due", val: original, model: { due: original } } as never;
    let props: Record<string, unknown> = {};
    editor.render(((_tag: string, attributes: Record<string, unknown>) => {
      props = attributes;
      return undefined;
    }) as never, {});
    expect(props.value).toBe(original.toISOString());
    const input = { value: original.toISOString(), blur() {} };
    (props.ref as (element: unknown) => void)(input);
    expect(editor.getValue()).toBe(original);
    input.value = "2026-12-26";
    expect(editor.getValue()).toBe("2026-12-26");
  });

  test("直接键入首字符时保留用户输入而非重新填充旧值", () => {
    const original = new DateTime("2026-12-25T00:00:00Z");
    const editor = new CalendarDateEditor({} as never, () => {});
    editor.editCell = { prop: "due", val: "2", model: { due: original } } as never;
    let props: Record<string, unknown> = {};
    editor.render(((_tag: string, attributes: Record<string, unknown>) => {
      props = attributes;
      return undefined;
    }) as never, {});
    expect(props.value).toBe("2");
  });
});
