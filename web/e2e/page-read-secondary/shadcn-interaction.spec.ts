import { expect, test, type Page, type TestInfo } from "@playwright/test";

type Language = "zh" | "en";
type Observation = { reproduced: boolean; detail: Record<string, unknown> };

// The existing local browser harnesses mount the real display components.
// These diagnostics observe ordinary reads only; invalid prerequisites are not defects.
async function observe(page: Page, info: TestInfo, scenario: string, language: Language, run: () => Promise<Observation>) {
  try {
    const { reproduced, detail } = await run();
    const result = { scenario, language, result: reproduced ? "REPRODUCED" : "NOT_REPRODUCED", ...detail };
    console.log("SECONDARY_READ_WITNESS " + JSON.stringify(result));
    await info.attach(scenario + "-" + language, { body: Buffer.from(JSON.stringify(result)), contentType: "application/json" });
  } catch (cause) {
    const error = cause instanceof Error ? cause.name + ": " + cause.message.split("\n")[0] : "Unknown fixture error";
    const result = { scenario, language, result: "INVALID",
      reason: error.replace(/https?:\/\/\S+/gu, "[url]").replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "[redacted]").slice(0, 200) };
    console.log("SECONDARY_READ_WITNESS " + JSON.stringify(result));
    await info.attach(scenario + "-" + language, { body: Buffer.from(JSON.stringify(result)), contentType: "application/json" });
  }
}

async function capture(page: Page, info: TestInfo, stage: string) {
  try {
    const file = info.outputPath(stage + ".png");
    await page.screenshot({ path: file, animations: "disabled", mask: [page.locator("input[type=password],input[type=email]")] });
    await info.attach(stage, { path: file, contentType: "image/png" });
  } catch { /* screenshots do not substitute for the DOM and request observations */ }
}

const copy = {
  zh: {
    sharedUsage: "共享额度", trialError: "试用状态暂不可确认，请刷新；未知不代表可用。",
    transcription: "已用 1.25 小时 / 共 45 小时", positiveAi: "可用 42", zeroAi: "可用 0",
    savedError: "工作区引用卡片暂不可用。", noSaved: "暂无引用卡片。",
    noMatching: "无匹配记录", searchRecords: "搜索…",
    overviewError: "覆盖统计暂不可用。", overviewPositive: "共 17 条已发布条目。", overviewEmpty: "共 0 条已发布条目。",
    retry: /^(?:重试|刷新)$/u,
  },
  en: {
    sharedUsage: "Shared usage", trialError: "Trial status is unconfirmed. Refresh to check availability.",
    transcription: "1.25 hours used / 45 hours total", positiveAi: "42 available", zeroAi: "0 available",
    savedError: "Workspace reference cards are temporarily unavailable.", noSaved: "There are no saved references yet.",
    noMatching: "No matching records", searchRecords: "Search…",
    overviewError: "Coverage statistics are temporarily unavailable.", overviewPositive: "17 published items.", overviewEmpty: "0 published items.",
    retry: /^(?:Retry|Refresh)$/u,
  },
} as const;

