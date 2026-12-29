import { expect, test as base, type Page, type TestInfo } from "@playwright/test";
import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
import type { PublicClaimsSchedule } from "@surreal-ck/shared/claims-portal";
import { installTurnstileFixture, verifyTurnstile } from "../turnstile-fixture";

// This independent diagnostic is discovered by the existing claims portal
// browser configuration. Only the existing isolated fixture is used.
type Portal = { portalPath: string; apiPath: string; name: string; identityCode: string };
const test = base.extend<{ portal: Portal }>({
  portal: async ({ request, context, baseURL }, use) => {
    const origin = new URL(baseURL!);
    expect(origin.hostname).toBe("127.0.0.1");
    const reset = await request.post("/__claims_fixture/reset");
    await expect(reset).toBeOK();
    await installTurnstileFixture(context, origin.origin);
    await use(await reset.json() as Portal);
  },
});

async function openForRead(page: Page, portal: Portal, language: "zh" | "en") {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(portal.portalPath + "?lang=" + language);
  await page.getByLabel(language === "zh" ? "姓名 / 名称" : "Name / organization").fill(portal.name);
  await page.getByLabel(language === "zh" ? "唯一识别码" : "Unique ID").fill(portal.identityCode);
  const open = page.getByRole("button", { name: language === "zh" ? "进入申报" : "Open filing", exact: true });
  await expect(open).toBeDisabled();
  // Reuse the existing official isolated verification fixture, as in the
  // ordinary portal browser tests. No filing, payment or attachment is sent.
  await verifyTurnstile(page, PUBLIC_ACTION.claims);
  const response = page.waitForResponse(r => r.request().method() === "POST" &&
    new URL(r.url()).pathname === portal.apiPath + "/session");
  await open.click();
  expect((await response).status()).toBe(200);
  await expect(page.getByRole("status").filter({ hasText: language === "zh" ? "身份已核验" : "Identity verified" })).toBeVisible();
}
// Only these new measurement cases classify a failed prerequisite as invalid.
// Formal regressions must later restore strict uncaught product assertions.
async function observeSchedule(page: Page, portal: Portal, info: TestInfo, language: "zh" | "en", scenario: string, run: () => Promise<void>) {
  try { await run(); }
  catch (cause) {
    let message = cause instanceof Error ? cause.message : String(cause);
    for (const value of [portal.portalPath, portal.apiPath, portal.identityCode, portal.name, portal.apiPath.split("/").at(-1)]) {
      if (value) message = message.replaceAll(value, "[fixture identifier]");
    }
    const observation = { surface: "claims-schedule", language, width: 360, scenario, result: "INVALID", error: message.slice(0, 1600) };
    console.log("PAGE_READ_INVALID", JSON.stringify(observation));
    await info.attach("invalid-"+scenario+"-"+language, { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
    const file = info.outputPath("invalid-"+scenario+"-"+language+".png");
    try {
      await page.screenshot({ path: file, animations: "disabled", mask: [page.locator("input")] });
      await info.attach("invalid-"+scenario+"-"+language+"-screenshot", { path: file, contentType: "image/png" });
    } catch { console.log("PAGE_READ_SCREENSHOT_UNAVAILABLE", scenario, language); }
  }
}

const empty: PublicClaimsSchedule = {
  entries: [], employeeClaims: { entries: [], totalWage: 0, totalCompensation: 0, totalAmount: 0 },
};
const populated: PublicClaimsSchedule = {
  ...empty,
  entries: [{
    submissionId: "claim_submission:read_fixture", receiptNo: "Fixture receipt",
    creditorName: "Fixture creditor", identityHint: null, claimNatures: ["ordinary"],
    declaredTotal: 123, confirmedTotal: null, unconfirmedTotal: null, stageLabel: "已申报",
    isLateSupplement: false, isOwnSubmission: false,
  }],
};

for (const language of ["zh", "en"] as const) {
  const copy = language === "zh"
    ? { section: "全案《债权表》核查与异议（破产法第 58 条）", table: "全案债权表", error: "未能读取债权表，请重试", refresh: "刷新债权表", empty: "无匹配的债权记录。" }
    : { section: "Claims schedule review and objections (Bankruptcy Law Article 58)", table: "Case claims schedule", error: "Could not load the claims schedule. Try again.", refresh: "Refresh claims schedule", empty: "No matching claims." };
  const readAction = /重试|Retry|Try again|刷新债权表|Refresh claims schedule/u;

  test(`ordinary claims schedule failed read observation (${language}, 360px)`, async ({ page, portal }, info) => {
    await observeSchedule(page, portal, info, language, "failed-read", async () => {
    await openForRead(page, portal, language);
    const summary = page.getByText(copy.section, { exact: true });
    const panel = summary.locator("xpath=..");
    let reads = 0;
    await page.route(url => url.pathname === portal.apiPath + "/claims-schedule", async route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      if (reads === 1) await route.abort("failed");
      else await route.continue();
    });
    await summary.click();
    await expect.poll(() => reads).toBe(1);
    await expect(panel.getByText(copy.error, { exact: true })).toBeVisible();
    const action = panel.getByRole("button", { name: readAction });
    const canRetry = await action.count() > 0 && await action.first().isEnabled() && await action.first().isVisible();
    const falseEmpty = await panel.getByText(copy.empty, { exact: true }).isVisible();
    let recovery = false;
    if (canRetry) {
      await action.first().click();
      await expect(page.getByRole("table", { name: copy.table })).toBeVisible();
      expect(reads).toBe(2);
      recovery = true;
    } else {
      await summary.click();
      await summary.click();
      await expect(panel.getByText(copy.error, { exact: true })).toBeVisible();
      expect(reads).toBe(1);
    }
    if (!canRetry || !recovery || falseEmpty) {
      const file = info.outputPath("claims-read-"+language+"-before.png");
      try {
        await page.screenshot({ path: file, animations: "disabled", mask: [page.locator("input")] });
        await info.attach("claims-read-"+language+"-before", { path: file, contentType: "image/png" });
      } catch { console.log("PAGE_READ_SCREENSHOT_UNAVAILABLE", "failed-read", language); }
    }
    console.log("PAGE_READ_BASELINE", JSON.stringify({
      surface: "claims-schedule", language, width: 360, reads, canRetry,
      result: canRetry && recovery && !falseEmpty ? "PASS" : "FAIL",
      reproduced: !canRetry || !recovery || falseEmpty, falseEmpty, recovery, visibleError: copy.error,
    }));
    });
  });

  test(`ordinary claims schedule actual read time (${language}, 360px)`, async ({ page, portal }, info) => {
    await observeSchedule(page, portal, info, language, "read-timing", async () => {
    await openForRead(page, portal, language);
    const summary = page.getByText(copy.section, { exact: true });
    const panel = summary.locator("xpath=..");
    const table = page.getByRole("table", { name: copy.table });
    for (const index of [0, 1, 2]) {
      const started = performance.now();
      let requestAt = 0;
      const observe = (r: import("@playwright/test").Request) => {
        if (r.method() === "GET" && new URL(r.url()).pathname === portal.apiPath + "/claims-schedule") requestAt = performance.now();
      };
      page.on("request", observe);
      const response = page.waitForResponse(r => r.request().method() === "GET" &&
        new URL(r.url()).pathname === portal.apiPath + "/claims-schedule");
      try {
        if (index === 0) await summary.click();
        else await panel.getByRole("button", { name: copy.refresh, exact: true }).click();
        const result = await response;
        const responseAt = performance.now();
        expect(result.status()).toBe(200);
        const data = await result.json() as PublicClaimsSchedule;
        expect(Array.isArray(data.entries)).toBe(true);
        await expect(table).toBeVisible();
        await expect(panel.getByRole("button", { name: copy.refresh, exact: true })).toBeEnabled();
        const readyAt = performance.now();
        expect(requestAt).toBeGreaterThan(0);
        console.log("PAGE_READ_TIMING", JSON.stringify({
          surface: "claims-schedule", language, width: 360, sample: index + 1,
          phase: index === 0 ? "initial" : "warm-refresh", count: data.entries.length,
          clickToReadyMs: Math.round(readyAt - started), requestToResponseMs: Math.round(responseAt - requestAt),
          requestToReadyMs: Math.round(readyAt - requestAt),
        }));
      } finally { page.off("request", observe); }
    }
    });
  });

  test(`ordinary claims schedule confirmed empty and populated responses (${language}, 360px)`, async ({ page, portal }, info) => {
    await observeSchedule(page, portal, info, language, "empty-populated", async () => {
    await openForRead(page, portal, language);
    const summary = page.getByText(copy.section, { exact: true });
    const panel = summary.locator("xpath=..");
    const table = page.getByRole("table", { name: copy.table });
    let reads = 0;
    await page.route(url => url.pathname === portal.apiPath + "/claims-schedule", async route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      await route.fulfill({ json: reads === 1 ? empty : populated });
    });
    await summary.click();
    await expect(table).toBeVisible();
    await expect(panel.getByText(copy.empty, { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: copy.refresh, exact: true }).click();
    // The visible creditor cell contains the name text node AND its receipt
    // element. An exact whole-node text locator for only the name cannot
    // match that cell, even though the required data is actually rendered.
    const rows = table.locator("tbody tr");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toBeVisible();
    const creditorCell = rows.first().getByRole("cell").first();
    await expect(creditorCell).toBeVisible();
    await expect(creditorCell).toHaveText(/^Fixture creditor\s*Fixture receipt$/u);
    await expect.poll(() => creditorCell.evaluate(cell => cell.firstChild?.textContent)).toBe("Fixture creditor");
    await expect(creditorCell.locator("small")).toHaveText("Fixture receipt");
    await expect(panel.getByText(copy.empty, { exact: true })).toHaveCount(0);
    expect(reads).toBe(2);
    console.log("PAGE_READ_CONTROL", JSON.stringify({ surface: "claims-schedule", language, width: 360, result: "PASS", empty: true, populated: true, reads }));
    });
  });
}
