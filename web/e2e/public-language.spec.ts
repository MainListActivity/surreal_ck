import { expect, test } from "@playwright/test";

for (const entry of ["guest", "roster"]) {
  test(`公开会议 ${entry} 不等工作区英文包即可读出语言切换器`, async ({ page }) => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/assets/workspace.en-*.js", async route => {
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
      await picker.focus();
      await picker.selectOption("zh");
      await expect(picker).toHaveAccessibleName("语言");
      await expect(page.locator("main")).toHaveAttribute("lang", "zh-CN");
      await expect(page).toHaveURL(/lang=zh/u);
      await page.keyboard.press("e");
      await expect(picker).toHaveAccessibleName("Language");
      await expect(page).toHaveURL(/lang=en/u);
      await expect(picker).toBeFocused();
    } finally {
      release();
    }
  });
}
