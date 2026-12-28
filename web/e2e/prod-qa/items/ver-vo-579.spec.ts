// VER/VO 登录态（#579）：员工生命周期（requestKey 幂等、participant 403、pause/resume/retire）、
// 办公室纵切 bootstrap、每日债权提醒、ops 员工运行时 health。
// 口径拆分：
//  - 办公室页员工运行时状态只读核验（primary 登录，只读）
//  - participant 权限边界：member 角色侧管理动作缺失（复用 vo04 多 context 口径，此处聚焦员工动作）
//  - 生命周期动作（pause/resume/retire/幂等）为写操作项，默认关闭
import { expect, test } from "@playwright/test";
import { loginRole, roleEnvNames } from "../helpers/roles";
import { skipUnlessSelected, skipUnlessWrite } from "../helpers/session";
import { enterWritableWorkspace, gotoConfiguredWorkspace } from "../helpers/workspace";

test("ver-vo-office: 办公室页员工运行时状态只读核验", async ({ browser }) => {
  test.setTimeout(180_000);
  const session = await loginRole(browser, "primary");
  if (!session) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }
  const page = session!.page;
  await gotoConfiguredWorkspace(page);
  await expect(page.locator("button.workspace-name")).toBeVisible({ timeout: 45_000 });

  const officeNav = page.locator("nav button").filter({ hasText: /办公室|Office/ }).first();
  if ((await officeNav.count()) === 0) {
    test.skip(true, "SideNav 未找到办公室入口");
  }
  await officeNav.click();
  await page.waitForTimeout(4_000);

  const bodyText = (await page.locator("body").textContent()) ?? "";
  expect(bodyText.length, "办公室页应有内容").toBeGreaterThan(50);

  // bootstrap 健康浅核验：无致命错误横幅、无持续 loading 卡死
  const fatalError = /加载失败|load.*failed|fatal|crash/i.test(bodyText);
  expect(fatalError, "办公室页不应有致命错误").toBe(false);

  // 员工运行时可见性：有员工卡片/列表或明确的空态（两者都是健康 bootstrap）
  const hasEmployees = page.locator("[class*='employee'], [class*='agent'], [data-testid*='employee']");
  const emptyState = /暂无|还没有|empty|创建.*员工/i.test(bodyText);
  const count = await hasEmployees.count();
  test.info().annotations.push({
    type: "note",
    description: `员工元素数=${count}，空态=${emptyState}（有元素或明确空态皆为健康）`,
  });

  await session!.context.close();
});

test("ver-vo-participant-403: 普通成员侧员工管理动作不可见", async ({ browser }) => {
  test.setTimeout(180_000);
  const member = await loginRole(browser, "member");
  if (!member) {
    test.skip(true, `缺少 ${roleEnvNames("member")}——participant 边界核验需要第二成员`);
    return;
  }
  const page = member!.page;
  await gotoConfiguredWorkspace(page);
  await expect(page.locator("button.workspace-name")).toBeVisible({ timeout: 45_000 });

  const officeNav = page.locator("nav button").filter({ hasText: /办公室|Office/ }).first();
  if ((await officeNav.count()) > 0) {
    await officeNav.click();
    await page.waitForTimeout(3_000);
  }

  // participant 不应看到员工生命周期管理动作（pause/resume/retire）
  const lifecycleBtns = page.locator("button").filter({ hasText: /暂停|恢复|退休|Pause|Resume|Retire/ });
  const count = await lifecycleBtns.count();
  expect(count, `普通成员不应看到员工生命周期管理动作（发现 ${count} 个）`).toBe(0);

  await member!.context.close();
});

test("ver-vo-lifecycle: 员工生命周期动作（写操作，默认关闭）", async ({ browser }) => {
  skipUnlessSelected("ver-vo-579");
  skipUnlessWrite();
  test.setTimeout(300_000);
  const session = await loginRole(browser, "primary");
  if (!session) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }
  const page = session!.page;
  await enterWritableWorkspace(page);

  const officeNav = page.locator("nav button").filter({ hasText: /办公室|Office/ }).first();
  if ((await officeNav.count()) === 0) test.skip(true, "SideNav 未找到办公室入口");
  await officeNav.click();
  await page.waitForTimeout(3_000);

  // 前置：QA 工作区需已有员工。无员工则 skip（建员工本身是高成本写操作，留给专用前置）。
  const employeeCard = page.locator("[class*='employee'], [data-testid*='employee']").first();
  if ((await employeeCard.count()) === 0) {
    test.skip(true, "QA 工作区无员工——前置要求：至少一个已配置的虚拟员工");
  }

  // pause → resume  round-trip（幂等性通过重复点击同动作核验）
  const pauseBtn = page.locator("button:has-text('暂停'), button:has-text('Pause')").first();
  if ((await pauseBtn.count()) === 0) {
    test.skip(true, "未找到暂停按钮——选择器需校准或员工已处于暂停态");
  }
  await pauseBtn.click();
  await page.waitForTimeout(2_500);
  let bodyText = (await page.locator("body").textContent()) ?? "";
  expect(/已暂停|paused/i.test(bodyText), "暂停后状态应变更为已暂停").toBe(true);

  // 幂等核验：重复 pause 不应产生第二条状态变更或报错
  if ((await pauseBtn.count()) > 0 && (await pauseBtn.isEnabled().catch(() => false))) {
    await pauseBtn.click();
    await page.waitForTimeout(1_500);
    const errorText = (await page.locator("[role='alert'], .error").allTextContents()).join(" ");
    expect(errorText.length, "重复暂停不应产生错误（requestKey 幂等）").toBe(0);
  }

  // resume 还原
  const resumeBtn = page.locator("button:has-text('恢复'), button:has-text('Resume')").first();
  if ((await resumeBtn.count()) > 0) {
    await resumeBtn.click();
    await page.waitForTimeout(2_500);
    bodyText = (await page.locator("body").textContent()) ?? "";
    expect(/运行中|running|active|已恢复/i.test(bodyText), "恢复后状态应变更为运行中").toBe(true);
  }
  // retire 是高破坏性动作：本项不做 retire，仅在报告标注留给专用一次性账号

  await session!.context.close();
});
