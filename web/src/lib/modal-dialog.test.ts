import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { wrapFocusIndex } from "./modal-dialog";

test("Tab 焦点在弹窗内首尾循环", () => {
  expect(wrapFocusIndex(2, 3, false)).toBe(0);
  expect(wrapFocusIndex(0, 3, true)).toBe(2);
  expect(wrapFocusIndex(1, 3, false)).toBe(2);
  expect(wrapFocusIndex(-1, 3, false)).toBe(0);
  expect(wrapFocusIndex(-1, 3, true)).toBe(2);
  expect(wrapFocusIndex(0, 0, false)).toBe(-1);
});

test("手写债权弹窗都挂上 Esc 关闭与焦点约束", () => {
  for (const name of ["ClaimsImportDialog", "ClaimsInterestDialog", "ClaimsReconcileDialog", "ClaimsTokenDialog"]) {
    const source = readFileSync(new URL(`../components/${name}.svelte`, import.meta.url), "utf8");
    expect(source).toContain('import { modalDialog } from "../lib/modal-dialog";');
    expect(source).toMatch(/role="dialog"[\s\S]{0,200}use:modalDialog=\{\{ onescape: \(\) => !busy && onclose\?\.\(\) \}\}/u);
  }
});
