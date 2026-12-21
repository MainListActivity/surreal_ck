import { expect, test } from "@playwright/test";
const base = "http://127.0.0.1:18778";

test("full document: verified entry before mount, delayed list cannot close panel or select another ticket; repeat after remount and reload", async ({ page }) => {
  const pulse = (name:string) => page.evaluate(event => { window.dispatchEvent(new Event(event)); }, name);
  const current = page.locator(".workspace-row[aria-current=true]");
  for (const visit of ["first","reload"]) {
    if (visit === "first") await page.goto(base + "/w/alpha"); else await page.reload();
    await expect(page.locator("body")).toHaveAttribute("data-handshake","waiting");
    await expect(page.locator(".workspace-switcher-panel")).toHaveCount(0);
    await pulse("authenticate");
    await expect(page.locator(".workspace-switcher-panel")).toHaveCount(1);
    expect(await page.locator("body").getAttribute("data-list")).toBeNull();
    await page.getByRole("button",{name:"toggle panel"}).click();
    await expect(page.locator("body")).toHaveAttribute("data-list","waiting");
    await expect(page.locator(".workspace-switcher-panel")).toHaveClass(/open/);
    await pulse("ticket-beta");
    await pulse("finish-list");
    await expect(current).toHaveText(/ALPHA/);
    await expect(page.locator(".workspace-switcher-panel")).toHaveClass(/open/);
    await page.getByRole("button",{name:"toggle panel"}).click();
    await expect(page.locator(".workspace-switcher-panel")).not.toHaveClass(/open/);
    await page.getByRole("button",{name:"toggle panel"}).click();
    await expect(current).toHaveText(/ALPHA/);
    const connection = page.locator(".workspace-switcher-panel .conn");
    await pulse("fixture-reconnecting");
    await expect(connection).toHaveAttribute("data-state","closing");
    await expect(current).toHaveText(/ALPHA/);
    await pulse("fixture-connected");
    await expect(connection).toHaveAttribute("data-state","open");
    await expect(current).toHaveText(/ALPHA/);
    await pulse("fixture-reconnecting");
    await pulse("fixture-disconnected");
    await expect(connection).toHaveAttribute("data-state","closed");
    await expect(current).toHaveCount(0);
    // A new route causes real App connecting -> unmount -> ready -> remount.
    const first = await page.locator(".workspace-switcher-panel").elementHandle();
    await page.evaluate(() => { history.pushState({}, "", "/w/beta"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await expect.poll(() => first!.evaluate(el => el.isConnected)).toBe(false);
    await page.getByRole("button",{name:"toggle panel"}).click();
    await expect(current).toHaveText(/BETA/);
    const second = await page.locator(".workspace-switcher-panel").elementHandle();
    await page.evaluate(() => { history.pushState({}, "", "/w/alpha"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await expect.poll(() => second!.evaluate(el => el.isConnected)).toBe(false);
    await page.getByRole("button",{name:"toggle panel"}).click();
    await expect(current).toHaveText(/ALPHA/);
  }
});

for (const mode of ["single", "failure", "empty"]) {
  test(`switcher distinguishes hidden, pending and ${mode} membership list`, async ({ page }) => {
    await page.goto(base + "/w/alpha");
    const panel = page.locator(".workspace-switcher-panel");
    const toggle = page.getByRole("button", { name: "toggle panel" });
    await expect(page.locator("body")).toHaveAttribute("data-handshake", "waiting");
    await page.evaluate(() => window.dispatchEvent(new Event("authenticate")));
    await expect(panel).toHaveCount(1);
    if (mode === "empty") await expect(page.getByRole("region").and(panel)).toHaveCount(0, { timeout: 2000 });
    await page.evaluate(value => { document.body.dataset.listMode = value; }, mode);
    await toggle.click();
    await expect(page.locator("body")).toHaveAttribute("data-list", "waiting");
    await expect(panel.locator(".empty")).toHaveCount(0, { timeout: 1500 });
    await expect(panel.getByRole("status")).toHaveText(/Loading workspaces|正在加载工作区/);
    await page.evaluate(() => window.dispatchEvent(new Event("finish-list")));
    if (mode === "failure") {
      await expect(panel.getByRole("alert")).toBeVisible();
      await expect(panel.locator(".empty")).toHaveCount(0, { timeout: 1500 });
      await toggle.click();
      await toggle.click();
      await expect(panel.locator(".workspace-row")).toHaveCount(2);
      await expect(panel.getByRole("alert")).toHaveCount(0);
    } else if (mode === "single") {
      await expect(panel.locator(".workspace-row")).toHaveCount(1);
      await expect(panel.locator("[aria-current=true]")).toContainText("ALPHA");
    } else {
      await expect(panel.locator(".empty")).toBeVisible();
    }
    await expect(panel.getByRole("status")).toHaveCount(0);
  });
}
