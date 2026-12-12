// session-draft 仓库单测（P0 保全链）：
// - 命名空间绑定用户+工作区；换号即清他人草稿
// - save/remove/load 语义与同名 upsert
// - 明文不跨会话：sessionStorage 是唯一载体（本测试以内存替身模拟）
import { describe, expect, test, beforeEach, afterEach } from "bun:test";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  } as Storage;
}

let store: Storage;
let hadWindow = false;
let savedWindow: unknown;

beforeEach(() => {
  store = memoryStorage();
  hadWindow = "window" in globalThis;
  savedWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { sessionStorage: store };
});

afterEach(() => {
  // window shim 只在本文件测试存续期间存在——bun 同进程跑多文件，
  // 泄漏会让 auth 等模块误判运行环境（曾有 10 个连带失败）。
  if (hadWindow) {
    (globalThis as { window?: unknown }).window = savedWindow;
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
});

// 动态导入——模块读 window 是惰性的，但 import 次序保证 shim 先就位。
const {
  configureSessionDrafts,
  saveDraft,
  removeDraft,
  loadDrafts,
  clearDrafts,
} = await import("./session-draft");

function seed() {
  configureSessionDrafts("user-a", "ws-1");
  saveDraft({
    kind: "grid-cell",
    key: "sheet1/row1/col1",
    label: "x",
    value: { sheetId: "sheet1", rowId: "row1", columnKey: "col1", text: "草稿" },
    pagePath: "/editor",
  });
}

describe("session-draft", () => {
  test("同用户同工作区读写回环", () => {
    seed();
    const entries = loadDrafts("grid-cell");
    expect(entries).toHaveLength(1);
    expect(entries[0].key).toBe("sheet1/row1/col1");
    expect((entries[0].value as { text: string }).text).toBe("草稿");
  });

  test("换账号登录即清他人草稿（即使同工作区）", () => {
    seed();
    expect(loadDrafts("grid-cell")).toHaveLength(1);
    configureSessionDrafts("user-b", "ws-1");
    expect(loadDrafts("grid-cell")).toHaveLength(0);
    // 原始 key 也被物理清除
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) keys.push(store.key(i) ?? "");
    expect(keys.some((k) => k.startsWith("ckdraft.v1."))).toBe(false);
  });

  test("换工作区不清——草稿按 sub 隔离，工作区只是命名空间一部分", () => {
    seed();
    configureSessionDrafts("user-a", "ws-2");
    // 命名空间变了：ws-2 视角下没有草稿，但 ws-1 的仍在存储里
    expect(loadDrafts("grid-cell")).toHaveLength(0);
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) keys.push(store.key(i) ?? "");
    expect(keys.some((k) => k.includes("ws-1"))).toBe(true);
  });

  test("saveDraft 按 kind+key upsert", () => {
    seed();
    saveDraft({
      kind: "grid-cell",
      key: "sheet1/row1/col1",
      label: "x",
      value: { sheetId: "sheet1", rowId: "row1", columnKey: "col1", text: "更新后" },
      pagePath: "/editor",
    });
    expect(loadDrafts("grid-cell")).toHaveLength(1);
    expect((loadDrafts("grid-cell")[0].value as { text: string }).text).toBe("更新后");
  });

  test("removeDraft/clearDrafts", () => {
    seed();
    removeDraft("grid-cell", "sheet1/row1/col1");
    expect(loadDrafts("grid-cell")).toHaveLength(0);
    seed();
    clearDrafts();
    expect(loadDrafts("grid-cell")).toHaveLength(0);
  });

  test("sub 里的特殊字符不破坏命名空间分隔", () => {
    configureSessionDrafts("user.with.dots", "ws-1");
    saveDraft({
      kind: "form-field",
      key: "sheet/s1",
      label: "f",
      value: { values: { a: 1 } },
      pagePath: "/form",
    });
    expect(loadDrafts("form-field")).toHaveLength(1);
    // 带点 sub 的归属判定不被分隔符迷惑——换号后照样物理清除
    configureSessionDrafts("other", "ws-1");
    expect(loadDrafts("form-field")).toHaveLength(0);
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) keys.push(store.key(i) ?? "");
    expect(keys.some((k) => k.startsWith("ckdraft.v1."))).toBe(false);
  });

  test("同 sub 带点：自己的草稿不被误清", () => {
    configureSessionDrafts("user.with.dots", "ws-1");
    saveDraft({
      kind: "form-field",
      key: "sheet/s1",
      label: "f",
      value: { values: { a: 1 } },
      pagePath: "/form",
    });
    // 重新配置同一用户（换工作区）——草稿必须存活
    configureSessionDrafts("user.with.dots", "ws-2");
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) keys.push(store.key(i) ?? "");
    expect(keys.some((k) => k.startsWith("ckdraft.v1."))).toBe(true);
  });
});

