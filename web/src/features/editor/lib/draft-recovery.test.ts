import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { configureSessionDrafts, loadDrafts } from "../../../lib/session-draft";
import { createGridDraftCapture, gridDraftConflict } from "./grid-session-draft";
import { formDraftFields } from "./form-draft-fields";
import { pastedText } from "../paste-add-rows-plugin";

test("部分写入失败：保留粘贴输入和空格，换行、引号和制表符按 TSV 引用", () => {
  const input = [[" a ", 0, false, null], ["x\ty", "z\nw", 'r"q']];
  const preserved = pastedText(input);
  input[0]![0] = "被 LIVE 更新";
  expect(preserved).toBe(' a \t0\tfalse\t\n"x\ty"\t"z\nw"\t"r""q"');
});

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
      const { stop } = createGridDraftCapture(grid as unknown as HTMLElement, {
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

test("草稿捕获在活动编辑开始和结束时通知调用方钉住/释放单元格", () => {
  const win = new Window();
  const previous = { window: globalThis.window };
  Object.assign(globalThis, { window: win });
  try {
    configureSessionDrafts("qa", "ws");
    const grid = win.document.createElement("div");
    const seen: unknown[] = [];
    const { stop } = createGridDraftCapture(grid as unknown as HTMLElement, {
      sheetId: () => "sheet",
      pagePath: () => "/",
      cellAt: () => ({ rowId: "row", value: "编辑开始值" }),
      onActiveChange: (edit) => seen.push(edit),
    });
    grid.dispatchEvent(new win.CustomEvent("beforeeditstart", { detail: { rowIndex: 0, prop: "name" } }));
    expect(seen).toEqual([{ rowId: "row", columnKey: "name", originalValue: "编辑开始值" }]);
    grid.dispatchEvent(new win.Event("afteredit"));
    expect(seen).toEqual([{ rowId: "row", columnKey: "name", originalValue: "编辑开始值" }, null]);
    stop();
  } finally {
    Object.assign(globalThis, previous);
  }
});

test("活动编辑期间保持 source 引用不变的组件契约存在", async () => {
  const source = await Bun.file(`${import.meta.dir}/../views/GridView.svelte`).text();
  expect(source).toContain("if (activeGridEdit && frozenGridSourceWhileEdit) return frozenGridSourceWhileEdit;");
  expect(source).toContain("frozenGridSourceWhileEdit = gridSource;");
});

test("表单无必填和已加入字段时仍显示草稿，回填加入可用字段，已删除字段保留预览", () => {
  const values = { name: "草稿", count: 0, gone: "可复制", empty: "", none: null, list: [] };
  const available = [{ key: "name" }, { key: "count" }];
  expect(formDraftFields(values, [])).toEqual({ keys: ["name", "count", "gone"], add: [] });
  expect(formDraftFields(values, available).add).toEqual(["name", "count"]);
  expect(formDraftFields(values, [{ key: "count" }]).add).toEqual(["count"]);
  expect(formDraftFields({}, available).keys).toEqual([]);
});

test("程序回填无 beforeeditstart：切视图保留最新值，Escape 或收到保存回执后仅清本格", async () => {
  const win = new Window();
  const previous = { window: globalThis.window, HTMLInputElement: globalThis.HTMLInputElement, Event: globalThis.Event };
  Object.assign(globalThis, { window: win, HTMLInputElement: win.HTMLInputElement, Event: win.Event });
  try {
    configureSessionDrafts("qa", "ws");
    const grid = win.document.createElement("div");
    grid.innerHTML = "<revogr-edit><input></revogr-edit>";
    const input = grid.querySelector("input")!;
    const element = Object.assign(grid as unknown as HTMLElement, { setCellEdit: async () => {} });
    const mount = () => createGridDraftCapture(element, {
      sheetId: () => "sheet", pagePath: () => "/", cellAt: () => ({ rowId: "row", value: null }),
    });
    const payload = { sheetId: "sheet", rowId: "row", columnKey: "name", originalText: "", text: "回填" };
    const first = mount();
    expect(await first.refill(0, payload)).toBe(true);
    input.value = "最新输入";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    first.stop();
    expect(loadDrafts()[0].value).toMatchObject({ text: "最新输入", originalText: "" });
    const next = mount();
    expect(await next.refill(0, { ...payload, rowId: "missing" })).toBe(false);
    expect(loadDrafts()).toHaveLength(1);
    await next.refill(0, { ...payload, columnKey: "other" });
    await next.refill(0, payload);
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(loadDrafts().map(e => e.key)).toEqual(["sheet/row/other"]);
    await next.refill(0, { ...payload, columnKey: "other" });
    grid.dispatchEvent(new win.Event("afteredit"));
    const pending = next.pendingDraft();
    expect(loadDrafts()).toHaveLength(1);
    expect(pending).toBeDefined();
    await next.refill(0, { ...payload, columnKey: "other", text: "第二次输入" });
    pending?.confirm();
    expect(loadDrafts()[0]?.value).toMatchObject({ text: "第二次输入" });
    grid.dispatchEvent(new win.Event("afteredit"));
    next.pendingDraft()?.confirm();
    expect(loadDrafts()).toHaveLength(0);
    next.stop();
  } finally {
    Object.assign(globalThis, previous);
  }
});
