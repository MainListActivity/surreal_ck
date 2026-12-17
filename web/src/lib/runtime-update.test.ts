import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { installUpdateNotice, watchRelease } from "./runtime-update";

const sha = "a".repeat(40);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

for (const [name, remote, count] of [
  ["相同", sha, 0], ["不同", "b".repeat(40), 1], ["无效", null, 0],
] as const) {
  test(`构建标识${name}时提示 ${count} 次`, async () => {
    const win = new Window();
    let prompts = 0;
    const stop = watchRelease(sha, win.document as unknown as Document, async () => ({ sha: remote }), () => prompts++);
    await flush();
    stop?.();
    expect(prompts).toBe(count);
  });
}

test("隐藏不轮询，恢复可见检查，快速切换不重复", async () => {
  const win = new Window();
  let hidden = true;
  Object.defineProperty(win.document, "hidden", { get: () => hidden });
  let requests = 0;
  const stop = watchRelease(sha, win.document as unknown as Document, async () => ++requests, () => {});
  const change = () => win.document.dispatchEvent(new win.Event("visibilitychange"));
  change();
  expect(requests).toBe(0);
  hidden = false;
  change();
  await flush();
  change();
  stop?.();
  expect(requests).toBe(1);
});

test("分包失败时编辑仍保留，取消刷新或导入中不能重载", () => {
  const win = new Window();
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: win, document: win.document });
  try {
    let confirms = 0, alerts = 0, reloads = 0;
    win.confirm = () => { confirms++; return false; };
    win.alert = () => { alerts++; };
    win.location.reload = () => { reloads++; };
    const input = win.document.createElement("input");
    input.value = "未提交";
    win.document.body.append(input);
    input.focus();
    installUpdateNotice(undefined);
    win.dispatchEvent(new win.Event("vite:preloadError"));
    expect(win.document.activeElement).toBe(input);
    expect(win.document.body.textContent).toContain("页面资源加载失败");
    const button = win.document.querySelector("button")!;
    button.click();
    input.dataset.refreshBusy = "true";
    button.click();
    expect([confirms, alerts, reloads]).toEqual([1, 1, 0]);
    expect(input.value).toBe("未提交");
  } finally { Object.assign(globalThis, previous); }
});