for (const language of ["zh", "en"] as const) {
  const t = copy[language];

  test(`ordinary shared-usage summary read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await observe(page, info, "billing-usage", language, async () => {
      type Mode = "failed" | "positive" | "empty";
      let mode: Mode = "failed";
      const counts = { failed: [0, 0, 0], positive: [0, 0, 0], empty: [0, 0, 0] };
      let billingRequests = 0;
      let unexpectedActions = 0;
      await page.route("**/api/**", route => {
        const pathname = new URL(route.request().url()).pathname;
        const method = route.request().method();
        if (pathname.includes("/billing")) billingRequests++;
        if (method !== "GET") { unexpectedActions++; return route.abort(); }
        const index = pathname.endsWith("/pro-trial") ? 0 : pathname.endsWith("/transcription-usage") ? 1
          : pathname.endsWith("/product-entitlement") ? 2 : -1;
        if (index < 0) return route.fulfill({ status: 404, json: {} });
        counts[mode][index]++;
        if (mode === "failed") return route.fulfill({ status: 503, json: {} });
        if (index === 0) return route.fulfill({ body: "null", contentType: "application/json" });
        if (index === 1) return route.fulfill({ json: { usage: mode === "empty" ? null : { usedHours: 1.25, totalHours: 45, exhausted: false } } });
        return route.fulfill({ json: { ai: { ledger: "ok", consumableAllowance: mode === "empty" ? 0 : 42 } } });
      });
      await page.goto("/e2e/en-sweep.html?shared-usage#participant");
      const panel = page.locator(".billing-screen");
      await expect(panel.getByRole("heading", { name: t.sharedUsage, exact: true })).toBeVisible();
      await expect.poll(() => counts.failed.every(n => n > 0)).toBe(true);
      await expect(panel.getByText(t.trialError, { exact: true })).toBeVisible();
      const hiddenUsage = await panel.locator(".card.summary").count() === 0;
      const retryAvailable = await panel.getByRole("button", { name: t.retry }).count() > 0;
      await capture(page, info, "billing-usage-failed-" + language);

      mode = "positive";
      await page.reload();
      await expect(panel.getByText(t.positiveAi, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.transcription, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.trialError, { exact: true })).toHaveCount(0);
      await expect.poll(() => counts.positive.every(n => n > 0)).toBe(true);

      mode = "empty";
      await page.reload();
      await expect(panel.getByText(t.zeroAi, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.trialError, { exact: true })).toHaveCount(0);
      await expect(panel.getByText(t.transcription, { exact: true })).toHaveCount(0);
      await expect.poll(() => counts.empty.every(n => n > 0)).toBe(true);
      expect(billingRequests).toBe(0);
      expect(unexpectedActions).toBe(0);
      return { reproduced: hiddenUsage && !retryAvailable, detail: { hiddenUsage, retryAvailable, pageText: t.trialError,
        controls: { populated: t.positiveAi, confirmedEmpty: t.zeroAi }, counts, billingRequests, unexpectedActions } };
    });
  });

  test(`ordinary saved-reference read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await observe(page, info, "saved-references", language, async () => {
      // This is the existing test-only ordinary query mock, not a production database.
      await page.addInitScript(() => {
        const mode = sessionStorage.getItem("secondary-reference-mode") ?? "failed";
        const state = { mode, reads: 0 };
        Object.defineProperty(window, "__secondaryReferenceRead", { value: state });
        Object.defineProperty(window, "__refRows", { configurable: true, get() {
          state.reads++;
          if (state.mode === "failed") throw new Error("fixture ordinary reference read unavailable");
          return state.mode === "empty" ? [] : [{ id: "legal_reference:example", content_public_id: "a-v1",
            content_version_id: "example", title: "Example reference", note: "Synthetic only" }];
        } });
      });
      await page.goto("/e2e/en-sweep.html?content");
      const saved = page.locator("section.saved");
      const reads = () => page.evaluate(() => (window as unknown as { __secondaryReferenceRead: { reads: number } }).__secondaryReferenceRead.reads);
      await expect(saved).toBeVisible();
      await expect.poll(reads).toBeGreaterThan(0);
      await expect(saved.getByText(t.savedError, { exact: true })).toBeVisible();
      const errorText = await saved.getByRole("alert").innerText();
      const retryAvailable = await saved.getByRole("button", { name: t.retry }).count() > 0;
      const failedReads = await reads();
      await capture(page, info, "saved-references-failed-" + language);

      async function navigateControl(mode: "positive" | "empty") {
        await page.evaluate(next => sessionStorage.setItem("secondary-reference-mode", next), mode);
        await page.reload();
        await expect.poll(reads).toBeGreaterThan(0);
      }
      await navigateControl("positive");
      await expect(saved.getByText("Example reference", { exact: true })).toBeVisible();
      await expect(saved.getByText(t.savedError, { exact: true })).toHaveCount(0);
      const positiveReads = await reads();
      await navigateControl("empty");
      await expect(saved.getByText(t.noSaved, { exact: true })).toBeVisible();
      await expect(saved.getByText(t.savedError, { exact: true })).toHaveCount(0);
      await expect(saved.getByText("Example reference", { exact: true })).toHaveCount(0);
      return { reproduced: !retryAvailable, detail: { errorText, retryAvailable, failedReads, positiveReads,
        emptyReads: await reads(), populated: "Example reference", confirmedEmpty: t.noSaved } };
    });
  });

  test(`ordinary record picker search read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await observe(page, info, "record-picker", language, async () => {
      await page.goto("/e2e/shadcn-harness.html");
      const host = page.getByTestId("picker-host");
      await expect(host).toBeVisible();
      // The harness already exposes its in-memory query rows. Throw from this
      // ordinary synthetic read; do not alter the real selection or write any row.
      await page.evaluate(() => {
        const state = { mode: "failed", reads: 0 };
        Object.defineProperty(window, "__secondaryPickerRead", { value: state });
        Object.defineProperty(window, "__refRows", { configurable: true, get() {
          state.reads++;
          if (state.mode === "failed") throw new Error("fixture ordinary candidate read unavailable");
          return state.mode === "empty" ? [] : [{ id: "creditor:example", name: "Example creditor", amount: 5 }];
        } });
      });
      const reads = () => page.evaluate(() => (window as unknown as { __secondaryPickerRead: { reads: number } }).__secondaryPickerRead.reads);
      const next = (mode: string) => page.evaluate(value => {
        (window as unknown as { __secondaryPickerRead: { mode: string } }).__secondaryPickerRead.mode = value;
      }, mode);
      await host.getByRole("button", { name: "选择债权人" }).click();
      const popup = page.locator(".record-picker-popover");
      const input = popup.getByPlaceholder(t.searchRecords, { exact: true });
      await expect(input).toBeVisible();
      await expect.poll(reads).toBeGreaterThan(0);
      await expect(popup.getByText(t.noMatching, { exact: true })).toBeVisible();
      const falseEmpty = await popup.getByText(t.noMatching, { exact: true }).isVisible();
      const retryAvailable = await popup.getByRole("button", { name: t.retry }).count() > 0;
      const first = await reads();
      await capture(page, info, "record-picker-failed-" + language);

      await next("positive");
      await input.fill("Example");
      await expect(popup.getByText("Example creditor", { exact: true })).toBeVisible();
      await expect.poll(reads).toBeGreaterThan(first);
      const second = await reads();
      await next("empty");
      await input.fill("unmatched");
      await expect(popup.getByText(t.noMatching, { exact: true })).toBeVisible();
      await expect(popup.getByText("Example creditor", { exact: true })).toHaveCount(0);
      await expect.poll(reads).toBeGreaterThan(second);
      await expect(page.getByTestId("picker-result")).toHaveText("none");
      return { reproduced: falseEmpty && !retryAvailable, detail: { pageText: t.noMatching, falseEmpty, retryAvailable,
        firstReads: first, populatedReads: second, finalReads: await reads(), populated: "Example creditor", confirmedEmpty: t.noMatching, selected: false } };
    });
  });

  test(`ordinary discover coverage read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await observe(page, info, "discover-overview", language, async () => {
      let mode: "failed" | "positive" | "empty" = "failed";
      const counts = { failed: 0, positive: 0, empty: 0 };
      let nonGet = 0;
      await page.route("**/api/**", route => {
        const request = route.request();
        if (request.method() !== "GET") { nonGet++; return route.abort(); }
        if (new URL(request.url()).pathname !== "/api/discover/overview") return route.fulfill({ status: 404, json: {} });
        counts[mode]++;
        if (mode === "failed") return route.fulfill({ status: 503, json: {} });
        return route.fulfill({ json: { aggregates: { totalItems: mode === "empty" ? 0 : 17, kinds: [],
          jurisdictions: [], collections: [], latestPublishedOn: null }, examples: [] } });
      });
      await page.goto("/e2e/en-sweep.html?discover");
      const section = page.locator(".discover .aggregates");
      await expect(section.getByText(t.overviewError, { exact: true })).toBeVisible();
      expect(counts.failed).toBeGreaterThan(0);
      const retryAvailable = await section.getByRole("button", { name: t.retry }).count() > 0;
      await capture(page, info, "discover-overview-failed-" + language);

      mode = "positive";
      await page.goto("/e2e/en-sweep.html?discover");
      await expect(section.getByText(t.overviewPositive, { exact: true })).toBeVisible();
      await expect(section.getByText(t.overviewError, { exact: true })).toHaveCount(0);
      mode = "empty";
      await page.goto("/e2e/en-sweep.html?discover");
      await expect(section.getByText(t.overviewEmpty, { exact: true })).toBeVisible();
      await expect(section.getByText(t.overviewError, { exact: true })).toHaveCount(0);
      expect(counts.positive).toBeGreaterThan(0);
      expect(counts.empty).toBeGreaterThan(0);
      expect(nonGet).toBe(0);
      return { reproduced: !retryAvailable, detail: { pageText: t.overviewError, retryAvailable, counts, nonGet,
        populated: t.overviewPositive, confirmedEmpty: t.overviewEmpty } };
    });
  });
}
