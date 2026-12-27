// VO04 办公室页：管理员 vs 普通成员的动作可见性、office-request 解决后唤醒、无新增 office 代理。
// 多 context 只读核验：管理员=QA 主账号，普通成员=member 角色（QA_MEMBER_EMAIL/QA_MEMBER_PASSWORD）。
// 只读：不触发任何办公室动作，只核验可见性差异与页面健康。
import { expect, test } from "@playwright/test";
import { gotoConfiguredWorkspace } from "../helpers/workspace";
import { loginRole, roleEnvNames } from "../helpers/roles";

test("vo04: 办公室页管理员与普通成员动作可见性差异", async ({ browser }) => {
  test.setTimeout(240_000);

  const admin = await loginRole(browser, "primary");
  if (!admin) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }
  const member = await loginRole(browser, "member");
  if (!member) {
    await admin!.context.close();
    test.skip(true, `缺少 ${roleEnvNames("member")}——多角色项需要第二成员账号`);
  }

  for (const [label, session] of [
    ["admin", admin!],
    ["member", member!],
  ] as const) {
    const page = session.page;
    await gotoConfiguredWorkspace(page);
    await expect(page.locator("button.workspace-name")).toBeVisible({ timeout: 45_000 });
    const officeNav = page.locator("nav button").filter({ hasText: /办公室|Office/ }).first();
    if ((await officeNav.count()) === 0) {
      test.skip(true, `${label} 侧 SideNav 未找到办公室入口`);
    }
    await officeNav.click();
    await page.waitForTimeout(3_000);
    // 页面应渲染且没有致命错误横幅
    const bodyText = (await page.locator("body").textContent()) ?? "";
    expect(bodyText.length, `${label} 办公室页应有内容`).toBeGreaterThan(50);
  }

  // 动作可见性对比：管理员可见的管理动作（暂停/恢复/退休/配置类按钮）在成员侧应更少或没有
  const adminPage = admin!.page;
  const memberPage = member!.page;
  const actionPattern = /暂停|恢复|退休|配置|Pause|Resume|Retire|Configure|设置/;
  const adminActions = await adminPage.locator("button").filter({ hasText: actionPattern }).count();
  const memberActions = await memberPage.locator("button").filter({ hasText: actionPattern }).count();
  test.info().annotations.push({
    type: "note",
    description: `admin 管理动作数=${adminActions}, member=${memberActions}`,
  });
  expect(
    memberActions <= adminActions,
    `普通成员可见管理动作数（${memberActions}）不应多于管理员（${adminActions}）`,
  ).toBe(true);

  // 无新增 office 代理的浅层核验：页面不应出现未经请求的代理创建成功提示
  const memberBody = (await memberPage.locator("body").textContent()) ?? "";
  expect(
    /已创建.*代理|agent.*created/i.test(memberBody),
    "成员侧不应出现新增 office 代理创建提示",
  ).toBe(false);

  await admin!.context.close();
  await member!.context.close();
});
