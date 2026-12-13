import { expect, test } from "@playwright/test";

for (const entry of ["guest", "roster"]) {
  test(`公开会议 ${entry} 首次进入即可读出切换器和客服`, async ({ page }) => {
    await page.route("**/api/meeting/**", route => route.fulfill({ status: 401, json: {} }));
    await page.goto(`/meeting/${entry}?lang=en`, { waitUntil: "domcontentloaded" });
    const picker = page.getByRole("main").getByRole("combobox");
    await expect(page.locator("main")).toHaveAttribute("lang", "en-US");
    await expect(picker).toHaveAccessibleName("Language");
    await expect(picker).toHaveValue("en");
    const support = page.locator(".launcher");
    await expect(support).toHaveAccessibleName("Jiji Support");
    await support.click();
    await expect(page.getByRole("dialog", { name: "Jiji Support" })).toBeVisible();
    await page.getByRole("button", { name: "Close Jiji Support" }).click();
    await picker.focus();
    await picker.selectOption("zh");
    await expect(picker).toHaveAccessibleName("语言");
    await expect(page.locator("main")).toHaveAttribute("lang", "zh-CN");
    await expect(page).toHaveURL(/lang=zh/u);
    await expect(support).toHaveAccessibleName("吉吉客服");
    await page.keyboard.press("e");
    await expect(picker).toHaveAccessibleName("Language");
    await expect(page).toHaveURL(/lang=en/u);
    await expect(picker).toBeFocused();
    await expect(support).toHaveAccessibleName("Jiji Support");
  });
}

test("慢网下英文首屏从等待到词典就绪都没有中文帧", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "en", url: baseURL! }]);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  // Delay the actual JS graph, including the English catalog, without mocking assets.
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false, latency: 250, downloadThroughput: 12_000, uploadThroughput: 100_000,
  });
  await page.addInitScript(() => {
    const check = () => {
      // innerText includes unselected options (e.g. the Chinese language name).
      const nodes = document.createTreeWalker(document.body ?? document, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
        if (!/\p{Script=Han}/u.test(node.textContent ?? "")) continue;
        range.selectNodeContents(node);
        if (range.getClientRects().length) document.documentElement.dataset.flash = "true";
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
  await page.goto("/auth/login?signedOut=1", { waitUntil: "commit" });
  await expect(page.locator("#boot .slow")).toBeVisible({ timeout: 12_000 });
  await expect(page.locator("#app h1")).toContainText(/signed out/i, { timeout: 15_000 });
  await expect(page.locator("html")).not.toHaveAttribute("data-flash", "true");
});
