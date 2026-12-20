import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SurrealConn } from "./surreal";
import {
  countInstalledWorkbooksForTemplate,
  createWorkbookTemplatesController,
} from "./workbook-templates";
import type { WorkbookRow } from "./workbooks";

const bankruptcyTemplateRow = {
  id: "workbook_template:bankruptcy-claims",
  key: "bankruptcy-claims",
  label: "破产债权管理",
  default_name: "破产债权管理台账",
  icon: "scale",
  accent: "#8A5A3C",
  sort_order: 60,
  sheet_defs: [],
  column_defs: [],
};

function makeFakeConn(impl: () => Promise<Array<Record<string, unknown>>>): SurrealConn {
  return {
    query: (async () => impl()) as SurrealConn["query"],
    updateRecord: async () => ({}),
  } as unknown as SurrealConn;
}

describe("workbookTemplates cold-start & recovery", () => {
  test("冷启动期间 workspace 对象引用变化（同 dbName）不能丢弃已加载模板", async () => {
    const snapshots: Array<{ loading: boolean; error: string | null; count: number; loadedDb: string | null }> = [];
    let currentDb = "ws_alpha";
    let readCount = 0;
    const conn = makeFakeConn(async () => {
      readCount += 1;
      // 模拟 loadCurrentUser() 完成后触发 Svelte 5 Proxy 更换，但 dbName 相同。
      return [bankruptcyTemplateRow];
    });

    const controller = createWorkbookTemplatesController({
      getWorkspaceDb: () => currentDb,
      getConn: () => conn,
      loadStoreFactory: async () => {
        const mod = await import("./workbook-templates");
        return mod.createWorkbookTemplatesStore;
      },
      retryDelaysMs: [0, 0],
      onChange(snapshot) {
        snapshots.push({
          loading: snapshot.loading,
          error: snapshot.error,
          count: snapshot.templates.length,
          loadedDb: snapshot.loadedDb,
        });
      },
    });

    await controller.load();
    expect(readCount).toBe(1);
    expect(controller.byKey("bankruptcy-claims")?.label).toBe("破产债权管理");
    expect(controller.error).toBeNull();
    expect(controller.loading).toBe(false);
    expect(controller.loadedDb).toBe("ws_alpha");
    expect(snapshots.at(-1)?.count).toBe(1);
  });

  test("首次加载失败后自动重试并成功拉回模板", async () => {
    let attempts = 0;
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    const conn = makeFakeConn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient disconnect");
      return [bankruptcyTemplateRow];
    });

    const controller = createWorkbookTemplatesController({
      getWorkspaceDb: () => "ws_retry",
      getConn: () => conn,
      loadStoreFactory: async () => (await import("./workbook-templates")).createWorkbookTemplatesStore,
      retryDelaysMs: [100, 300],
      schedule(fn, ms) {
        const entry = { fn, ms };
        scheduled.push(entry);
        return () => {
          const idx = scheduled.indexOf(entry);
          if (idx >= 0) scheduled.splice(idx, 1);
        };
      },
      onChange: () => {},
    });

    await controller.load();
    expect(attempts).toBe(1);
    expect(controller.loadedDb).toBeNull();
    expect(scheduled.length).toBe(1);
    expect(scheduled[0]?.ms).toBe(100);

    // 触发第一次自动重试
    const retry = scheduled.shift()!;
    retry.fn();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(attempts).toBe(2);
    expect(controller.error).toBeNull();
    expect(controller.loadedDb).toBe("ws_retry");
    expect(controller.byKey("bankruptcy-claims")?.key).toBe("bankruptcy-claims");
  });

  test("自动重试耗尽后保留可重试错误态；连接恢复调用 ensureLoaded 自动恢复", async () => {
    let attempts = 0;
    let healthy = false;
    const timers: Array<() => void> = [];
    const conn = makeFakeConn(async () => {
      attempts += 1;
      if (!healthy) throw new Error("engine temporarily unavailable");
      return [bankruptcyTemplateRow];
    });

    const controller = createWorkbookTemplatesController({
      getWorkspaceDb: () => "ws_recover",
      getConn: () => conn,
      loadStoreFactory: async () => (await import("./workbook-templates")).createWorkbookTemplatesStore,
      retryDelaysMs: [50, 150],
      schedule(fn) {
        timers.push(fn);
        return () => {
          const idx = timers.indexOf(fn);
          if (idx >= 0) timers.splice(idx, 1);
        };
      },
      onChange: () => {},
    });

    await controller.load();
    while (timers.length > 0) {
      const next = timers.shift()!;
      next();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(attempts).toBe(3); // 初次 + 2 次自动重试
    expect(controller.loading).toBe(false);
    expect(controller.error).toContain("engine temporarily unavailable");
    expect(controller.loadedDb).toBeNull();
    expect(controller.templates).toEqual([]);

    // 模拟连接恢复后页面重新触发 ensureLoaded()
    healthy = true;
    await controller.ensureLoaded();
    expect(attempts).toBe(4);
    expect(controller.error).toBeNull();
    expect(controller.loadedDb).toBe("ws_recover");
    expect(controller.byKey("bankruptcy-claims")?.key).toBe("bankruptcy-claims");
  });

  test("切换工作区 dbName 清空旧模板与错误并取消待执行重试", async () => {
    let db = "ws_a";
    let cancelled = 0;
    let shouldFail = true;
    const conn = makeFakeConn(async () => {
      if (shouldFail) throw new Error("ws_a failed");
      return [bankruptcyTemplateRow];
    });

    const controller = createWorkbookTemplatesController({
      getWorkspaceDb: () => db,
      getConn: () => conn,
      loadStoreFactory: async () => (await import("./workbook-templates")).createWorkbookTemplatesStore,
      retryDelaysMs: [500],
      schedule() {
        return () => { cancelled += 1; };
      },
      onChange: () => {},
    });

    await controller.load();
    expect(controller.error).toContain("ws_a failed");

    db = "ws_b";
    shouldFail = false;
    await controller.ensureLoaded();
    expect(cancelled).toBeGreaterThanOrEqual(1);
    expect(controller.loadedDb).toBe("ws_b");
    expect(controller.error).toBeNull();
    expect(controller.byKey("bankruptcy-claims")?.key).toBe("bankruptcy-claims");
  });

  test("workbook-templates.svelte.ts 不再以对象引用比较 workspace", () => {
    const src = readFileSync(new URL("./workbook-templates.svelte.ts", import.meta.url), "utf8");
    expect(src).not.toContain("workspace !== owner");
    expect(src).not.toContain("workspace !== getCurrentWorkspace()");
    expect(src).toContain("createWorkbookTemplatesController");
  });

  test("countInstalledWorkbooksForTemplate 仅统计指定模板的活跃工作簿", () => {
    const books = [
      { id: "workbook:1", name: "台账 A", templateRef: "workbook_template:bankruptcy-claims", lifecycle: "active" },
      { id: "workbook:2", name: "台账 B", templateRef: "workbook_template:bankruptcy-claims" },
      { id: "workbook:3", name: "台账 C", templateRef: "workbook_template:bankruptcy-claims", lifecycle: "trash" },
      { id: "workbook:4", name: "空白", lifecycle: "active" },
    ] as WorkbookRow[];
    expect(countInstalledWorkbooksForTemplate(books, "workbook_template:bankruptcy-claims")).toBe(2);
    expect(countInstalledWorkbooksForTemplate(books, "workbook_template:other")).toBe(0);
  });
});
