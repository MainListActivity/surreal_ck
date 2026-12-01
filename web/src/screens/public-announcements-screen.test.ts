import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "svelte/compiler";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("公开公告打印允许长正文跨页，日期时间保持分隔", () => {
  const article = source("../components/CreditorAnnouncementArticle.svelte");
  const screen = source("./PublicAnnouncementsScreen.svelte");
  const printCss = compile(article, { generate: "client" }).css?.code.split("@media print")[1];
  expect(printCss).toBeDefined();
  expect(printCss).not.toMatch(/\.announcement[^{]*\{[^}]*break-inside/u);
  expect(printCss).toMatch(/header[^{}]*\{\s*break-inside:\s*avoid/u);
  expect(printCss).toMatch(/\.body[^{]*\{\s*overflow:\s*visible/u);
  expect(screen.split("@media print")[1]).toMatch(/\.list\s*\{\s*display:\s*block/u);
  expect(article).toContain("formatBeijingTime(announcement.published_at)");
  expect(article).toMatch(/\.published\s*\{[^}]*column-gap:/u);
});

test("公告保存期间禁止重复提交与关窗，编辑器保留当前表单", () => {
  const dialog = source("../components/CreditorAnnouncementsDialog.svelte");
  expect(dialog).toContain("if (busy || !editing || !valid) return;");
  expect(dialog).toContain('escapeKeydownBehavior={saving ? "ignore" : "close"}');
  expect(dialog).toContain('interactOutsideBehavior={saving ? "ignore" : "close"}');
  expect(dialog).toMatch(/await load\(\);\s*select\(row\);\s*notice = message;/u);
});
