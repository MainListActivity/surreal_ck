import { expect, test } from "@playwright/test";

const screens = {
  home: "Blank workbook",
  editor: "Manage fields",
  profile: "Display name",
  content: "Search authorized content",
  reader: "Save a reference card",
  console: "SQL console",
  billing: "Workspace allocations",
  settings: "Plan & usage",
  delivery: "Deploying",
};

for (const [screen, ready] of Object.entries(screens)) {
  test(`English UI contains no CJK: ${screen}`, async ({ page, context, baseURL }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await context.addCookies([{ name: "mp_lang", value: "en", url: baseURL! }]);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/product-entitlement")) return route.fulfill({ status: 403, body: "" });
      if (path.endsWith("/pro-trial")) return route.fulfill({ json: { state: "inactive" } });
      if (path.endsWith("/transcription-usage")) return route.fulfill({ json: { usage: null } });
      if (path.startsWith("/api/delivery/")) return route.fulfill({ json: { state: "deploying" } });
      if (path.startsWith("/api/billing-accounts/")) return route.fulfill({ json: {
        billing_account: { name: "Example", account_key: "example" },
        observed_at: "2026-12-13T11:00:00Z",
        workspaces: [{
          workspace: { id: "abc", slug: "demo", name: "Demo" },
          utilization: { capacity: "normal", usage_trusted: true, highest_percent: null, stale: false },
          statuses: { sync: "in_sync" },
        }],
      } });
      return route.fulfill({ json: { view: "participant" } });
    });
    await page.goto("/e2e/en-sweep.html?" + screen);
    await expect(page.getByText(ready, { exact: true }).first()).toBeVisible();
    if (screen === "reader" || screen === "content") {
      await expect(page.locator("[data-source-text]").first()).toHaveText("测试内容 · 固定版本");
      if (screen === "reader") await expect(page.locator(".body p")).toHaveText("前言第一条 设备须定期检查。");
    }
    const hits = await page.locator("#screen").evaluate(root => {
      const strings: string[] = [];
      for (const el of [root, ...root.querySelectorAll("*")]) {
        if (!(el instanceof HTMLElement) || !el.getClientRects().length || getComputedStyle(el).visibility !== "visible") continue;
        for (const key of ["title", "aria-label", "placeholder", "alt"]) strings.push(el.getAttribute(key) ?? "");
        // Only source text nodes are exempt. Buttons, nearby labels and metadata are still checked.
        if (!el.hasAttribute("data-source-text")) {
          for (const node of el.childNodes) if (node.nodeType === Node.TEXT_NODE) strings.push(node.textContent ?? "");
        }
      }
      return strings.filter(text => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text));
    });
    expect(hits).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const language of ["zh", "en"] as const) {
  test(`discover ${language}: contact opens support without a purchase prompt or submission`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await page.addInitScript(() => {
      sessionStorage.setItem("oidc.access_token", "synthetic");
      sessionStorage.setItem("oidc.exp", String(Date.now() / 1000 + 3600));
    });
    const posted: string[] = [];
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() === "POST") posted.push(path);
      if (path === "/api/discover/overview") return route.fulfill({ json: {
        aggregates: { totalItems: 0, kinds: [], jurisdictions: [], collections: [], latestPublishedOn: null },
        examples: [],
      } });
      if (path === "/api/discover/evaluate") return route.fulfill({ json: {
        scope: { kinds: ["legislation"], jurisdictions: ["CN"], collectionKeys: ["fixture"], matchedCount: 1, totalListed: 0 },
        matchedItems: [], examples: [], coverage: "locked", coveredCollections: [], gapCollections: ["fixture"], retainedNote: "Fixture",
        suggestion: { kind: "plan", planKey: "lawyer_pro", planName: "Lawyer Pro", coversCollections: ["fixture"], purchaseAvailable: true },
        entry: { kind: "upgrade", planKey: "lawyer_pro" },
      } });
      return route.fulfill({ status: 404, body: "" });
    });
    await page.goto("/e2e/en-sweep.html?discover");
    const form = page.locator("form.ask");
    await form.locator("textarea").fill("Synthetic coverage question");
    await form.locator("button").click();
    const contact = page.getByRole("button", { name: language === "zh" ? "联系我们" : "Contact us", exact: true });
    await expect(contact).toBeVisible();
    await expect(page.locator(".coverage-card")).not.toContainText("Lawyer Pro");
    await expect(page.locator(".coverage-card")).not.toContainText(/申请升级|Request an upgrade/);
    await contact.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(posted).toEqual(["/api/discover/evaluate"]);
  });
}

