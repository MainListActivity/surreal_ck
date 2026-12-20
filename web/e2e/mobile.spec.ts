import { expect, test, type Page } from "@playwright/test";

const screens = {
  home: ".invite-btn",
  admin: ".checkout .primary-btn",
  billing: ".billing-screen .secondary-btn",
  account: ".table-row",
  meeting: ".lobby input",
  discover: ".discover textarea",
  editor: "revo-grid .grid-add-field-header",
};

// Exercise the real screens without external requests or a database.
async function fixtures(page: Page, base: string, periodEndScheduleStatus = 200) {
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    const path = url.pathname;
    if (!path.startsWith("/api/")) return route.continue();
    if (path.endsWith("/checkout")) {
      if (route.request().method() === "POST") {
        return route.fulfill({ status: 403, json: { error: { code: "paddle-checkout-email-unverified" } } });
      }
      return route.fulfill({ json: { available: true, seatLimit: 3 } });
    }
    if (path.endsWith("/billing")) return route.fulfill({ json: {
      subscription: { seats: 3, status: "active", planCode: "business_usd_monthly",
        currentPeriodEnd: "2027-01-20T07:07:00.000Z", nextBilledAt: "2027-01-20T07:07:00.000Z",
        currentPeriodStart: "2026-12-20T07:07:00.000Z", scheduledCancellation: false },
      transactions: [], canManageSubscription: true, canScheduleSandboxPeriodEndChange: true,
    } });
    if (path.endsWith("/sandbox-change")) return route.fulfill({ json: { state: null, activePlan: "business_usd_monthly", seats: 3 } });
    if (path.endsWith("/sandbox-change/period-end")) {
      if (route.request().method() === "GET") return route.fulfill({ json: {
        state: null, inFlight: false, targetPlan: null, targetSeats: null, effectiveAt: null, executeAt: null,
        cancelDeadlineAt: null, effectiveProjectionAt: null, providerAppliedAt: null, cancelable: false,
      } });
      if (route.request().method() === "DELETE") return route.fulfill({ json: { state: "canceled" } });
    }
    if (path.endsWith("/sandbox-change/period-end/schedule")) {
      if (periodEndScheduleStatus !== 200) return route.fulfill({ status: periodEndScheduleStatus, json: { error: { code: "paddle-change-seats-in-use" } } });
      return route.fulfill({ json: { state: "pending", effectiveAt: "2027-01-20T07:07:00.000Z",
        executeAt: "2027-01-20T05:07:00.000Z", cancelDeadlineAt: "2027-01-20T06:32:00.000Z",
        planCode: "team_usd_monthly", seats: 3 } });
    }
    if (path.endsWith("/transcription-usage")) return route.fulfill({ json: { usage: null } });
    if (path.endsWith("/pro-trial")) return route.fulfill({ json: { state: "inactive" } });
    if (path.startsWith("/api/quota") || path.startsWith("/api/workspaces/fixture/quota")) return route.fulfill({ json: { view: "participant", notifications: [] } });
    if (path.startsWith("/api/billing-accounts/")) return route.fulfill({ json: {
      billing_account: { name: "Example", account_key: "example" }, observed_at: "2026-12-13T11:00:00Z",
      workspaces: [{
        workspace: { id: "abc", slug: "demo", name: "Demo" },
        utilization: { capacity: "normal", usage_trusted: true, highest_percent: null, stale: false },
        statuses: { sync: "in_sync" },
      }],
    } });
    return route.fulfill({ status: 404, json: {} });
  });
}

async function layout(page: Page, root = "body") {
  const problems = await page.locator(root).evaluate(container => {
    const issues: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth) issues.push("document scroll");
    for (const el of container.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], summary")) {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(el).visibility === "hidden") continue;
      const label = el.getAttribute("aria-label") || el.title || el.innerText.slice(0, 25) || el.tagName;
      const target = el.closest(".switch-row")?.getBoundingClientRect() ?? rect;
      if (target.width < 40 || target.height < 40) issues.push(label + ": small target");
      if (!el.closest(".grid-wrap, .toolbar") && (rect.left < -1 || rect.right > innerWidth + 1)) issues.push(label + ": outside");
      if (el.matches("button, a, summary") && el.scrollWidth > el.clientWidth + 2 && el.innerText.trim()) issues.push(label + ": clipped");
    }
    return issues;
  });
  expect.soft(problems).toEqual([]);
}

