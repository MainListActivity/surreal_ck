import { expect, test } from "bun:test";
import { recoverFromStaleChunks, staleAssetUrls, type ChunkRecoveryEnv } from "./chunk-recovery";

const origin = "https://l.example";
function env(now: number, stored?: string) {
  const store = new Map<string, string>(stored ? [["ck.chunk-recovery-at", stored]] : []);
  const refetched: string[] = [];
  let reloads = 0;
  const value: ChunkRecoveryEnv = {
    origin,
    storage: { getItem: (key) => store.get(key) ?? null, setItem: (key, v) => { store.set(key, v); } },
    resources: () => [`${origin}/assets/chart-1.js`, `${origin}/assets/App-1.css`, "https://cdn.example/x.js", `${origin}/api/me`],
    refetch: async (url) => { refetched.push(url); },
    reload: () => { reloads++; },
    now: () => now,
  };
  return { value, refetched, reloads: () => reloads };
}

test("只挑本站 /assets/ 下的资源，含报错里的分包地址", () => {
  const urls = staleAssetUrls(origin, [`${origin}/assets/a.js?x=1`, "https://cdn.example/b.js"],
    new TypeError(`Failed to fetch dynamically imported module: ${origin}/assets/App-CS1.js`));
  expect(urls).toEqual([`${origin}/assets/a.js`, `${origin}/assets/App-CS1.js`]);
});

test("首次失败强制刷新缓存后重载，一分钟内再次失败改为提示", async () => {
  const first = env(1_000_000);
  expect(await recoverFromStaleChunks(new Error("x"), first.value)).toBe(true);
  expect(first.refetched).toEqual([`${origin}/assets/chart-1.js`, `${origin}/assets/App-1.css`]);
  expect(first.reloads()).toBe(1);

  const again = env(1_030_000, "1000000");
  expect(await recoverFromStaleChunks(new Error("x"), again.value)).toBe(false);
  expect(again.reloads()).toBe(0);

  const later = env(1_100_000, "1000000");
  expect(await recoverFromStaleChunks(new Error("x"), later.value)).toBe(true);
});

test("存在未保存内容或禁止自动重载时绝不触发自动刷新", async () => {
  const blocked = env(1_000_000);
  blocked.value.canAutoReload = () => false;
  expect(await recoverFromStaleChunks(new Error("chunk failed"), blocked.value)).toBe(false);
  expect(blocked.reloads()).toBe(0);
  expect(blocked.refetched).toEqual([]);
});