test("business export: participant has no control, admin gets a named download and honest feedback", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "zh", url: baseURL! }]);
  await page.addInitScript(() => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const role = location.hash === "#participant" ? "participant" : "admin";
    const claims = btoa(JSON.stringify({ sub: "browser-fixture", iss: "https://o.example.test/t/ck",
      db: "ws_example", ac: role, exp })).replace(/=+$/u, "");
    sessionStorage.setItem("oidc.access_token", `fixture.${claims}.fixture`);
    sessionStorage.setItem("oidc.exp", String(exp));
    let chooser = 0;
    Object.defineProperty(window, "showSaveFilePicker", {
      value: async () => {
        if (++chooser === 1) throw new DOMException("Cancel", "AbortError");
        throw new DOMException("No file picker", "NotAllowedError");
      },
    });
  });
  const archive = new Uint8Array(3072);
  archive.set(new TextEncoder().encode("EXPORT_OK"), 1024);
  archive.set(new TextEncoder().encode("workspace-business-v1\n"), 1536);
  let requests = 0;
  await page.route("**/api/**", route => {
    if (!route.request().url().endsWith("/workspaces/example/business-export")) return route.fulfill({ status: 404, json: {} });
    if (++requests > 1) return route.fulfill({ status: 429, json: {} });
    return route.fulfill({ contentType: "application/x-tar", body: Buffer.from(archive) });
  });
  const button = page.getByRole("button", { name: "导出业务数据", exact: true });
  await page.goto("/e2e/en-sweep.html?checkout#participant");
  await expect(page.locator(".workspace-settings")).toBeVisible();
  await expect(button).toHaveCount(0);
  expect(requests).toBe(0);
  await page.goto("about:blank");
  await page.goto("/e2e/en-sweep.html?checkout#export");
  const section = page.locator(".settings-section").filter({ has: button });
  await expect(section).toContainText("返回后需重新导出");
  await button.click();
  await expect(section.getByRole("status")).toContainText("导出已取消");
  expect(requests).toBe(0);
  const download = page.waitForEvent("download");
  await button.click();
  expect((await download).suggestedFilename()).toBe("中文样例.tar");
  await expect(section.getByRole("status")).toContainText("已交给浏览器下载");
  expect(requests).toBe(1);
  await button.click();
  await expect(section.getByRole("status")).toHaveCount(0);
  await expect(section.getByRole("alert")).toContainText("1 分钟");
  expect(requests).toBe(2);
});

test("quota details stay open across locale changes and ignore ordinary failures", async ({ page }) => {
  await page.clock.install();
  await page.goto("/e2e/en-sweep.html?quota-toast");
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await click("en");
  await click("permission-denied");
  const toast = page.locator(".quota-toast");
  await expect(toast).toHaveCount(0);
  await click("quota-fields-exceeded");
  await expect(toast).toContainText("24 used, limit 24 (includes 2 system fields)");
  await click("View details");
  await page.clock.fastForward(16000);
  await expect(toast).toContainText("Removing rows");
  await click("zh");
  await expect(toast).toContainText("含 2 个系统字段");
  await click("收起详情");
  await click("查看详情");
  await expect(toast).toContainText("删除数据行不会腾出字段额度");
  await click("关闭提示");
  await expect(toast).toHaveCount(0);
});

