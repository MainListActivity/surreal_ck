import { expect, test, type Page, type TestInfo } from "@playwright/test";

type Language = "zh" | "en";
// Strict normal read recovery in the existing local browser harnesses.
async function regression(info: TestInfo, scenario: string, language: Language, run: () => Promise<Record<string, unknown>>) {
  const detail = await run();
  const result = { scenario, language, result: "PASS", ...detail };
  console.log("SECONDARY_READ_REGRESSION " + JSON.stringify(result));
  await info.attach(scenario + "-" + language, { body: Buffer.from(JSON.stringify(result)), contentType: "application/json" });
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
    usageError: "部分使用信息读取失败，请重试。", usageLastRead: "上次读取（可能不是最新）：",
    transcription: "已用 1.25 小时 / 共 45 小时", positiveAi: "可用 42", zeroAi: "可用 0",
    savedError: "工作区引用卡片暂不可用。", noSaved: "暂无引用卡片。",
    noMatching: "无匹配记录", searchRecords: "搜索…", pickerError: "暂时无法读取候选记录，请重试。",
    overviewError: "覆盖统计暂不可用。", overviewPositive: "共 17 条已发布条目。", overviewEmpty: "共 0 条已发布条目。",
    retry: /^(?:重试|刷新)$/u,
  },
  en: {
    sharedUsage: "Shared usage", trialError: "Trial status is unconfirmed. Refresh to check availability.",
    usageError: "Some usage details could not be loaded. Try again.", usageLastRead: "Last loaded (may not be up to date):",
    transcription: "1.25 hours used / 45 hours total", positiveAi: "42 available", zeroAi: "0 available",
    savedError: "Workspace reference cards are temporarily unavailable.", noSaved: "There are no saved references yet.",
    noMatching: "No matching records", searchRecords: "Search…", pickerError: "Could not load candidate records. Try again.",
    overviewError: "Coverage statistics are temporarily unavailable.", overviewPositive: "17 published items.", overviewEmpty: "0 published items.",
    retry: /^(?:Retry|Refresh)$/u,
  },
} as const;

