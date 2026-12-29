import { expect, test as base, type Page } from "@playwright/test";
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
    ? { section: "全案《债权表》核查与异议（破产法第 58 条）", table: "全案债权表", error: "未能读取债权表，请重试", refresh: "刷新债权表", retry: "重试", waiting: "正在读取债权表…", last: "显示上次读取的债权表，当前数据尚未核实。", empty: "无匹配的债权记录。" }
    : { section: "Claims schedule review and objections (Bankruptcy Law Article 58)", table: "Case claims schedule", error: "Could not load the claims schedule. Try again.", refresh: "Refresh claims schedule", retry: "Retry", waiting: "Loading the claims schedule…", last: "Showing the last loaded claims schedule. Current data has not been confirmed.", empty: "No matching claims." };
  test(`ordinary claims schedule failed read recovers through visible retry (${language}, 360px)`, async ({ page, portal }) => {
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
    await expect(panel.getByText(copy.empty, { exact: true })).toHaveCount(0);
    const action = panel.getByRole("button", { name: copy.retry, exact: true });
    await expect(action).toBeVisible();
    await expect(action).toBeEnabled();
    await action.click();
    await expect(page.getByRole("table", { name: copy.table })).toBeVisible();
    await expect(panel.getByText(copy.error, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.last, { exact: true })).toHaveCount(0);
    expect(reads).toBe(2);
  });

  test(`ordinary claims schedule actual read time (${language}, 360px)`, async ({ page, portal }) => {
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

  test(`ordinary claims schedule confirmed empty and populated responses (${language}, 360px)`, async ({ page, portal }) => {
    await openForRead(page, portal, language);
    const summary = page.getByText(copy.section, { exact: true });
    const panel = summary.locator("xpath=..");
    const table = page.getByRole("table", { name: copy.table });
    let reads = 0;
    await page.route(url => url.pathname === portal.apiPath + "/claims-schedule", async route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      if (reads === 3) return route.abort("failed");
      await route.fulfill({ json: reads === 1 || reads === 4 ? empty : populated });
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
    // A later normal refresh may fail. Keep the confirmed row with an
    // explicit previous-data notice; another read can really confirm empty.
    await panel.getByRole("button", { name: copy.refresh, exact: true }).click();
    await expect(panel.getByText(copy.error, { exact: true })).toBeVisible();
    await expect(panel.getByText(copy.last, { exact: true })).toBeVisible();
    await expect(creditorCell).toHaveText(/^Fixture creditor\s*Fixture receipt$/u);
    await expect(panel.getByText(copy.empty, { exact: true })).toHaveCount(0);
    expect(reads).toBe(3);
    await panel.getByRole("button", { name: copy.refresh, exact: true }).click();
    await expect(panel.getByText(copy.empty, { exact: true })).toBeVisible();
    await expect(panel.getByText(copy.error, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.last, { exact: true })).toHaveCount(0);
    expect(reads).toBe(4);
  });

  test(`ordinary claims schedule unanswered read ends at its deadline and can be retried (${language}, 360px)`, async ({ page, portal }) => {
    test.setTimeout(45_000);
    await openForRead(page, portal, language);
    const summary = page.getByText(copy.section, { exact: true });
    const panel = summary.locator("xpath=..");
    let release!: () => void;
    let acknowledged!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const finished = new Promise<void>(resolve => { acknowledged = resolve; });
    let reads = 0;
    let readStarted = 0;
    await page.route(url => url.pathname === portal.apiPath + "/claims-schedule", async route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      if (reads === 1) {
        readStarted = performance.now();
        await held;
        try { await route.fulfill({ json: empty }); } catch { /* the old browser read was canceled */ }
        finally { acknowledged(); }
      } else await route.fulfill({ json: populated });
    });
    try {
      await summary.click();
      await expect(panel.getByText(copy.waiting, { exact: true })).toBeVisible();
      await expect.poll(() => reads).toBe(1);
      await expect(panel.getByText(copy.empty, { exact: true })).toHaveCount(0);
      await expect(panel.getByText(copy.error, { exact: true })).toBeVisible({ timeout: 23_000 });
      const elapsed = performance.now() - readStarted;
      expect(elapsed).toBeGreaterThanOrEqual(19_000);
      expect(elapsed).toBeLessThan(24_000);
      expect(reads).toBe(1);
      const retry = panel.getByRole("button", { name: copy.retry, exact: true });
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();
      await retry.click();
      const table = page.getByRole("table", { name: copy.table });
      const cell = table.locator("tbody tr").first().getByRole("cell").first();
      await expect(cell).toHaveText(/^Fixture creditor\s*Fixture receipt$/u);
      expect(reads).toBe(2);
      // A late normal reply to the timed-out GET cannot replace the fresh row.
      release();
      await finished;
      await expect(cell).toHaveText(/^Fixture creditor\s*Fixture receipt$/u);
      await expect(panel.getByText(copy.empty, { exact: true })).toHaveCount(0);
      await expect(panel.getByText(copy.error, { exact: true })).toHaveCount(0);
    } finally { release(); }
  });
}
