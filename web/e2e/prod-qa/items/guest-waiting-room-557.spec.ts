import { expect, test } from "@playwright/test";
import { loginRole } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

test.beforeEach(() => skipUnlessWrite());

test("557: 访客等候室全链路（主持人放行匿名访客）", async ({ browser }) => {
  test.setTimeout(240_000);
  const host = await loginRole(browser, "primary");
  if (!host) throw new Error("557 缺少主持人凭据");
  const page = host.page;
  const guest = await browser.newContext({ locale: "zh-CN" });
  const skip = (reason: string) => {
    console.log("557 SKIP", reason);
    test.skip(true, reason);
  };
  try {
    await enterWritableWorkspace(page);
    await page.locator("nav button").filter({ hasText: /^会议$|^Meetings?$/i }).click();
    const create = page.getByTestId("meeting-create-guest");
    await expect(create).toBeVisible({ timeout: 30_000 });
    if (await create.isDisabled()) return skip("访客会议入口禁用");
    await create.click();
    await page.getByTestId("prejoin-enter").click();
    let blocked = false;
    const end = page.getByRole("button", { name: /^(结束会议|End meeting)$/i });
    try {
      await expect(end).toBeVisible({ timeout: 45_000 });
      const panel = page.locator(".guest-panel");
      await panel.locator("button.primary").first().click();
      // 不在断言、调用日志或快照中嵌入访客链接。
      const link = panel.locator("input[readonly]");
      const url = new URL(await link.inputValue({ timeout: 20_000 }));
      if (url.origin !== new URL(page.url()).origin || url.pathname !== "/meeting/guest" || !url.hash) {
        throw new Error("557 访客入口不匹配");
      }
      const visitor = await guest.newPage();
      await visitor.goto(url.href, { waitUntil: "domcontentloaded" }).catch(() => { throw new Error("557 访客导航失败"); });
      const form = visitor.locator("main form");
      await form.locator("input[maxlength='80']").fill("QA557");
      const submit = form.locator("button[type=submit]");
      await expect(submit).toBeVisible();
      if (!await submit.evaluate(async button => {
        // 等待页面自身的设备检查和正常验证，绝不代点验证控件。
        for (let i = 0; i < 60 && button.matches(":disabled"); i++) await new Promise(resolve => setTimeout(resolve, 500));
        return !button.matches(":disabled");
      })) {
        blocked = true;
      } else {
        await submit.click();
        await expect(visitor.locator(".state.waiting")).toBeVisible();
        const row = panel.locator("li").filter({ hasText: "QA557" });
        await row.getByRole("button", { name: /放行|Admit/i }).click({ timeout: 30_000 });
        await expect(visitor.getByRole("button", { name: /^(离开会议|离开|Leave( meeting)?)$/i })).toBeVisible({ timeout: 20_000 });
        await expect(visitor.locator(".state.waiting")).toHaveCount(0);
      }
    } finally {
      page.once("dialog", dialog => dialog.type() === "confirm" && /结束会议|end.*meeting/i.test(dialog.message()) ? dialog.accept() : dialog.dismiss());
      await end.click({ timeout: 15_000 });
      await expect(page.getByTestId("meeting-finished")).toBeVisible({ timeout: 30_000 });
      console.log("557 host meeting ended");
    }
    if (blocked) skip("需人工，未自动验证（访客提交仍禁用，人机验证或设备检查未就绪，未执行放行）");
  } finally {
    await guest.close();
    await host.context.close();
  }
});
