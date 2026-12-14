import { expect, test } from "@playwright/test";

const hour = 3_600_000;
const paths = {
  settings: ["/api/workspaces/example/quota", "/api/workspaces/example/pro-trial", "/api/workspaces/example/transcription-usage"],
  billing: ["/api/billing-accounts/example/quota"],
  delivery: ["/api/delivery/orders/example"],
};

for (const screen of ["settings", "billing", "delivery"] as const) {
  test(`idle HTTP budget: ${screen}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
    await page.addInitScript(() => {
      const requests: string[] = [];
      Object.assign(window, { requests });
      const realFetch = window.fetch;
      window.fetch = async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
        if (!path.startsWith("/api/")) return realFetch(input, init);
        requests.push(path);
        if (path.endsWith("/notifications")) return Response.json({ notifications: [] });
        if (path.endsWith("/product-entitlement")) return new Response(null, { status: 403 });
        if (path.endsWith("/pro-trial")) return Response.json({ state: "inactive" });
        if (path.endsWith("/transcription-usage")) return Response.json({ usage: null });
        if (path.startsWith("/api/billing-accounts/")) return Response.json({
          billing_account: { name: "test", account_key: "example" }, workspaces: [], observed_at: new Date().toISOString(),
        });
        if (path.startsWith("/api/delivery/")) return Response.json({ state: "deploying" });
        return Response.json({ view: "participant" });
      };
    });
    const take = () => page.evaluate(() => (window as unknown as Window & { requests: string[] }).requests.splice(0));
    const visibility = (state: DocumentVisibilityState) => page.evaluate(value => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    await page.goto("/e2e/idle-budget.html?" + screen);
    await expect(page.locator("main[data-mounted]")).toHaveCount(1);
    await page.clock.runFor(1_000);
    expect(await take()).toEqual(expect.arrayContaining(paths[screen]));
    for (let i = 0; i < 60; i++) await page.clock.runFor(hour / 60);
    const calls = await take();
    expect(calls.length).toBeLessThanOrEqual(60);
    expect(calls.length).toBe(screen === "settings" ? 36 : screen === "billing" ? 12 : 22);
    expect(new Set(calls)).toEqual(new Set(paths[screen]));
    await visibility("hidden");
    for (let i = 0; i < 60; i++) await page.clock.runFor(hour / 60);
    expect(await take()).toEqual([]);
    await visibility("visible");
    await page.clock.runFor(100);
    expect((await take()).sort()).toEqual([...paths[screen]].sort());
    expect(errors).toEqual([]);
  });
}
