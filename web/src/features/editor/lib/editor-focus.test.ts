import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { modalDialog } from "../../../lib/modal-dialog";
import { toolPanelFocus } from "./tool-panel-focus";

function fixture() {
  const win = new Window();
  const prior = { document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, { document: win.document, HTMLElement: win.HTMLElement });
  document.body.innerHTML = '<button data-editor-tool="sort">排序</button><div><button>字段</button><button>方向</button></div>';
  const [trigger, first, last] = document.querySelectorAll("button");
  const panel = document.querySelector("div")!;
  for (const el of [first, last]) Object.defineProperty(el, "offsetParent", { value: panel });
  const key = (name: string, shiftKey = false) => win.document.activeElement?.dispatchEvent(
    new win.KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }),
  );
  trigger.focus();
  return { trigger, first, last, panel, key, cleanup: () => Object.assign(globalThis, prior) };
}

test("排序面板打开可直接操作，内层展开时保留外层，退出返回触发按钮", async () => {
  const { trigger, first, panel, key, cleanup } = fixture();
  try {
    let closed = 0;
    trigger.onclick = () => { closed++; };
    const action = toolPanelFocus(panel, "sort");
    await Promise.resolve();
    expect(document.activeElement === first).toBe(true);
    first.setAttribute("aria-expanded", "true");
    key("Escape");
    expect(closed).toBe(0);
    first.setAttribute("aria-expanded", "false");
    key("Escape");
    expect(closed).toBe(1);
    expect(document.activeElement === trigger).toBe(true);
    action.destroy();
  } finally { cleanup(); }
});

test("编辑器弹窗接收初始焦点、正反向 Tab 循环、Escape 关闭归还焦点", async () => {
  const { trigger, first, last, panel, key, cleanup } = fixture();
  try {
    let closed = false;
    const action = modalDialog(panel, { onescape: () => { closed = true; } });
    await Promise.resolve();
    expect(document.activeElement === first).toBe(true);
    key("Tab", true);
    expect(document.activeElement === last).toBe(true);
    key("Tab");
    expect(document.activeElement === first).toBe(true);
    key("Escape");
    expect(closed).toBe(true);
    action.destroy();
    expect(document.activeElement === trigger).toBe(true);
  } finally { cleanup(); }
});
