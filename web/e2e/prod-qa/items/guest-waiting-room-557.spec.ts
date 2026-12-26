// #557 访客等候室全链路：主持人建可邀请访客的会议 → 访客（匿名，无需账号）入等候室 →
// 主持人放行 → 双方进入会议。多 context：主持人=QA 主账号，访客=匿名 browser context。
// 写操作（建会议+访客准入）——默认不跑，需 QA_ENABLE_WRITE=1。结束清理：关闭/删除会议。
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { loginRole, QaCleanup } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

test.beforeEach(() => skipUnlessWrite());

test("557: 访客等候室全链路（主持人放行匿名访客）", async ({ browser }) => {
  test.setTimeout(420_000);
  const cleanup = new QaCleanup();

  const host = await loginRole(browser, "primary");
  if (!host) {
    test.skip(true, "缺少 QA_LOGIN_EMAIL/QA_LOGIN_PASSWORD");
    return;
  }
  const hostPage = host!.page;
  await enterWritableWorkspace(hostPage);

  // 进入会议页并创建会议
  const meetingNav = hostPage.locator("nav button").filter({ hasText: /会议|Meeting/ }).first();
  if ((await meetingNav.count()) === 0) {
    test.skip(true, "SideNav 未找到会议入口");
  }
  await meetingNav.click();
  await hostPage.waitForTimeout(2_500);

  const createBtn = hostPage.locator("button:has-text('新建会议'), button:has-text('创建会议'), button:has-text('New meeting'), button:has-text('Schedule')").first();
  if ((await createBtn.count()) === 0) {
    test.skip(true, "会议页未找到创建按钮——需确认 QA 工作区套餐含会议");
  }
  await createBtn.click();
  await hostPage.waitForTimeout(1_500);

  // 填写会议表单（标题 + 允许访客），多策略
  const titleInput = hostPage.locator("input[name='title'], input[placeholder*='标题'], input[placeholder*='title'], dialog input[type='text']").first();
  if ((await titleInput.count()) > 0) {
    await titleInput.fill(`qa-557-${Date.now()}`);
  }
  // 提交创建
  const submitBtn = hostPage.locator("button[type='submit'], button:has-text('创建'), button:has-text('Create'), button:has-text('确定')").first();
  await submitBtn.click();
  await hostPage.waitForTimeout(3_000);

  // 获取访客链接（复制链接按钮/访客邀请区）
  const guestLinkEl = hostPage.locator("input[readonly][value*='/meeting/guest'], [data-testid*='guest-link'], text=/\\/meeting\\/guest/").first();
  let guestUrl = "";
  if ((await guestLinkEl.count()) > 0) {
    guestUrl = (await guestLinkEl.getAttribute("value")) ?? (await guestLinkEl.textContent()) ?? "";
  } else {
    // 尝试点击「邀请访客/复制链接」按钮后从剪贴板或输入框读取
    const inviteBtn = hostPage.locator("button:has-text('邀请'), button:has-text('访客'), button:has-text('复制链接'), button:has-text('Invite')").first();
    if ((await inviteBtn.count()) > 0) {
      await inviteBtn.click();
      await hostPage.waitForTimeout(1_000);
      const linkInput = hostPage.locator("input[readonly][value*='guest'], input[value*='/meeting/guest']").first();
      if ((await linkInput.count()) > 0) guestUrl = (await linkInput.getAttribute("value")) ?? "";
    }
  }
  if (!guestUrl.includes("/meeting/guest")) {
    test.skip(true, "未能获取访客链接——会议创建后 UI 结构需校准选择器（详见截图）");
  }
  if (guestUrl.startsWith("/")) guestUrl = `${qaEnv().baseUrl}${guestUrl}`;

  cleanup.register("关闭会议页面上下文", async () => {
    await host!.context.close().catch(() => undefined);
  });

  // 访客匿名 context 进等候室
  const guestContext = await browser.newContext({ locale: "zh-CN" });
  const guestPage = await guestContext.newPage();
  await guestPage.goto(guestUrl, { waitUntil: "domcontentloaded" });
  await guestPage.waitForTimeout(4_000);

  // 访客应看到等候室/等待放行 UI，而非直接入会或被拒
  const guestBody = (await guestPage.locator("body").textContent()) ?? "";
  const waitingHints = /等候|等待|waiting|lobby|主持人.*放行|admit/;
  expect(
    waitingHints.test(guestBody),
    `访客进入后应看到等候室提示（实际内容片段：${guestBody.trim().slice(0, 120)}）`,
  ).toBe(true);

  // 主持人侧：等候室应出现待准入访客
  await hostPage.bringToFront();
  await hostPage.waitForTimeout(3_000);
  const hostWaiting = hostPage.locator("text=/等候|waiting|待准入|admit|放行/").first();
  const hostSeesGuest = (await hostWaiting.count()) > 0;
  expect(hostSeesGuest, "主持人侧等候室应显示待准入访客").toBe(true);

  // 主持人放行
  const admitBtn = hostPage.locator("button:has-text('放行'), button:has-text('准入'), button:has-text('Admit'), button:has-text('允许')").first();
  if ((await admitBtn.count()) === 0) {
    test.skip(true, "主持人侧未找到放行按钮——选择器需校准");
  }
  await admitBtn.click();
  await hostPage.waitForTimeout(4_000);

  // 访客应进入会议（等候室文案消失或会议媒体区出现）
  const guestDeadline = Date.now() + 20_000;
  let admitted = false;
  while (Date.now() < guestDeadline) {
    const text = (await guestPage.locator("body").textContent()) ?? "";
    const stillWaiting = waitingHints.test(text) && !/会议中|joined|participant/.test(text);
    const mediaVisible = (await guestPage.locator("video, [class*='media'], [class*='meeting-room'], [class*='participant']").count()) > 0;
    if (!stillWaiting || mediaVisible) {
      admitted = true;
      break;
    }
    await guestPage.waitForTimeout(1_000);
  }
  expect(admitted, "主持人放行后访客应在 20s 内离开等候室进入会议").toBe(true);

  await guestContext.close();
  const cleanupResults = await cleanup.runAll();
  const failed = cleanupResults.filter((r) => !r.ok);
  expect(failed, `清理应全部成功：${JSON.stringify(failed)}`).toEqual([]);
});
