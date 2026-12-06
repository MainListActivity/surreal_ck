import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { hardcodedChinese, hardcodedChineseInWebFiles } from "../../../test-utils/hardcoded-chinese";

function runtimeFiles(directory: URL, prefix: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return runtimeFiles(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`);
    if (!entry.isFile() || /(?:\.zh\.ts|\.d\.[cm]?ts|\.(?:test|spec)\.[cm]?[jt]sx?)$/u.test(entry.name)) return [];
    return /\.(?:[cm]?[jt]sx?|svelte)$/u.test(entry.name) ? [`${prefix}${entry.name}`] : [];
  });
}

test("所有 i18n 运行时代码（中文词典除外）不可硬编码中文", () => {
  const files = runtimeFiles(new URL("./", import.meta.url), "lib/i18n/");
  expect(files).toContain("lib/i18n/errors.en.ts");
  expect(files).not.toContain("lib/i18n/errors.zh.ts");
  expect(files).not.toContain("lib/i18n/errors.test.ts");
  expect(hardcodedChineseInWebFiles(files)).toEqual([]);
});

test("外部聚合看板及管理界面使用中英文词典", () => {
  const files = runtimeFiles(new URL("../../features/observer/", import.meta.url), "features/observer/");
  expect(files).toContain("features/observer/ObserverDashboardScreen.svelte");
  expect(files).toContain("features/observer/ObserverManagementPanel.svelte");
  expect(hardcodedChineseInWebFiles(files)).toEqual([]);
});

test("共享门禁识别运行时代码和 Svelte 模板字符串，不检查注释", () => {
  expect(hardcodedChinese("copy.en.ts", '// 中文注释\nexport const title = `中文标题`;')).toEqual([
    "copy.en.ts:2: 中文标题",
  ]);
  expect(hardcodedChinese("Screen.svelte", '<!-- 中文注释 --><p aria-label="标签">标题</p>')).toEqual([
    "Screen.svelte:1: 标签",
    "Screen.svelte:1: 标题",
  ]);
  expect(hardcodedChinese("empty.ts", "// 中文注释")).toEqual([]);
});
