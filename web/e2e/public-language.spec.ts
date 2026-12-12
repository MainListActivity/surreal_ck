import { expect, test } from "@playwright/test";

for (const entry of ["guest", "roster"]) {
  test(`公开会议 ${entry} 不等工作区和外壳英文包即可读出切换器和客服`, async ({ page }) => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/assets/{workspace,shell}.en-*.js", async route => {
      await pending;
      await route.continue();
    });
    await page.route("**/api/meeting/**", route => route.fulfill({ status: 401, json: {} }));
    try {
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
    } finally {
      release();
    }
  });
}
