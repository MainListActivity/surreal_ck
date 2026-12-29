import { expect, test } from "@playwright/test";

// Existing VO04 component harness supplies a synthetic openRuntime outcome.
// Real OfficeScreen DOM and browser actions, not a real database/subscription test.
for (const language of ["zh", "en"] as const) {
  test(`ordinary office initial open failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    const text = language === "zh" ? {
      error: "办公室数据加载失败", empty: "还没有虚拟员工。", activity: "办公室还没有活动。", retry: /^(?:重试|刷新)$/u,
    } : {
      error: "Could not load office data", empty: "No virtual employees", activity: "No office activity yet.", retry: /^(?:Retry|Refresh)$/u,
    };
    try {
      const office = page.locator(".office-screen");
      await page.goto("/e2e/office-ui.html?case=error&admin=0");
      const error = office.locator(".state.error");
      await expect(error).toContainText(text.error);
      const pageText = await error.innerText();
      const retryAvailable = await office.getByRole("button", { name: text.retry }).count() > 0;
      const file = info.outputPath("office-open-failed-" + language + ".png");
      try {
        await page.screenshot({ path: file, animations: "disabled", mask: [page.locator("input[type=password],input[type=email]")] });
        await info.attach("office-open-failed-" + language, { path: file, contentType: "image/png" });
      } catch { /* exact DOM observations remain available */ }
      await page.goto("/e2e/office-ui.html?case=loaded&admin=0");
      await expect(office.locator(".office-goal")).toHaveText("完成年度债权申报");
      await expect(office.locator(".activity-card").first()).toBeVisible();
      await expect(error).toHaveCount(0);
      const populated = await office.locator(".office-goal").innerText();
      await page.goto("/e2e/office-ui.html?case=empty&admin=0");
      await expect(office).toContainText(text.empty);
      await expect(office).toContainText(text.activity);
      await expect(error).toHaveCount(0);
      const observation = { scenario: "office-initial-open", language, result: retryAvailable ? "NOT_REPRODUCED" : "REPRODUCED",
        pageText, retryAvailable, populated, confirmedEmpty: text.empty,
        fixture: "existing VO04 mock openRuntime; actual browser display, not live registration" };
      console.log("SECONDARY_READ_WITNESS " + JSON.stringify(observation));
      await info.attach("office-open-" + language, { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
    } catch (cause) {
      const message = cause instanceof Error ? cause.name + ": " + cause.message.split("\n")[0] : "Unknown fixture error";
      const observation = { scenario: "office-initial-open", language, result: "INVALID",
        reason: message.replace(/https?:\/\/\S+/gu, "[url]").replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "[redacted]").slice(0, 200) };
      console.log("SECONDARY_READ_WITNESS " + JSON.stringify(observation));
      await info.attach("office-open-" + language, { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
    }
  });
}