for (const lang of ["en", "zh"]) for (const width of [375, 768]) {
  test.describe(`${lang} ${width}`, () => {
    test.use({ viewport: { width, height: width === 375 ? 812 : 1024 } });
    for (const [screen, ready] of Object.entries(screens)) {
      test(screen, async ({ page, context, baseURL }) => {
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await context.addCookies([{ name: "mp_lang", value: lang, url: baseURL! }]);
        await fixtures(page, baseURL!);
        await page.goto("/e2e/mobile.html?" + screen);
        await expect(page.locator(ready).first()).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        await layout(page);
        if (screen !== "discover" && screen !== "account") {
          const launcher = await page.locator(".ai-launcher").boundingBox();
          const main = await page.locator(".app-main").boundingBox();
          expect(launcher!.y).toBeGreaterThanOrEqual(main!.y + main!.height);
        }
        if (screen === "home") {
          for (const button of await page.locator(".mobile-bar button").all()) {
            await button.tap();
            await expect(button).toHaveAttribute("aria-expanded", "true");
            await layout(page);
            await button.tap();
          }
          await page.locator(ready).tap();
          await expect(page.locator(".dialog")).toBeInViewport({ ratio: 1 });
          await layout(page, ".dialog");
          await page.locator(".dialog .icon-btn").tap();
        } else if (screen === "admin") {
          await page.locator(ready).tap();
          await expect(page.locator(".checkout [role=alert]")).toBeVisible();
          await layout(page);
          await page.locator(".invite-form input[type=email]").tap();
          await page.locator(".member-row select").first().tap({ trial: true });
        } else if (screen === "editor") {
          const grid = page.locator(".grid-wrap");
          const rect = (await grid.boundingBox())!;
          const client = await context.newCDPSession(page);
          const y = Math.round(rect.y + 135);
          for (let i = 0; i <= 8; i++) {
            await client.send("Input.dispatchTouchEvent", {
              type: i ? "touchMove" : "touchStart", touchPoints: [{ x: width - 30 - i * 24, y }],
            });
          }
          await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await expect.poll(() => grid.evaluate(el => el.scrollLeft)).toBeGreaterThan(30);
          await page.locator(ready).scrollIntoViewIfNeeded();
          await expect(page.locator(ready)).toBeInViewport();
          await expect.poll(() => page.locator(ready).evaluate(el => el.parentElement!.clientWidth)).toBeGreaterThanOrEqual(40);
          await page.locator('[data-editor-tool="fields"]').tap();
          await expect(page.locator(".tool-overlay")).toBeInViewport({ ratio: 1 });
          await layout(page, ".tool-overlay");
          await page.locator(".field-manager .add-row").tap({ trial: true });
          await page.locator(".field-manager .more").first().tap();
          await page.locator(".field-manager .row-menu-item").first().tap();
          await expect(page.locator(".field-modal")).toBeInViewport({ ratio: 1 });
          await layout(page, ".field-modal");
          await page.locator(".field-modal .secondary-btn").tap();
        } else {
          await page.locator(ready).first().tap({ trial: true });
        }
        expect(errors).toEqual([]);
      });
    }
  });
}


