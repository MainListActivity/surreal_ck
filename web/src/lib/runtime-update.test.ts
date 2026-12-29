import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { installUpdateNotice, requestRefresh, watchRelease } from "./runtime-update";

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

for (const chunkFirst of [true, false]) {
  test(`旧页两种通知竞态都保留分包失败原因和未提交草稿：${chunkFirst ? "分包先失败" : "版本先变化"}`, async () => {
    const win = new Window();
    const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
    let release!: (value: Response) => void;
    let reloads = 0;
    const probe = new Promise<Response>(resolve => { release = resolve; });
    Object.assign(globalThis, { window: win, document: win.document, fetch: () => probe });
    try {
      const input = win.document.createElement("input");
      input.value = "未提交的合成值";
      win.document.body.append(input);
      input.focus();
      win.confirm = () => false;
      win.location.reload = () => { reloads++; };
      installUpdateNotice(sha);
      const failure = () => win.dispatchEvent(new win.Event("vite:preloadError"));
      if (chunkFirst) failure();
      release(Response.json({ sha: "b".repeat(40) }));
      await flush();
      if (!chunkFirst) {
        // The notice JS is requested only for a newer version. The failure path below remains synchronous.
        for (let i = 0; i < 20 && !win.document.querySelector(".runtime-update"); i++) await flush();
        expect(win.document.querySelector(".runtime-update")?.textContent).toContain("有新版本");
        failure();
      }
      expect(win.document.querySelectorAll(".runtime-update")).toHaveLength(1);
      expect(win.document.querySelector(".runtime-update")?.textContent).toContain("页面资源加载失败");
      expect(win.document.activeElement).toBe(input);
      win.document.querySelector("button")!.click();
      expect(reloads).toBe(0);
      expect(input.value).toBe("未提交的合成值");
    } finally { Object.assign(globalThis, previous); }
  });
}

test("回调分包的失败提示立即可用，版本请求只在挂载后启动一次", async () => {
  const win = new Window({ url: "https://app.invalid/auth/callback" });
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
  let requests = 0;
  Object.assign(globalThis, {
    window: win, document: win.document,
    fetch: async () => { requests++; return Response.json({ sha: "b".repeat(40) }); },
  });
  try {
    installUpdateNotice(sha);
    win.dispatchEvent(new win.Event("vite:preloadError"));
    expect(win.document.querySelector(".runtime-update")?.textContent).toContain("页面资源加载失败");
    await flush();
    expect(requests).toBe(0);
    win.dispatchEvent(new win.Event("ck:mounted"));
    win.dispatchEvent(new win.Event("ck:mounted"));
    await flush();
    expect(requests).toBe(1);
    expect(win.document.querySelector(".runtime-update")?.textContent).toContain("页面资源加载失败");
  } finally { Object.assign(globalThis, previous); }
});

test("有 data-unsaved=true 时刷新按钮先请用户确认，取消不刷新，确认后才刷新", () => {
  const win = new Window();
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: win, document: win.document });
  try {
    const messages: string[] = [];
    let allow = false;
    let reloads = 0;
    win.confirm = (msg) => { messages.push(String(msg)); return allow; };
    win.location.reload = () => { reloads++; };
    const editor = win.document.createElement("header");
    editor.dataset.unsaved = "true";
    win.document.body.append(editor);

    installUpdateNotice(undefined);
    win.dispatchEvent(new win.Event("vite:preloadError"));
    expect(win.document.querySelector(".runtime-update")?.textContent).toContain("页面资源加载失败，请刷新重试");

    const button = win.document.querySelector("button")!;
    button.click();
    expect(reloads).toBe(0);
    // 刷新前必须先弹出确认；通用确认文案已提醒刷新会丢失未保存的内容。
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("刷新会丢失未保存的内容");

    allow = true;
    button.click();
    expect(reloads).toBe(1);
  } finally { Object.assign(globalThis, previous); }
});

for (const [locale, warning, busyWarning] of [
  ["zh-CN", "无法确认当前草稿已保留。请先完成或复制内容后再刷新。", "正在导入或保存，请完成后再刷新。"],
  ["en", "Draft preservation could not be confirmed. Finish or copy your changes before refreshing.", "Wait for the import or save to finish."],
] as const) {
  test(`unconfirmed draft preservation cannot reload (${locale})`, () => {
    const win = new Window();
    const previous = { window: globalThis.window, document: globalThis.document };
    Object.assign(globalThis, { window: win, document: win.document });
    try {
      win.document.documentElement.lang = locale;
      const editor = win.document.createElement("header");
      editor.dataset.refreshUnsafe = "true";
      win.document.body.append(editor);
      const alerts: string[] = [];
      let confirmed = 0;
      let reloads = 0;
      win.alert = message => { alerts.push(String(message)); };
      win.confirm = () => { confirmed++; return true; };
      win.location.reload = () => { reloads++; };

      // Preserve the pre-existing busy precedence and prevent the new
      // unsafe draft state from reaching ordinary confirmation at all.
      editor.dataset.refreshBusy = "true";
      requestRefresh();
      expect(alerts).toEqual([busyWarning]);
      expect(confirmed).toBe(0);
      expect(reloads).toBe(0);
      delete editor.dataset.refreshBusy;
      requestRefresh();
      expect(alerts).toEqual([busyWarning, warning]);
      expect(confirmed).toBe(0);
      expect(reloads).toBe(0);

      delete editor.dataset.refreshUnsafe;
      requestRefresh();
      expect(confirmed).toBe(1);
      expect(reloads).toBe(1);
    } finally { Object.assign(globalThis, previous); }
  });
}
