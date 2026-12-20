// fixture 自检：claims-vertical-573 受保护工作区拦截、URL 解析、精确工作簿 ID 归属与失败清理保证。
import { expect, test } from "@playwright/test";
import { RecordId } from "surrealdb";
import {
  extractWorkbookIdFromUrl,
  extractWorkspaceSlugFromUrl,
  formatRecordId,
  isProtectedMonitorWorkspace,
  isSafeEntityTableName,
  resolveExactCreatedWorkbookId,
} from "../helpers/claims-import";
import { QaCleanup } from "../helpers/roles";
import {
  deleteWorkbookExact,
  openAuthenticatedWorkspaceDb,
  type SurrealDbLike,
  verifyOneOffCleanupPostcondition,
  verifyOneOffCleanupPrecondition,
  waitForWorkspaceToken,
} from "../helpers/workspace-db";

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

test("fixture: 受保护巡检工作区拦截准确", () => {
  expect(isProtectedMonitorWorkspace("qa-synth-monitor")).toBe(true);
  expect(isProtectedMonitorWorkspace(" QA-SYNTH-MONITOR ")).toBe(true);
  expect(isProtectedMonitorWorkspace("qa-claims-sandbox")).toBe(false);
  expect(isProtectedMonitorWorkspace(undefined)).toBe(false);

  expect(extractWorkspaceSlugFromUrl("https://l.maplayer.top/w/qa-synth-monitor")).toBe("qa-synth-monitor");
  expect(extractWorkspaceSlugFromUrl("https://l.maplayer.top/w/qa-claims-sandbox/wb/workbook%3Aabc123")).toBe("qa-claims-sandbox");
  expect(extractWorkspaceSlugFromUrl("https://l.maplayer.top/auth/login")).toBeNull();
});

test("fixture: 工作簿 ID 与实体表名提取校验", () => {
  expect(extractWorkbookIdFromUrl("https://l.maplayer.top/w/demo/wb/workbook%3A0123abcd/sheet/sheet%3A1")).toBe("workbook:0123abcd");
  expect(extractWorkbookIdFromUrl("https://l.maplayer.top/w/demo/wb/workbook:abc_123")).toBe("workbook:abc_123");
  expect(extractWorkbookIdFromUrl("https://l.maplayer.top/w/demo/wb/invalid-id;DROP")).toBeNull();
  expect(extractWorkbookIdFromUrl("https://l.maplayer.top/w/demo")).toBeNull();

  expect(isSafeEntityTableName("ent_0123abcd_main")).toBe(true);
  expect(isSafeEntityTableName("ent_0123abcd;REMOVE")).toBe(false);
  expect(isSafeEntityTableName("workbook")).toBe(false);
});

test("fixture: resolveExactCreatedWorkbookId 只认唯一新建 ID，拒绝模糊删除", () => {
  const existing = new Set(["workbook:old_1"]);

  expect(resolveExactCreatedWorkbookId({
    capturedWorkbookId: "workbook:new_captured",
    existingWorkbookIds: existing,
    exactNameCandidateIds: ["workbook:other_2"],
  })).toBe("workbook:new_captured");

  expect(() => resolveExactCreatedWorkbookId({
    capturedWorkbookId: "workbook:old_1",
    existingWorkbookIds: existing,
    exactNameCandidateIds: [],
  })).toThrow(/拒绝删除旧工作簿/);

  expect(resolveExactCreatedWorkbookId({
    capturedWorkbookId: null,
    existingWorkbookIds: existing,
    exactNameCandidateIds: ["workbook:old_1"],
  })).toBeNull();

  expect(resolveExactCreatedWorkbookId({
    capturedWorkbookId: null,
    existingWorkbookIds: existing,
    exactNameCandidateIds: ["workbook:old_1", "workbook:new_2"],
  })).toBe("workbook:new_2");

  expect(() => resolveExactCreatedWorkbookId({
    capturedWorkbookId: null,
    existingWorkbookIds: existing,
    exactNameCandidateIds: ["workbook:new_2", "workbook:new_3"],
  })).toThrow(/拒绝模糊删除/);
});

test("fixture: 清理在上传前注册后，中途抛错也会执行", async () => {
  const cleanup = new QaCleanup();
  const events: string[] = [];
  cleanup.register("delete-created-workbook", async () => {
    events.push("cleaned");
  });

  await expect(async () => {
    try {
      events.push("uploaded");
      throw new Error("simulated assertion failure");
    } finally {
      await cleanup.runAll();
    }
  }).rejects.toThrow("simulated assertion failure");

  expect(events).toEqual(["uploaded", "cleaned"]);
});

