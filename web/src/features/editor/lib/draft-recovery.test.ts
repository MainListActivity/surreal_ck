import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { configureSessionDrafts, loadDrafts } from "../../../lib/session-draft";
import { createGridDraftCapture, gridDraftConflict } from "./grid-session-draft";
import { formDraftFields } from "./form-draft-fields";

test("编辑开始以原行取值，忽略空的事件值和键入的首字符；只有库值变化才冲突", () => {
  const win = new Window();
  const previous = { window: globalThis.window, HTMLInputElement: globalThis.HTMLInputElement };
  Object.assign(globalThis, { window: win, HTMLInputElement: win.HTMLInputElement });
  try {
    configureSessionDrafts("qa", "ws");
    for (const [value, val, expected] of [["原文", "", "原文"], [null, "新", ""], [0, undefined, "0"], [false, "", "false"]] as const) {
      const grid = win.document.createElement("div");
      const input = win.document.createElement("input");
      grid.append(input);
      const stop = createGridDraftCapture(grid as unknown as HTMLElement, {
        sheetId: () => "sheet", pagePath: () => "/",
        cellAt: () => ({ rowId: "row", value }),
      });
      grid.dispatchEvent(new win.CustomEvent("beforeeditstart", { detail: { rowIndex: 0, prop: "name", val } }));
      input.value = "草稿";
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
      expect(loadDrafts("grid-cell")[0]?.value).toMatchObject({ originalText: expected, text: "草稿" });
      expect(gridDraftConflict(expected, value)).toBeNull();
      expect(gridDraftConflict(expected, "别人修改")).toBe("别人修改");
      input.value = expected;
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
      expect(loadDrafts("grid-cell")).toHaveLength(0);
      stop();
    }
    expect(gridDraftConflict("非空", null)).toBe("");
    expect(gridDraftConflict(undefined, null)).toBe("");
  } finally {
    Object.assign(globalThis, previous);
  }
});

test("表单无必填和已加入字段时仍显示草稿，回填加入可用字段，已删除字段保留预览", () => {
  const values = { name: "草稿", count: 0, gone: "可复制", empty: "", none: null, list: [] };
  const available = [{ key: "name" }, { key: "count" }];
  expect(formDraftFields(values, [])).toEqual({ keys: ["name", "count", "gone"], add: [] });
  expect(formDraftFields(values, available).add).toEqual(["name", "count"]);
  expect(formDraftFields(values, [{ key: "count" }]).add).toEqual(["count"]);
  expect(formDraftFields({}, available).keys).toEqual([]);
});