test("命名空间按捕获时固定：钉住的 namespace 写读不受后续 configure 影响", async () => {
  const { configureSessionDrafts, currentDraftNamespace, saveDraft, removeDraft, loadDrafts } = await import("./session-draft");
  configureSessionDrafts("user-a", "ws_a");
  const pinned = currentDraftNamespace();
  expect(pinned).not.toBeNull();
  saveDraft({ kind: "grid-cell", key: "s/r/c", label: "l", value: { text: "x" }, pagePath: "/" }, pinned);
  // 切到另一工作区（等价换 namespace）——钉住的写仍落原空间
  configureSessionDrafts("user-a", "ws_b");
  saveDraft({ kind: "grid-cell", key: "s/r/c", label: "l", value: { text: "y" }, pagePath: "/" }, pinned);
  removeDraft("grid-cell", "s/r/c", pinned);
  // 原空间条目已被钉住的操作清除；ws_b 空间从未被写入
  configureSessionDrafts("user-a", "ws_a");
  expect(loadDrafts("grid-cell")).toHaveLength(0);
  configureSessionDrafts("user-a", "ws_b");
  expect(loadDrafts("grid-cell")).toHaveLength(0);
});

test("preserver 注册返回注销函数且 grid 捕获在 cleanup 注销（源码契约）", () => {
  const authSrc = require("node:fs").readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
  expect(authSrc).toContain("return () => {");
  expect(authSrc).toContain("sessionPreservers.splice(index, 1)");
  const gridSrc = require("node:fs").readFileSync(new URL("../features/editor/lib/grid-session-draft.ts", import.meta.url), "utf8");
  expect(gridSrc).toContain("const unregisterPreserver = registerSessionPreserver(");
  expect(gridSrc).toContain("unregisterPreserver();");
});


test("编辑草稿跨工作区共享 100 条上限，保留最近更新及会议席位", () => {
  seed();
  const entry = loadDrafts()[0];
  saveDraft({ ...entry, kind: "meeting-presence", key: "meeting" });
  for (let i = 1; i < 100; i++) saveDraft({ ...entry, key: String(i) });
  const previous = Date.now;
  const now = previous();
  try {
    Date.now = () => now + 1000;
    saveDraft(entry);
    configureSessionDrafts("user-a", "ws-2");
    saveDraft({ ...entry, kind: "form-field", key: "form" });
    expect(loadDrafts()).toHaveLength(1);
    configureSessionDrafts("user-a", "ws-1");
    expect(loadDrafts("grid-cell")).toHaveLength(99);
    expect(loadDrafts().some(e => e.key === entry.key)).toBe(true);
    expect(loadDrafts("meeting-presence")).toHaveLength(1);
    Date.now = () => now + 1000 + 7 * 86400000;
    configureSessionDrafts("user-a", "ws-1");
    expect(loadDrafts().map(e => e.key)).toEqual(["meeting"]);
    expect(store.length).toBe(1);
  } finally {
    Date.now = previous;
  }
});