for (const language of ["zh", "en"] as const) {
  const t = copy[language];

  test(`ordinary shared-usage summary read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await regression(info, "billing-usage", language, async () => {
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
      const status = panel.locator(".usage-read-state");
      const retry = status.getByRole("button", { name: t.retry });
      await expect(status.getByRole("alert")).toHaveText(t.usageError);
      await expect(panel.locator(".card.summary")).toBeVisible();
      await expect(panel.getByText(t.zeroAi, { exact: true })).toHaveCount(0);
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();
      await capture(page, info, "billing-usage-failed-" + language);

      mode = "positive";
      await retry.click();
      await expect(panel.getByText(t.positiveAi, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.transcription, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.trialError, { exact: true })).toHaveCount(0);
      await expect(status).toHaveCount(0);
      await expect.poll(() => counts.positive).toEqual([1, 1, 1]);

      // Use the page's existing foreground reread path, not a checkout or
      // simulated business action.
      mode = "failed";
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(status.getByRole("alert")).toHaveText(t.usageError);
      await expect(retry).toBeEnabled();
      await expect(panel.getByText(t.usageLastRead + " " + t.positiveAi, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.usageLastRead + " " + t.transcription, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.zeroAi, { exact: true })).toHaveCount(0);
      await capture(page, info, "billing-usage-previous-" + language);

      mode = "empty";
      await retry.click();
      await expect(panel.getByText(t.zeroAi, { exact: true })).toBeVisible();
      await expect(panel.getByText(t.trialError, { exact: true })).toHaveCount(0);
      await expect(panel.getByText(t.transcription, { exact: true })).toHaveCount(0);
      await expect(status).toHaveCount(0);
      await expect(panel.getByText(t.usageLastRead + " " + t.positiveAi, { exact: true })).toHaveCount(0);
      await expect.poll(() => counts.empty).toEqual([1, 1, 1]);
      expect(counts.failed).toEqual([2, 2, 2]);
      expect(billingRequests).toBe(0);
      expect(unexpectedActions).toBe(0);
      return { pageText: t.trialError, failure: t.usageError, prior: t.usageLastRead,
        recovered: t.positiveAi, confirmedEmpty: t.zeroAi, counts, billingRequests, unexpectedActions };
    });
  });

  test(`ordinary saved-reference read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await regression(info, "saved-references", language, async () => {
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
      const retry = saved.getByRole("button", { name: t.retry });
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();
      await expect(saved.getByText(t.noSaved, { exact: true })).toHaveCount(0);
      const failedReads = await reads();
      await capture(page, info, "saved-references-failed-" + language);

      await page.evaluate(() => {
        (window as unknown as { __secondaryReferenceRead: { mode: string } }).__secondaryReferenceRead.mode = "positive";
      });
      await retry.click();
      await expect.poll(reads).toBe(failedReads + 1);
      await expect(saved.getByText("Example reference", { exact: true })).toBeVisible();
      await expect(saved.getByText(t.savedError, { exact: true })).toHaveCount(0);
      const positiveReads = await reads();
      await page.evaluate(() => sessionStorage.setItem("secondary-reference-mode", "empty"));
      await page.reload();
      await expect(saved.getByText(t.noSaved, { exact: true })).toBeVisible();
      await expect(saved.getByText(t.savedError, { exact: true })).toHaveCount(0);
      await expect(saved.getByText("Example reference", { exact: true })).toHaveCount(0);
      return { errorText, failedReads, positiveReads,
        emptyReads: await reads(), recovered: "Example reference", confirmedEmpty: t.noSaved };
    });
  });

  test(`ordinary record picker search read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await regression(info, "record-picker", language, async () => {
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
      // The alert has direct error text and a separate Retry button; Playwright
      // getByText(exact) would compare their combined text. Assert the full
      // direct message independently and require the actual alert/button.
      const alert = popup.getByRole("alert");
      await expect(alert).toBeVisible();
      await expect.poll(() => alert.evaluate(element =>
        Array.from(element.childNodes).filter(node => node.nodeType === Node.TEXT_NODE)
          .map(node => node.textContent ?? "").join("").trim(),
      )).toBe(t.pickerError);
      await expect(popup.getByText(t.noMatching, { exact: true })).toHaveCount(0);
      const retry = alert.getByRole("button", { name: t.retry });
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();
      const first = await reads();
      expect(first).toBe(1);
      await capture(page, info, "record-picker-failed-" + language);

      await next("positive");
      await retry.click();
      await expect(popup.getByText("Example creditor", { exact: true })).toBeVisible();
      await expect(alert).toHaveCount(0);
      await expect.poll(reads).toBe(first + 1);
      const second = await reads();
      await next("empty");
      await input.fill("unmatched");
      await expect(popup.getByText(t.noMatching, { exact: true })).toBeVisible();
      await expect(popup.getByText("Example creditor", { exact: true })).toHaveCount(0);
      await expect.poll(reads).toBe(second + 1);
      await expect(alert).toHaveCount(0);
      await expect(page.getByTestId("picker-result")).toHaveText("none");
      return { pageText: t.pickerError, firstReads: first, populatedReads: second, finalReads: await reads(),
        recovered: "Example creditor", confirmedEmpty: t.noMatching, selected: false };
    });
  });

  test(`ordinary discover coverage read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await regression(info, "discover-overview", language, async () => {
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
      const retry = section.getByRole("button", { name: t.retry });
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();
      await expect(section.getByText(t.overviewEmpty, { exact: true })).toHaveCount(0);
      await capture(page, info, "discover-overview-failed-" + language);

      mode = "positive";
      await retry.click();
      await expect(section.getByText(t.overviewPositive, { exact: true })).toBeVisible();
      await expect(section.getByText(t.overviewError, { exact: true })).toHaveCount(0);
      mode = "empty";
      await page.goto("/e2e/en-sweep.html?discover");
      await expect(section.getByText(t.overviewEmpty, { exact: true })).toBeVisible();
      await expect(section.getByText(t.overviewError, { exact: true })).toHaveCount(0);
      expect(counts).toEqual({ failed: 1, positive: 1, empty: 1 });
      expect(nonGet).toBe(0);
      return { pageText: t.overviewError, counts, nonGet,
        recovered: t.overviewPositive, confirmedEmpty: t.overviewEmpty };
    });
  });
}
