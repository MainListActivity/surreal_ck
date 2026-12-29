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
async function fixtures(page: Page, base: string) {
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    const path = url.pathname;
    if (!path.startsWith("/api/")) return route.continue();
    if (path.endsWith("/checkout")) {
      if (route.request().method() === "POST") {
        return route.fulfill({ status: 403, json: { error: { code: "paddle-checkout-email-unverified" } } });
      }
      return route.fulfill({ json: { available: true, plans: ["team_usd_monthly", "business_usd_annual"], seatLimit: 3 } });
    }
    if (path.endsWith("/product-entitlement")) return route.fulfill({ json: {
      ai: { ledger: "ok", consumableAllowance: 100 },
      baseSource: { kind: "trial", planName: "Pro 试用", planNameEn: "Pro trial", planKey: "pro_trial_v1" },
    } });
    if (path.endsWith("/billing")) return route.fulfill({ json: {
      subscription: { seats: 3, status: "active", planCode: "pro" }, transactions: [], canManageSubscription: true,
    } });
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
        if (screen === "admin" && width === 375) {
          let requests = 0;
          await page.route("**/members/pending/resend-activation", route => {
            expect(route.request().method()).toBe("POST");
            requests++;
            if (requests > 2) return route.fulfill({ status: 200, json: { accepted: false, code: "member-mail-unavailable" } });
            return route.fulfill({ status: 202, json: { accepted: true } });
          });
          const resend = page.getByRole("button", { name: lang === "zh" ? "重发激活邮件" : "Resend activation" });
          await expect(resend).toHaveCount(1);
          for (const size of [360, 390]) {
            await page.setViewportSize({ width: size, height: 800 });
            await resend.tap();
            await expect(page.locator(".action-msg.ok")).toContainText(lang === "zh" ? "最新链接" : "latest link");
            await layout(page, ".member-list");
          }
          await resend.tap();
          await expect(page.locator(".action-msg.error")).toContainText(lang === "zh" ? "邮件暂不可用，请管理员复制激活链接" : "copy the activation link");
          await expect(page.locator(".action-msg.ok")).toHaveCount(0);
          expect(requests).toBe(3);
        }
        if (screen === "billing") {
          for (const size of [360, 390]) {
            await page.setViewportSize({ width: size, height: 800 });
            const values = page.locator("section.summary > div > span + strong");
            await expect(values).toHaveCount(2);
            for (const value of await values.all()) {
              expect(await value.evaluate(el => el.getBoundingClientRect().top >= el.previousElementSibling!.getBoundingClientRect().bottom)).toBe(true);
            }
          }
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
          for (const size of [360, 390]) {
            await page.setViewportSize({ width: size, height: 800 });
            await grid.evaluate(el => { el.scrollTop = el.scrollHeight; el.scrollLeft = el.scrollWidth; });
            await expect(page.locator(".footer-add-label")).toBeInViewport({ ratio: 1, timeout: 2000 });
          }
          const toggle = page.getByRole("button", { name: lang === "zh" ? "固定首列" : "Freeze first column", exact: true });
          for (const size of [360, 390]) {
            await page.setViewportSize({ width: size, height: 800 });
            await grid.evaluate(el => { el.scrollTop = 0; el.scrollLeft = 0; });
            await toggle.tap();
            const first = grid.locator(".colPinStart .rgCell").first();
            await expect(first).toContainText("Column 0 / 0");
            await grid.evaluate(el => { el.scrollLeft = el.scrollWidth; });
            await expect(grid.locator(".colPinStart .rgHeaderCell")).toBeInViewport({ ratio: 1 });
            await expect(first).toBeInViewport({ ratio: 1 });
            await first.tap({ trial: true });
            const last = grid.locator(".rgCol .rgHeaderCell").last();
            await expect.poll(async () => (await last.boundingBox())!.x - (await first.boundingBox())!.x - (await first.boundingBox())!.width).toBeGreaterThanOrEqual(-1);
            await last.tap({ trial: true });
            await page.locator(".freeze-bar button").last().tap({ trial: true });
            await page.locator(".freeze-bar button[aria-pressed]").tap();
            await expect(grid.locator(".colPinStart .rgCell")).toHaveCount(0);
          }
          await page.setViewportSize({ width, height: width === 375 ? 812 : 1024 });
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

test("纯日期格式预览取消、失败、重新确认均不误提交", async ({ page, context, baseURL }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await context.addCookies([{ name: "mp_lang", value: "zh", url: baseURL! }]);
  await fixtures(page, baseURL!);
  await page.goto("/e2e/mobile.html?calendar-preview");
  const modal = page.locator(".field-modal");
  await expect(modal).toBeVisible();
  await modal.getByRole("button", { name: "日期显示格式" }).click();
  await page.getByRole("option", { name: "纯日期: 2024-01-31 (YYYY-MM-DD)", exact: true }).click();
  await modal.getByRole("button", { name: "保存字段" }).click();
  await expect(modal.getByRole("region", { name: "纯日期格式转换预览" })).toBeVisible();
  await expect(modal.getByText("全部记录 3 · 规范纯日期 1 · 待核对 1 · 空值 1")).toBeVisible();
  await expect(modal.getByText("[待核对] 2026-12-24T16:00:00.000000001Z", { exact: true })).toBeVisible();
  await expect(page.locator("#app")).toHaveAttribute("data-calendar-writes", "0");
  await modal.getByRole("button", { name: "返回字段设置" }).click();
  await expect(modal.getByRole("region", { name: "纯日期格式转换预览" })).toHaveCount(0);
  await expect(page.locator("#app")).toHaveAttribute("data-calendar-writes", "0");
  await modal.getByRole("button", { name: "保存字段" }).click();
  await page.locator("#app").evaluate(el => { (el as HTMLElement).dataset.calendarFail = "true"; });
  await modal.getByRole("button", { name: "确认，仅改显示格式" }).click();
  await expect(modal.getByText("未能确认格式修改，请重新打开字段设置核对当前格式，再重新预览。")).toBeVisible();
  await expect(page.locator("#app")).toHaveAttribute("data-calendar-writes", "0");
  await modal.getByRole("button", { name: "保存字段" }).click();
  await page.locator("#app").evaluate(el => { (el as HTMLElement).dataset.calendarFail = "false"; });
  await modal.getByRole("button", { name: "确认，仅改显示格式" }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator("#app")).toHaveAttribute("data-calendar-writes", "1");
  expect(errors).toEqual([]);
});

test("workspace language is directly available on desktop and mobile and survives reload", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "en", url: baseURL! }]);
  await fixtures(page, baseURL!);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/e2e/mobile.html?home");
  const desktop = page.locator(".sidebar-language select");
  await expect(desktop).toBeVisible();
  await desktop.selectOption("zh");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await page.reload();
  await expect(desktop).toHaveValue("zh");
  await page.setViewportSize({ width: 375, height: 812 });
  const mobile = page.locator(".mobile-language select");
  await expect(mobile).toBeVisible();
  await mobile.selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.reload();
  await expect(mobile).toHaveValue("en");
});

