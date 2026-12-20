// fixture 自检：claims-vertical-573 受保护工作区拦截、URL 解析、精确工作簿 ID 归属与失败清理保证。
import { expect, test } from "@playwright/test";
import {
  extractWorkbookIdFromUrl,
  extractWorkspaceSlugFromUrl,
  isProtectedMonitorWorkspace,
  isSafeEntityTableName,
  resolveExactCreatedWorkbookId,
} from "../helpers/claims-import";
import { QaCleanup } from "../helpers/roles";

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