for (const lang of ["en", "zh"]) {
  test("checkout verification keeps workspace and renews before retry: " + lang, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: lang, url: baseURL! }]);
    await page.addInitScript(() => {
      sessionStorage.setItem("oidc.access_token", "original");
      sessionStorage.setItem("oidc.exp", String(Date.now() / 1000 + 3600));
    });
    const posts: string[] = [];
    const selections: unknown[] = [];
    const transactionId = `txn_${"t".repeat(26)}`;
    const checkout = new URL(lang === "zh" ? "https://www.maplayer.top/zh/pricing/" : "https://www.maplayer.top/pricing/");
    checkout.searchParams.set("_ptxn", transactionId);
    checkout.hash = new URLSearchParams({ workspace_checkout_ref: "a".repeat(64), return_workspace: "example" }).toString();
    const resendUrl = `https://auth.example.test/email/verification/resend/ck?ui_locales=${lang === "en" ? "en-US" : "zh-CN"}`;
    const authRequests: string[] = [];
    await context.route(/https:\/\/(o|auth)\.example\.test\//u, route => {
      authRequests.push(route.request().url());
      return route.fulfill({ status: route.request().url() === resendUrl ? 200 : 404, body: "Resend" });
    });
    await page.route("**/api/**", async route => {
      const req = route.request();
      if (!req.url().endsWith("/workspaces/example/billing/checkout")) return route.fulfill({ status: 404, json: {} });
      if (req.method() === "GET") return route.fulfill({ json: { available: true, plans: ["team_usd_monthly"], seatLimit: 3 } });
      posts.push(req.headers().authorization ?? "");
      selections.push(req.postDataJSON());
      if (posts.length === 3) return route.fulfill({ status: 201, json: { transactionId, checkoutUrl: checkout.href } });
      const code = posts.length === 1 ? "workspace-admin-required" : "paddle-checkout-email-unverified";
      return route.fulfill({ status: 403, json: { error: { code, message: "Denied" } } });
    });
    const fakeProviderLanding = new URL(checkout.href);
    fakeProviderLanding.hash = "";
    await context.route("https://www.maplayer.top/**", route => route.request().url() === fakeProviderLanding.href
      ? route.fulfill({ body: "Fixture checkout" }) : route.abort());
    await page.goto("/e2e/en-sweep.html?checkout");
    const box = page.locator(".checkout");
    const start = box.locator(".primary-btn");
    await start.click();
    await expect(box).toContainText("Denied");
    await expect(box.locator(".ghost-btn")).toHaveCount(0);
    await start.click();
    await expect(box).toContainText(lang === "en" ? "Verify your email" : "结账前请先验证邮箱");
    const verifyLink = box.getByRole("link", { name: lang === "en" ? /Open email verification/ : /打开邮箱验证页/ });
    await expect(verifyLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(authRequests).toEqual([]);
    const popup = page.waitForEvent("popup");
    await verifyLink.click();
    const tab = await popup;
    await expect(tab).toHaveURL(resendUrl);
    expect(authRequests).toEqual([resendUrl]);
    expect(await tab.evaluate(() => ({ hasOpener: window.opener !== null, referrer: document.referrer })))
      .toEqual({ hasOpener: false, referrer: "" });
    await expect(page).toHaveURL(/en-sweep\.html\?checkout$/u);
    expect(await page.evaluate(() => sessionStorage.getItem("oidc.access_token"))).toBe("original");
    await tab.close();
    await start.click();
    await expect(box).toContainText(lang === "en" ? "couldn’t refresh" : "无法刷新");
    expect(posts).toHaveLength(2);
    await page.evaluate(() => sessionStorage.setItem("verified", "1"));
    await start.click();
    await expect(page).toHaveURL(checkout.href);
    expect(posts).toEqual(["Bearer original", "Bearer original", "Bearer renewed"]);
    expect(selections).toEqual(Array.from({ length: 3 }, () => ({ planCode: "team_usd_monthly", seats: 3, locale: lang })));
  });
}