for (const lang of ["zh", "en"] as const) {
  test(`billing highlights three business limits without internal names (${lang})`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: lang, url: baseURL! }]);
    await fixtures(page, baseURL!);
    const rule = (key: string, used: number, limit: number) => ({
      key, resource: key === "entity-tables" ? "table" : key.startsWith("entity-fields") ? "field" : "record",
      label: `internal ${key}`, selector: { kind: "regex", description: "internal pattern" },
      usage: { kind: "finite", used, limit, remaining: Math.max(0, limit - used), over_by: 0,
        utilization_percent: used / limit * 100, at_limit: used === limit, over_limit: used > limit },
    });
    const resources = [rule("entity-tables", 2, 20), rule("entity-fields:ent_private_a", 5, 10),
      rule("entity-fields:ent_private_b", 8, 8), rule("entity-records:ent_private_a", 70, 100),
      ...Array.from({ length: 242 }, (_, i) => rule(`fallback-record:internal_${i}`, 0, 10))];
    await page.route(/\/api\/workspaces\/fixture\/quota(?:\?.*)?$/, route => route.fulfill({ json: {
      view: "workspace_admin", applied: { plan_name: "Trial", plan_key: "trial", plan_revision: 1, entitlement_revision: 1 },
      desired: null, billing_account: null, resources, stale: false, usage_trusted: true,
      statuses: { capacity: "at_limit", compliance: "compliant", sync: "in_sync", service_mode: "standard", ledger: "ready" },
      observed_at: "2026-12-25T00:00:00Z", cache_age_ms: 0,
    } }));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/e2e/mobile.html?billing");
    const quota = page.locator(".quota-section");
    const applied = lang === "zh" ? "试用资源规则" : "Trial resource rules";
    const labels = lang === "zh" ? ["业务表数", "单表字段数", "单表记录数"] : ["Business tables", "Fields per table", "Records per table"];
    await expect(quota.getByText(applied, { exact: true })).toBeVisible();
    const cards = quota.locator(".resource-card");
    await expect(cards).toHaveCount(3);
    for (const label of labels) await expect(cards.getByText(label, { exact: true })).toBeVisible();
    await expect(cards.nth(1).locator(".resource-count")).toHaveText(/8\s*\/\s*8/);
    await expect(quota).not.toContainText(/internal_|ent_private_|246|internal pattern/);
    await expect(quota.getByText(lang === "zh" ? "已用满" : "At the limit", { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(1)).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
