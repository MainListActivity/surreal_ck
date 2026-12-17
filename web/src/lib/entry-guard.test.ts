import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { recoverFromStaleChunks } from "./chunk-recovery";

const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const code = html.match(/<script>([\s\S]*?)<\/script>/u)?.[1] ?? "";
const origin = "https://app.example";
const entry = origin + "/assets/main-hash.js";
const key = "ck.chunk-recovery-at";

function boot(store = new Map<string, string>(), now = 1_000_000, stall = false, pathname = "/") {
  const listeners = new Map<string, (event: object) => void>();
  const timers = new Map<number, () => void>();
  const dataset: { boot?: string } = {};
  const requests: [string, string][] = [];
  let reloads = 0;
  let release = () => {};
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const storage = {
    getItem: (name: string) => store.get(name) ?? null,
    setItem: (name: string, value: string) => { store.set(name, value); },
  };
  runInNewContext(code, {
    URL, sessionStorage: storage, Date: { now: () => now },
    document: { documentElement: { dataset }, getElementById: () => null },
    location: { origin, pathname, reload: () => { reloads++; } },
    performance: { getEntriesByType: () => [{ name: entry }, { name: origin + "/api/me" }] },
    addEventListener: (name: string, fn: (event: object) => void) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
    setTimeout: (fn: () => void, ms: number) => { timers.set(ms, fn); return ms; },
    clearTimeout: (ms: number) => timers.delete(ms),
    fetch: (url: string, options: RequestInit) => {
      requests.push([url, String(options.cache)]);
      return stall ? pending : Promise.resolve();
    },
  });
  return {
    dataset, storage, store, requests, release, reloads: () => reloads,
    tick: (ms: number) => timers.get(ms)?.(),
    mount: () => listeners.get("ck:mounted")?.({}),
    fail: (url = entry, tagName = "SCRIPT") => listeners.get("error")?.({
      target: tagName === "LINK" ? { tagName, href: url } : { tagName, src: url },
    }),
    chunk: () => listeners.get("ck:chunk-failed")?.({ preventDefault() {}, detail: entry }),
  };
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test("入口 404 与连接中断均触发 script error，多个错误合并为一次刷新", async () => {
  const a = boot();
  a.fail();
  a.fail();
  a.chunk();
  await flush();
  expect(a.requests).toEqual([[entry, "reload"]]);
  expect(a.reloads()).toBe(1);
  expect(a.store.get(key)).toBe("1000000");
  const b = boot(a.store, 1_059_999);
  b.fail();
  expect(b.dataset.boot).toBe("failed");
  expect(b.requests).toHaveLength(0);
  expect(html.replace(/<\/?span[^>]*>/gu, "")).toContain("重新加载 / Reload");
  const c = boot(a.store, 1_060_000);
  c.fail();
  await flush();
  expect(c.reloads()).toBe(1);
});

test("只恢复同源脚本与预加载分包，和动态分包共用冷却期", async () => {
  const a = boot();
  a.fail("https://other.example/assets/a.js");
  a.fail(origin + "/api/me");
  a.fail(entry, "IMG");
  expect(a.requests).toHaveLength(0);
  const chunk = origin + "/assets/helper.js";
  a.fail(chunk, "LINK");
  await flush();
  expect(a.requests).toEqual([[entry, "reload"], [chunk, "reload"]]);
  expect(await recoverFromStaleChunks("x", {
    origin, storage: a.storage, now: () => 1_020_000, resources: () => [],
    reload: () => { throw Error("重复刷新"); }, refetch: async () => {},
  })).toBe(false);
});

test("窄屏申报与名册链接立即提示加载，挂载后即撤下，不改变普通页面超时策略", () => {
  expect(boot().dataset.boot).toBeUndefined();
  for (const path of ["/claims/fixture/placeholder", "/meeting/roster"]) {
    const page = boot(undefined, 1_000_000, false, path);
    expect(page.dataset.boot).toBe("loading");
    page.tick(6_000);
    expect(page.dataset.boot).toBe("slow");
    page.mount();
    expect(page.dataset.boot).toBeUndefined();
    expect(page.requests).toHaveLength(0);
  }
});

test("慢网提示不触发重载，挂载后撤销计时器和监听", async () => {
  const a = boot();
  a.tick(6000);
  expect(a.dataset.boot).toBe("slow");
  a.mount();
  a.tick(600000);
  a.fail();
  a.chunk();
  await flush();
  expect(a.dataset.boot).toBeUndefined();
  expect(a.requests).toHaveLength(0);
  expect(a.reloads()).toBe(0);
});

test("未挂载超时可恢复，刷新请求卡住或晚到也只重载一次", async () => {
  const a = boot(undefined, 1_000_000, true);
  a.tick(600000);
  expect(a.dataset.boot).toBe("retry");
  a.tick(8000);
  a.release();
  await flush();
  expect(a.reloads()).toBe(1);
  const b = boot(a.store, 1_001_000);
  b.tick(600000);
  expect(b.dataset.boot).toBe("failed");
});

test("刷新途中应用挂载成功，取消待执行的刷新", async () => {
  const a = boot(undefined, 1_000_000, true);
  a.fail();
  a.mount();
  a.release();
  a.tick(8000);
  await flush();
  expect(a.reloads()).toBe(0);
});