test("verify-only opens the official verification page without prefetch, and re-login ignores an external return without replaying the POST", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "zh", url: baseURL! }]);
  await page.addInitScript(() => {
    sessionStorage.setItem("oidc.access_token", "original");
    sessionStorage.setItem("oidc.exp", String(Date.now() / 1000 + 3600));
  });
  let posts = 0;
  let idpRequests = 0;
  await context.route("https://auth.example.test/**", route => {
    idpRequests++;
    return route.abort();
  });
  await page.route("**/api/**", route => {
    const req = route.request();
    if (!req.url().endsWith("/workspaces/example/billing/checkout")) return route.fulfill({ status: 404, json: {} });
    if (req.method() === "GET") return route.fulfill({ json: { available: true, plans: ["team_usd_monthly"], seatLimit: 3, emailGate: "unverified" } });
    posts++;
    return route.fulfill({ status: 403, json: { error: { code: "paddle-checkout-email-unverified" } } });
  });
  await page.goto("/e2e/en-sweep.html?checkout");
  const box = page.locator(".checkout");
  const verifyLink = box.getByRole("link", { name: /打开邮箱验证页/ });
  await expect(verifyLink).toHaveCount(0);
  await box.locator(".primary-btn").click();
  await expect(verifyLink).toHaveAttribute("href",
    "https://auth.example.test/email/verification/resend/ck?ui_locales=zh-CN");
  await expect(box).toContainText("查看是否可以重发");
  expect(idpRequests).toBe(0);
  expect(posts).toBe(1);
  await box.getByRole("button", { name: "已验证，继续结账" }).click();
  await expect(box).toContainText("暂时无法刷新验证状态");
  await page.evaluate(() => {
    const locationWithUntrustedReturn = new URL(location.href);
    locationWithUntrustedReturn.searchParams.set("returnTo", "https://l.maplayer.top.example/w/another/admin");
    history.replaceState(null, "", locationWithUntrustedReturn);
  });
  await box.getByRole("button", { name: "重新登录并返回结账" }).click();
  const recorded = await page.evaluate(() => sessionStorage.getItem("checkout-login"));
  expect(JSON.parse(recorded!)).toEqual({ returnTo: "/w/example/admin", options: { force: true } });
  expect(idpRequests).toBe(0);
  expect(posts).toBe(1);
});

test("共享额度：试用到期不挡管理员导出；非计费管理员不发起结账", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "zh", url: baseURL! }]);
  await page.addInitScript(() => {
    sessionStorage.setItem("oidc.access_token", "fixture");
    sessionStorage.setItem("oidc.exp", String(Date.now() / 1000 + 1800));
  });
  let writes = 0;
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") writes++;
    if (path.endsWith("/billing/checkout")) return route.fulfill({ json: { available: false, billingAdminRequired: true } });
    if (path.endsWith("/quota")) return route.fulfill({ json: { view: "workspace_admin", resources: [], statuses: {
      capacity: "normal", compliance: "compliant", sync: "in_sync", service_mode: "retention",
    } } });
    if (path.endsWith("/pro-trial")) return route.fulfill({ json: { state: "ended", remainingSeconds: 0 } });
    if (path.endsWith("/transcription-usage")) return route.fulfill({ json: { usage: null } });
    return route.fulfill({ status: 503, json: {} });
  });
  await page.goto("/e2e/en-sweep.html?checkout#export");
  await expect(page.getByText("试用已到期", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "导出业务数据", exact: true })).toBeEnabled();
  await expect(page.getByText(/升级需要同时拥有工作区和计费账户管理权限/)).toBeVisible();
  await expect(page.locator(".checkout")).toHaveCount(0);
  expect(writes).toBe(0);
});

test("普通成员能看 AI 用完提醒，不依赖转录用量，不请求账单或展示结账入口", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "zh", url: baseURL! }]);
  let billing = 0;
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/product-entitlement")) return route.fulfill({ json: { ai: { ledger: "ok", consumableAllowance: 0 } } });
    if (path.endsWith("/transcription-usage")) return route.fulfill({ json: { usage: null } });
    if (path.endsWith("/pro-trial")) return route.fulfill({ body: "null", contentType: "application/json" });
    if (path.includes("/billing")) billing++;
    return route.fulfill({ status: 403, json: {} });
  });
  await page.goto("/e2e/en-sweep.html?shared-usage#participant");
  await expect(page.getByText(/不能开始需要扣费的 AI 任务/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "共享额度" })).toBeVisible();
  await expect(page.getByRole("link")).toHaveCount(0);
  expect(billing).toBe(0);
});