test("fixture: openAuthenticatedWorkspaceDb 严格按 connect -> authenticate -> use 顺序建连", async ({ page }) => {
  const targetDb = "ws_target_db";
  const targetToken = makeFakeJwt({ ns: "main", db: targetDb, ac: "admin" });
  const baseUrl = "https://l.maplayer.top";

  await page.route(`${baseUrl}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/session/workspaces") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          workspaces: [{ slug: "qa-target", name: "QA Target", dbName: targetDb, role: "admin" }],
          canCreate: false,
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>ok</body></html>" });
  });
  await page.goto(`${baseUrl}/w/qa-target`);
  await page.evaluate((tok) => sessionStorage.setItem("oidc.access_token", tok), targetToken);

  const calls: string[] = [];
  let authed = false;
  const fakeClient: SurrealDbLike = {
    async connect() {
      calls.push("connect");
    },
    async authenticate() {
      calls.push("authenticate");
      authed = true;
    },
    async use() {
      if (!authed) throw new Error("Method not allowed");
      calls.push("use");
    },
    async close() {
      calls.push("close");
    },
    async query<T extends unknown[] = unknown[]>() {
      return [] as unknown as T;
    },
  };

  const opened = await openAuthenticatedWorkspaceDb(page, {
    baseUrl,
    targetSlug: "qa-target",
    surrealUrl: "wss://data.maplayer.top/rpc",
    createClient: () => fakeClient,
  });

  expect(calls).toEqual(["connect", "authenticate", "use"]);
  expect(opened.database).toBe(targetDb);
  expect(opened.namespace).toBe("main");
});

test("fixture: waitForWorkspaceToken 跳过 _system 与旧库票据，直到变为目标库", async ({ page }) => {
  const baseUrl = "https://l.maplayer.top";
  const systemToken = makeFakeJwt({ ns: "main", db: "_system", ac: "admin" });
  const otherToken = makeFakeJwt({ ns: "main", db: "ws_other", ac: "admin" });
  const targetToken = makeFakeJwt({ ns: "main", db: "ws_expected", ac: "admin" });

  await page.route(`${baseUrl}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/session/workspaces") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          workspaces: [{ slug: "qa-target", name: "QA Target", dbName: "ws_expected", role: "admin" }],
          canCreate: false,
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>ok</body></html>" });
  });
  await page.goto(`${baseUrl}/w/qa-target`);
  await page.evaluate((tok) => sessionStorage.setItem("oidc.access_token", tok), systemToken);

  setTimeout(() => {
    void page.evaluate((tok) => sessionStorage.setItem("oidc.access_token", tok), otherToken).catch(() => undefined);
  }, 600);
  setTimeout(() => {
    void page.evaluate((tok) => sessionStorage.setItem("oidc.access_token", tok), targetToken).catch(() => undefined);
  }, 1_200);

  const resolved = await waitForWorkspaceToken(page, {
    baseUrl,
    targetSlug: "qa-target",
    timeoutMs: 8_000,
  });
  expect(resolved.database).toBe("ws_expected");
  expect(resolved.token).toBe(targetToken);
});

