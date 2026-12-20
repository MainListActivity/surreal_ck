import { describe, expect, test } from "bun:test";
import { buildMenuRegistry, copyCurrentWorkbookLink, workbookPageUrl } from "./menu";

const handlers = { exportCsv: () => {} };

describe("menuRegistry — 顶栏菜单注册表", () => {
  test("只注册有实现的菜单项，id 唯一", () => {
    const ids = buildMenuRegistry(handlers).map((m) => m.id);
    expect(ids).toEqual(["export", "copyLink"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("导出项是 CSV 而非 Excel，且调用注入的 handler", () => {
    let called = 0;
    const menu = buildMenuRegistry({ exportCsv: () => { called += 1; } });
    const exportItem = menu.find((m) => m.id === "export");
    expect(exportItem?.label).toBe("导出为 CSV");
    expect(exportItem?.label).not.toContain("Excel");
    exportItem?.action();
    expect(called).toBe(1);
  });

  test("导出项写明可用格式：只有 CSV，没有 XLSX 导出入口（JJI-020）", () => {
    const exportItem = buildMenuRegistry(handlers).find((m) => m.id === "export");
    expect(exportItem?.hint).toContain(".csv");
    expect(exportItem?.hint).toContain("暂不支持 XLSX 导出");
  });

  test("当前工作簿地址会移除查询参数和锚点", () => {
    expect(workbookPageUrl("https://www.maplayer.top/workbooks/wb-123?tab=grid#row-4"))
      .toBe("https://www.maplayer.top/workbooks/wb-123");
  });

  test("复制成功时写入清理后的地址并提示成功", async () => {
    let copied = "";
    const notices: string[] = [];
    await copyCurrentWorkbookLink(
      {
        ...((await import("../../../lib/i18n/editor.zh")).editorZh),
      },
      {
        href: "https://www.maplayer.top/workbooks/wb-123?tab=grid#row-4",
        writeText: async (value) => { copied = value; },
        alert: (message) => { notices.push(message); },
      },
    );
    expect(copied).toBe("https://www.maplayer.top/workbooks/wb-123");
    expect(notices).toEqual(["已复制浏览器链接：https://www.maplayer.top/workbooks/wb-123"]);
  });

  test("复制失败时提示并提供可手动复制的地址", async () => {
    let promptMessage = "";
    let promptValue = "";
    await copyCurrentWorkbookLink(
      {
        ...((await import("../../../lib/i18n/editor.zh")).editorZh),
      },
      {
        href: "https://www.maplayer.top/workbooks/wb-123?tab=grid#row-4",
        writeText: async () => { throw new Error("clipboard-denied"); },
        prompt: (message, value) => {
          promptMessage = message;
          promptValue = value ?? "";
          return null;
        },
      },
    );
    expect(promptMessage).toBe("复制失败，请手动复制下方链接");
    expect(promptValue).toBe("https://www.maplayer.top/workbooks/wb-123");
  });

  test("菜单不包含打印、版本历史或删除等空操作项", () => {
    const menu = buildMenuRegistry(handlers);
    expect(menu.some((item) => item.id === "print" || item.id === "history" || item.id === "delete")).toBe(false);
    expect(menu.every((item) => typeof item.action === "function")).toBe(true);
  });
});