test("7 / 3 / 1 天内联提醒；关闭本档、刷新不重弹，升级只给结账资格为真的管理员", async ({ page, context, baseURL }, testInfo) => {
  test.setTimeout(60_000);
  await context.addCookies([{ name: "mp_lang", value: "zh", url: baseURL! }]);
  const day = 86_400_000;
  let remainingMs = 7 * day + 1;
  let eligible = true;
  let billingReads = 0;
  let posts = 0;
  await page.route("**/api/**", route => {
    if (route.request().method() !== "GET") { posts++; return route.abort(); }
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/pro-trial/reminder")) return remainingMs > 0
      ? route.fulfill({ json: { endsAt: "2038-03-08T00:00:00.000Z", remainingMs } })
      : route.fulfill({ body: "null", contentType: "application/json" });
    if (path.endsWith("/billing/checkout")) {
      billingReads++;
      return route.fulfill({ json: { available: eligible, billingAdminRequired: !eligible, seatLimit: null } });
    }
    return route.abort();
  });
  const query = "/e2e/en-sweep.html?trial-expiry";
  const reload = () => Promise.all([page.waitForResponse(response => response.url().endsWith("/pro-trial/reminder")), page.reload()]);
  const notice = page.getByRole("complementary", { name: "试用到期提醒" });
  const dismiss = page.getByRole("button", { name: "关闭本次试用到期提醒" });
  const upgrade = page.getByRole("link", { name: "查看 Hosted Team 升级选项" });
  const capture = async (stem: string) => {
    if (process.env.CAPTURE_TRIAL_EVIDENCE === "1") await notice.screenshot({ path: testInfo.outputPath(stem + ".png") });
  };

  await page.goto(query + "#admin");
  await reload();
  await expect(notice).toHaveCount(0);
  expect(billingReads).toBe(0);
  for (const days of [7, 3, 1]) {
    remainingMs = days * day;
    await reload();
    await expect(notice).toContainText("试用将在 " + days + " 天内到期");
    await expect(notice).toContainText("不会自动扣费");
    await expect(upgrade).toHaveAttribute("href", "/w/example/admin");
    // The banner takes layout space. It must not overlap the workspace's content.
    const rect = await notice.boundingBox();
    const content = await page.getByText("Synthetic workspace content").boundingBox();
    expect(rect && content && rect.y + rect.height <= content.y).toBe(true);
    await capture("trial-" + days + "d-admin");
    await dismiss.click();
    await expect(notice).toHaveCount(0);
    const before = billingReads;
    await reload();
    await expect(notice).toHaveCount(0);
    expect(billingReads).toBe(before);
  }
  await page.goto(query + "#participant");
  await reload();
  await expect(notice).toContainText("请联系工作区管理员");
  await expect(upgrade).toHaveCount(0);
  const before = billingReads;
  await capture("trial-1d-participant");
  await reload();
  expect(billingReads).toBe(before);

  eligible = false;
  await page.goto(query + "#billing-viewer");
  await reload();
  await expect(notice).toContainText("请联系计费管理员");
  await expect(upgrade).toHaveCount(0);
  await capture("trial-1d-billing-viewer");
  remainingMs = 0;
  await reload();
  await expect(notice).toHaveCount(0);
  expect(posts).toBe(0);
});

for (const [language, timezoneId, clock] of [
  ["en", "America/Phoenix", "10:26"], ["zh", "Asia/Shanghai", "01:26"],
] as const) {
  test.describe("local trial deadline " + language, () => {
    test.use({ timezoneId });
    test("expired trial and checkout prices", async ({ page, context, baseURL }) => {
      await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
      await page.addInitScript(() => {
        sessionStorage.setItem("oidc.access_token", "fixture");
        sessionStorage.setItem("oidc.exp", String(Date.now() / 1000 + 1800));
      });
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/billing/checkout")) return route.fulfill({ json: {
          available: true, plans: ["team_usd_monthly", "business_cny_annual_once"],
        } });
        if (path.endsWith("/quota")) return route.fulfill({ json: {
          view: "workspace_admin", resources: [], billing_account: {
            name: "Example", account_key: "example", subscription: { status: "trialing" },
          }, statuses: { capacity: "over_limit", compliance: "over_limit", sync: "in_sync", service_mode: "retention" },
        } });
        if (path.endsWith("/pro-trial")) return route.fulfill({ json: {
          state: "ended", remainingSeconds: 0, endsAt: "2026-12-30T17:26:16.286Z",
        } });
        if (path.endsWith("/transcription-usage")) return route.fulfill({ json: { usage: null } });
        return route.fulfill({ status: 503, json: {} });
      });
      await page.goto("/e2e/en-sweep.html?checkout#export");
      await expect(page.locator(".trial-notice")).toContainText(clock);
      await expect(page.locator(".billing-link")).toContainText(/Trial ended|试用已到期/);
      await expect(page.locator(".status-grid")).not.toContainText(/delete|删除/i);
      await expect(page.locator(".checkout strong")).toContainText("147.00");
      await page.locator(".checkout select").selectOption("business_cny_annual_once");
      await expect(page.locator(".checkout strong")).toContainText("9,840.00");
    });
  });
}
