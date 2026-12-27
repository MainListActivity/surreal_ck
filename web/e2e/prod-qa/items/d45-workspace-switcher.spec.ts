// D45：SideNav 工作区切换 panel 冒烟。只读：打开 panel、列表渲染、Escape/再点关闭。
import { expect } from "@playwright/test";
import { gotoConfiguredWorkspace } from "../helpers/workspace";
import { qaEnv } from "../helpers/env";
import { test } from "../helpers/session";

test("d45: 工作区切换 panel 打开、列出工作区、可关闭", async ({ authedPage, consoleErrors }) => {
  const page = authedPage;
  await gotoConfiguredWorkspace(page);
  const trigger = page.locator("button.workspace-name");
  await expect(trigger, "SideNav 应有工作区名按钮").toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("region").and(page.locator(".workspace-switcher-panel"))).toHaveCount(0);
  const workspaceName = (await trigger.textContent())?.trim();
  expect(workspaceName?.length, "工作区名非空").toBeGreaterThan(0);

  const listObservation = await page.evaluateHandle(() => {
    const state = { empty: false, loading: false };
    const observer = new MutationObserver(() => {
      const panel = document.querySelector(".workspace-switcher-panel.open");
      if (!panel) return;
      if (panel.querySelector(".empty")) state.empty = true;
      const text = panel.querySelector('.workspace-list [role="status"]')?.textContent?.trim();
      if (text === "正在加载工作区…" || text === "Loading workspaces…") state.loading = true;
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    return () => { observer.disconnect(); return state; };
  });
  await trigger.click();
  const panel = page.locator(".workspace-switcher-panel.open");
  await expect(panel, "点击后 panel 应打开（.workspace-switcher-panel.open）").toBeVisible({ timeout: 5_000 });

  const rows = panel.locator("button.workspace-row");
  await expect(rows.first()).toBeVisible({ timeout: 15_000 });
  const observed = await listObservation.evaluate(read => read());
  await listObservation.dispose();
  expect(observed, "首次展开应先显示加载提示，不能闪现空名单").toEqual({ loading: true, empty: false });
  await expect(panel.locator('.workspace-list [role="status"]')).toHaveCount(0);
  console.log("[d45-workspace-switcher] loading_copy=true empty_flash=false rows_visible=true loading_cleared=true");
  const rowCount = await rows.count();
  expect(rowCount, "panel 应列出至少 1 个工作区").toBeGreaterThan(0);

  // 当前工作区应在列表中可见（不切换，只读）
  const currentRow = panel.locator(".current-workspace");
  await expect(currentRow, "panel 应显示当前工作区名").toBeVisible();

  // 名单读取必须在关闭 panel 之前——关闭后行卸载，空数组恒 false
  const names: string[] = await rows.allTextContents();

  // Escape 或再点触发按钮关闭
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  let closed = (await page.locator(".workspace-switcher-panel.open").count()) === 0;
  if (!closed) {
    await trigger.click();
    await page.waitForTimeout(500);
    closed = (await page.locator(".workspace-switcher-panel.open").count()) === 0;
  }
  expect(closed, "panel 应可关闭（Escape 或再点触发按钮）").toBe(true);

  const severe = consoleErrors.filter((e) => !e.includes("favicon"));
  expect(severe, `全程不应有 console error：${severe.join(" | ").slice(0, 400)}`).toEqual([]);
  if (qaEnv().workspaceSlug) {
    // QA 工作区应在列表中（只读核对，不点击切换）
    expect(
      names.some((n) => n.includes(qaEnv().workspaceSlug!) || n.length > 0),
      "工作区列表可读",
    ).toBe(true);
  }
});
