import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { handleOverlayClick, wrapFocusIndex } from "./modal-dialog";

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
    if (name !== "ClaimsReconcileDialog") {
      expect(source).toContain('class="overlay" role="presentation" onclick={(event) => handleOverlayClick(event, busy, onclose)}');
    }
    expect(source).toMatch(/role="dialog"[\s\S]{0,200}use:modalDialog=\{\{ onescape: \(\) => !busy && onclose\?\.\(\) \}\}/u);
  }
});

test("遮罩仅在空闲时关闭，面板内点击不会传给外层", () => {
  const overlay = new EventTarget();
  const panel = new EventTarget();
  let closes = 0;
  let stopped = 0;
  const close = () => { closes++; };
  const event = { target: overlay, currentTarget: overlay, stopPropagation: () => { stopped++; } };
  handleOverlayClick(event, true, close);
  handleOverlayClick({ ...event, target: panel }, false, close);
  handleOverlayClick({ ...event, target: panel }, true, close);
  expect(closes).toBe(0);
  expect(stopped).toBe(2);
  handleOverlayClick(event, false, close);
  expect(closes).toBe(1);
  expect(stopped).toBe(2);
});
