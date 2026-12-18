import { afterEach, beforeEach, expect, test } from "bun:test";
import { reopen, saveBooks } from "./reopen";
import { snapshotKey } from "./auth";

const target = { slug: "alpha", name: "A", dbName: "ws_alpha", role: "admin", lastSelectedAt: null };
const token = (changes = {}) => "x." + btoa(JSON.stringify({
  sub: "a", iss: "lab", ns: "main", db: "ws_alpha", ac: "admin", RL: ["Owner"], ...changes,
})) + ".x";
const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
const fetcher = globalThis.fetch;
let result: unknown[];
let calls: string[];
beforeEach(() => {
  calls = [];
  result = [target];
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, value: string) => values.set(k, value),
    removeItem: (k: string) => values.delete(k),
  } });
  globalThis.fetch = Object.assign(async (_: unknown, options?: RequestInit) => {
    calls.push(String(options?.body));
    return Response.json({ kind: "choices", workspaces: result });
  }, fetcher);
  saveBooks(token(), "alpha", [{ name: "title", id: "workbook:b", secret: "hidden" }]);
});
afterEach(() => {
  globalThis.fetch = fetcher;
  if (original) Object.defineProperty(globalThis, "sessionStorage", original);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
});

test("首页仅核验目标，不切库，不保存业务字段和票据", async () => {
  const raw = sessionStorage.getItem(snapshotKey)!;
  expect(raw).not.toContain("hidden");
  expect(raw).not.toContain(token());
  expect((await reopen(undefined, token))?.links).toEqual([{ name: "title", id: "workbook:b" }]);
  expect(calls).toEqual(['{"recheckSlug":"alpha"}']);
});

test("不同身份、角色、工作区和失效缓存不能命中", async () => {
  for (const change of [{ sub: "b" }, { iss: "other" }, { db: "ws_beta" }, { ac: "participant", RL: [] }]) {
    expect(await reopen("alpha", () => token(change))).toBeUndefined();
  }
  expect(await reopen("beta", token)).toBeUndefined();
  const data = JSON.parse(sessionStorage.getItem(snapshotKey)!);
  sessionStorage.setItem(snapshotKey, JSON.stringify({ ...data, time: 1 }));
  expect(await reopen("alpha", token)).toBeUndefined();
  expect(calls).toEqual([]);
});

for (const rows of [[], [{...target, availability:"inactive"}], [{...target, availability:"unverifiable"}],
  [{...target, pending:true}], [{...target, dbName:"ws_beta"}]]) {
  test("无法证明原成员仍有效即清除 " + JSON.stringify(rows), async () => {
    result = rows;
    expect((await reopen("alpha", token))?.links).toBeUndefined();
    expect(sessionStorage.getItem(snapshotKey)).toBeNull();
  });
}

test("核验期间换账号，不可消费之前的结果", async () => {
  let current = token();
  const pending = reopen("alpha", () => current);
  current = token({sub:"b"});
  expect(await pending).toBeUndefined();
});