test("fixture: 一次性清理前后核对严格校验 ID、名称与其余工作簿快照", () => {
  const workbooksBefore = [
    { id: "workbook:keep_a", name: "Monitor A" },
    { id: "workbook:keep_b", name: "Monitor B" },
    { id: "workbook:9e2164216dbf538d", name: "qa-claims-fixture" },
  ];
  const sheetsBefore = [
    { id: "sheet:a1", workbook: "workbook:keep_a", table_name: "ent_a1" },
    { id: "sheet:b1", workbook: "workbook:keep_b", table_name: "ent_b1" },
    { id: "sheet:t1", workbook: "workbook:9e2164216dbf538d", table_name: "ent_t1" },
    { id: "sheet:t2", workbook: "workbook:9e2164216dbf538d", table_name: "ent_t2" },
  ];

  const { othersBefore } = verifyOneOffCleanupPrecondition({
    workbooks: workbooksBefore,
    sheets: sheetsBefore,
    targetWorkbookId: "workbook:9e2164216dbf538d",
    targetWorkbookName: "qa-claims-fixture",
    expectedOtherCount: 2,
  });
  expect(othersBefore.map((w) => w.id)).toEqual(["workbook:keep_a", "workbook:keep_b"]);

  expect(() => verifyOneOffCleanupPrecondition({
    workbooks: workbooksBefore.map((w) => w.id === "workbook:9e2164216dbf538d" ? { ...w, name: "wrong-name" } : w),
    sheets: sheetsBefore,
    targetWorkbookId: "workbook:9e2164216dbf538d",
    targetWorkbookName: "qa-claims-fixture",
    expectedOtherCount: 2,
  })).toThrow(/名称不匹配/);

  expect(() => verifyOneOffCleanupPrecondition({
    workbooks: workbooksBefore.slice(1),
    sheets: sheetsBefore,
    targetWorkbookId: "workbook:9e2164216dbf538d",
    targetWorkbookName: "qa-claims-fixture",
    expectedOtherCount: 2,
  })).toThrow(/其余工作簿数量不为 2/);

  const workbooksAfter = workbooksBefore.filter((w) => w.id !== "workbook:9e2164216dbf538d");
  const sheetsAfter = sheetsBefore.filter((s) => s.workbook !== "workbook:9e2164216dbf538d");
  expect(verifyOneOffCleanupPostcondition({
    workbooks: workbooksAfter,
    sheets: sheetsAfter,
    targetWorkbookId: "workbook:9e2164216dbf538d",
    othersBefore,
  }).map((w) => w.id)).toEqual(["workbook:keep_a", "workbook:keep_b"]);

  expect(() => verifyOneOffCleanupPostcondition({
    workbooks: workbooksBefore,
    sheets: sheetsAfter,
    targetWorkbookId: "workbook:9e2164216dbf538d",
    othersBefore,
  })).toThrow(/仍然存在/);

  expect(() => verifyOneOffCleanupPostcondition({
    workbooks: workbooksAfter.map((w) => w.id === "workbook:keep_a" ? { ...w, name: "changed" } : w),
    sheets: sheetsAfter,
    targetWorkbookId: "workbook:9e2164216dbf538d",
    othersBefore,
  })).toThrow(/快照发生变化/);
});

test("fixture: 真实 SurrealDB RecordId 角括号序列化可正常规范化并用于精确删除", async () => {
  const targetRid = new RecordId("workbook", "9e2164216dbf538d");
  expect(targetRid.toString()).toBe("workbook:⟨9e2164216dbf538d⟩");
  expect(formatRecordId(targetRid)).toBe("workbook:9e2164216dbf538d");
  expect(formatRecordId("workbook:`9e2164216dbf538d`")).toBe("workbook:9e2164216dbf538d");
  expect(extractWorkbookIdFromUrl("https://l.maplayer.top/w/demo/wb/workbook%3A%E2%9F%A89e2164216dbf538d%E2%9F%A9")).toBe("workbook:9e2164216dbf538d");

  const { target, othersBefore } = verifyOneOffCleanupPrecondition({
    workbooks: [
      { id: new RecordId("workbook", "keep_a"), name: "Monitor A" },
      { id: new RecordId("workbook", "keep_b"), name: "Monitor B" },
      { id: targetRid, name: "qa-claims-fixture" },
    ],
    sheets: [
      { id: new RecordId("sheet", "s1"), workbook: targetRid, table_name: "ent_t1" },
    ],
    targetWorkbookId: "workbook:9e2164216dbf538d",
    targetWorkbookName: "qa-claims-fixture",
    expectedOtherCount: 2,
  });
  expect(target.id).toBe("workbook:9e2164216dbf538d");
  expect(target.sheets).toEqual([{ id: "sheet:s1", tableName: "ent_t1" }]);
  expect(othersBefore.map((w) => w.id)).toEqual(["workbook:keep_a", "workbook:keep_b"]);

  const boundIds: unknown[] = [];
  const fakeDb: SurrealDbLike = {
    async connect() {},
    async authenticate() {},
    async use() {},
    async close() {},
    async query<T extends unknown[] = unknown[]>(sql: string, bindings?: Record<string, unknown>) {
      if (bindings && "workbookId" in bindings) boundIds.push(bindings.workbookId);
      if (sql.includes("FROM sheet WHERE")) return [[{ id: new RecordId("sheet", "s1"), table_name: "ent_t1" }]] as unknown as T;
      if (sql.includes("SELECT id FROM $workbookId")) return [[]] as unknown as T;
      return [[]] as unknown as T;
    },
  };
  await deleteWorkbookExact(fakeDb, "workbook:9e2164216dbf538d");
  expect(boundIds.length).toBeGreaterThanOrEqual(4);
  for (const bound of boundIds) {
    expect(bound).toBeInstanceOf(RecordId);
    const rid = bound as RecordId;
    expect(rid.table.name).toBe("workbook");
    expect(rid.id).toBe("9e2164216dbf538d");
  }
});