test("meeting lobby lazily loads roster administration for admins only", async ({ page, context, baseURL }) => {
  test.setTimeout(45_000);
  const base = baseURL!;
  await context.addCookies([
    { name: "mp_lang", value: "en", url: base },
    { name: "fixture_roster_role", value: "admin", url: base },
  ]);
  await page.addInitScript(() => {
    sessionStorage.setItem("oidc.access_token", "local-roster-browser-fixture");
    sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 3600));
  });
  let listRequests = 0;
  let moduleRequests = 0;
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await fixtures(page, base);
  await page.route("**/api/workspaces/fixture/roster-meetings", route => {
    expect(route.request().method()).toBe("GET");
    listRequests++;
    return route.fulfill({ json: { meetings: [] } });
  });
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => /^\/assets\/RosterMeetingAdmin-[A-Za-z0-9_-]+\.js$/u.test(url.pathname), async route => {
    moduleRequests++;
    await held;
    return route.continue();
  });

  const lobby = page.locator(screens.meeting).first();
  const entry = page.getByTestId("meeting-roster-admin");
  const pending = page.getByTestId("roster-loading");
  const panel = page.locator(".roster-admin");
  const back = { name: "Back to meetings", exact: true } as const;
  try {
    await page.goto("/e2e/mobile.html?meeting");
    // Keep the lobby readiness assertion the same as the mobile layout matrix.
    await expect(lobby).toBeVisible();
    await expect(entry).toBeEnabled();
    expect(moduleRequests).toBe(0);

    await entry.click();
    await expect(pending).toBeVisible();
    await expect.poll(() => moduleRequests).toBe(1);
    await pending.getByRole("button", back).click();
    await expect(lobby).toBeVisible();
    await expect(panel).toHaveCount(0);

    release();
    await entry.click();
    // This is the eventually available optional admin panel, not the cold lobby timing gate.
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => listRequests).toBeGreaterThanOrEqual(2);
    await panel.getByRole("button", back).click();
    await expect(lobby).toBeVisible();

    await entry.click();
    await expect(panel).toBeVisible();
    await expect.poll(() => listRequests).toBeGreaterThanOrEqual(3);
    await panel.getByRole("button", back).click();
    await expect(lobby).toBeVisible();

    const beforeParticipant = { listRequests, moduleRequests };
    await context.addCookies([{ name: "fixture_roster_role", value: "participant", url: base }]);
    await page.goto("/e2e/mobile.html?meeting");
    await expect(lobby).toBeVisible();
    await expect(entry).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    expect({ listRequests, moduleRequests }).toEqual(beforeParticipant);
    expect(pageErrors).toEqual([]);
  } finally {
    release();
  }
});


test.describe("Paddle sandbox period-end UI evidence", () => {
  for (const width of [375, 1440]) {
    test(`confirm and schedule at ${width}px`, async ({ page, context, baseURL }, testInfo) => {
      const base = baseURL!;
      await context.addCookies([{ name: "mp_lang", value: "zh", url: base }]);
      await fixtures(page, base);
      await page.setViewportSize({ width, height: width === 375 ? 812 : 1000 });
      await page.goto("/e2e/mobile.html?billing");
      await expect(page.locator(".billing-screen")).toBeVisible();
      await page.getByRole("button", { name: "变更沙盒订阅" }).click();
      await expect(page.getByRole("button", { name: "预约降到 Team" })).toBeVisible();
      await page.getByRole("button", { name: "预约降到 Team" }).click();
      await expect(page.getByText("请确认这次期末变更。确认后才会写入预约记录。")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`period-end-${width}-confirm.png`), fullPage: true });
      await page.getByRole("button", { name: "确认预约" }).click();
      await expect(page.getByText("已预约，等待执行")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`period-end-${width}-pending.png`), fullPage: true });
    });
  }

  test("known 409 and unknown submission expose explicit recovery", async ({ page, context, baseURL }, testInfo) => {
    const base = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: "zh", url: base }]);
    await fixtures(page, base, 409);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/e2e/mobile.html?billing");
    await page.getByRole("button", { name: "变更沙盒订阅" }).click();
    await page.getByRole("button", { name: "预约减席" }).click();
    await page.getByRole("button", { name: "确认预约" }).click();
    await expect(page.getByText("目标席位数不能低于当前有效成员数。")).toBeVisible();
    await expect(page.getByRole("button", { name: "重新读取状态" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("period-end-409.png"), fullPage: true });
  });
});