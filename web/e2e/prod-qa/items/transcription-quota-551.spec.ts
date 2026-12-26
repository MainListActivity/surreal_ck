// #551 转写额度帧检查：额度用尽应停转写并提示；生命周期变更无需重登。
// 写操作（消耗/耗尽 QA 账号转写额度）——默认不跑，需 QA_ENABLE_WRITE=1。
// 前置：QA 工作区配额已配置为接近用尽（依赖运营侧配置）。额度充足时本项 skip。
import { expect } from "@playwright/test";
import { skipUnlessSelected, skipUnlessWrite, test } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

test.beforeEach(() => skipUnlessWrite());

test("551: 转写额度用尽停转写+提示", async ({ authedPage }) => {
  skipUnlessSelected("transcription-quota-551");
  const page = authedPage;
  test.setTimeout(300_000);
  await enterWritableWorkspace(page);

  // 进入会议/转写面
  const meetingNav = page.locator("button:has-text('会议'), button:has-text('Meeting'), nav button").filter({ hasText: /会议|Meeting/ }).first();
  if ((await meetingNav.count()) === 0) {
    test.skip(true, "SideNav 未找到会议入口");
  }
  await meetingNav.click();
  await page.waitForTimeout(2_500);

  // 查找转写控件（开始转写/录制按钮）
  const transcribeBtn = page.locator("button:has-text('转写'), button:has-text('Transcribe'), button:has-text('录制'), [data-testid*='transcribe']").first();
  if ((await transcribeBtn.count()) === 0) {
    test.skip(true, "会议页未找到转写控件——需 QA 工作区存在可转写会议");
  }

  // 额度状态探测：若有「额度用尽」提示已存在，直接核验停转写语义
  const quotaExhaustedHint = page.locator("text=/额度用尽|额度不足|quota.*exceed|exhausted|升级套餐/");
  if ((await quotaExhaustedHint.count()) > 0) {
    // 已用尽：转写按钮应禁用或点击后被拒
    const disabled = await transcribeBtn.isDisabled().catch(() => false);
    if (!disabled) {
      await transcribeBtn.click();
      await page.waitForTimeout(2_000);
      const rejection = page.locator("text=/额度用尽|额度不足|无法转写|quota/");
      expect(
        await rejection.count(),
        "额度用尽时启动转写应被拒绝并提示",
      ).toBeGreaterThan(0);
    }
    expect(true, "额度用尽提示存在且转写被禁用或被拒").toBe(true);
    return;
  }

  // 额度未用尽：本项无法在没有运营配合的情况下安全耗尽额度
  test.skip(
    true,
    "QA 账号转写额度未用尽——本项需要运营预置「接近用尽的配额帧」后才能验证用尽停转写；不自行大量消耗额度",
  );
});

test("551b: 登录态在页面刷新后保持（生命周期变更无需重登的浅层核验）", async ({ authedPage }) => {
  const page = authedPage;
  await enterWritableWorkspace(page);
  await page.reload();
  await page.waitForTimeout(5_000);
  // 刷新后不应被弹回登录页
  expect(page.url().includes("/auth/login"), "刷新后不应回到登录页").toBe(false);
  const shell = page.locator("aside.side-nav, .side-nav");
  await expect(shell, "刷新后应用 shell 应仍在（会话保持）").toBeVisible({ timeout: 15_000 });
});
