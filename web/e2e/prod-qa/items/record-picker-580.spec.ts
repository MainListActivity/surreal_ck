// 只读检查已建好的引用数据。搜索后退出，不选择、不改写。
import { expect } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { test } from "../helpers/session";
import { gotoConfiguredWorkspace } from "../helpers/workspace";

const BARE_RECORD_ID = /^[a-z_]+:[a-z0-9]+$/i;

test("580: RecordPicker 搜索交互与徽章 displayKey", async ({ authedPage: page, consoleErrors }) => {
  test.setTimeout(180_000);
  await gotoConfiguredWorkspace(page);
  const acceptance = qaEnv().workspaceSlug === "qa-acceptance";
  const cards = page.locator(".workbook-card .card-main");
  if (acceptance) {
    // 首页排序可能改变，且模板默认先打开债权人名册。
    await cards.filter({ has: page.getByRole("heading", { name: "破产债权管理台账", exact: true }) })
      .click({ timeout: 45_000 });
    await page.locator(".nav-item > span").filter({ hasText: /^债权申报$/ }).click({ timeout: 45_000 });
  } else {
    await expect(page.locator("button.qa-seed").first().or(cards.first()).first()).toBeVisible({ timeout: 45_000 });
    test.skip(!(await cards.count()), "工作区缺少含引用字段的工作簿");
    await cards.first().click();
  }

  await expect(page.locator("button.grid-footer").first()).toBeVisible({ timeout: 45_000 });
  const cells = page.locator(".grid-reference-cell-host");
  if (!acceptance && !(await cells.count())) test.skip(true, "首张表缺少有数据的引用列");
  const badges = cells.locator(".badge");
  await expect(badges.first()).toBeVisible({ timeout: 30_000 });
  await expect(cells.locator(".loading, .missing")).toHaveCount(0, { timeout: 30_000 });
  const labels = (await badges.allInnerTexts()).map((s) => s.trim());
  expect(labels.length).toBeGreaterThan(0);
  for (const label of labels) {
    expect(label.length > 0 && !BARE_RECORD_ID.test(label), "引用应显示名称").toBe(true);
  }

  const term = acceptance ? "华辰" : labels[0]!.slice(0, 2);
  await cells.first().dblclick();
  const picker = page.locator(".record-picker-popover");
  await picker.locator("input").fill(term, { timeout: 20_000 });
  const candidates = picker.locator(".cand-label");
  if (acceptance) {
    await expect(candidates).toHaveText(["华辰建设有限公司"], { timeout: 15_000 });
  } else {
    await expect(candidates.filter({ hasText: term }).first()).toBeVisible({ timeout: 15_000 });
  }
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  expect(consoleErrors.filter((e) => !e.includes("favicon")).length).toBe(0);
});
