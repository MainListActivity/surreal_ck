import { expect, test as base, type Page, type Response } from "@playwright/test";
import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
import { installTurnstileFixture, verifyTurnstile } from "../turnstile-fixture";
import { buildRuntimeReleases, chooseReleaseRefresh, detectPublishedRelease, NEW_RELEASE, OLD_RELEASE, type RuntimeReleases } from "../runtime-release-fixture";

// Independent diagnostic, with the same ordinary synthetic fixture as the
// existing claims-portal suite. No user data or actual external verification.
type Portal = { portalPath: string; apiPath: string; name: string; identityCode: string };
type Records = {
  submissions: Array<{ id: string; status: string; principal?: number; updated_at: string; statement?: string }>;
  attachments: Array<{ id: string; file_name: string }>;
};
const fixturePath = "/__claims_fixture";
const widgetScript = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const test = base.extend<{ portal: Portal }>({
  portal: async ({ request, context, baseURL }, use) => {
    const reset = await request.post(fixturePath + "/reset");
    await expect(reset).toBeOK();
    await installTurnstileFixture(context, new URL(baseURL!).origin);
    await use(await reset.json() as Portal);
  },
});

// This file matches the existing claims-portal.spec.ts configuration. Only
// this diagnostic opts out of automatic request traces and unmasked captures;
// actual, masked screenshots are written into the normal output directory.
test.use({ trace: "off", screenshot: "off" });

async function responseFor(page: Page, method: string, path: string, action: () => Promise<unknown>): Promise<Response> {
  const [response] = await Promise.all([
    page.waitForResponse(candidate => candidate.request().method() === method && new URL(candidate.url()).pathname === path, { timeout: 10_000 }),
    action(),
  ]);
  return response;
}
function openButton(page: Page, locale: "zh" | "en") {
  return page.getByRole("button", { name: locale === "zh" ? "进入申报" : "Open filing", exact: true });
}
async function fillIdentity(page: Page, portal: Portal, locale: "zh" | "en") {
  await page.getByLabel(locale === "zh" ? "姓名 / 名称" : "Name / organization").fill(portal.name);
  await page.getByLabel(locale === "zh" ? "唯一识别码" : "Unique ID").fill(portal.identityCode);
  await expect(openButton(page, locale)).toBeDisabled();
  await verifyTurnstile(page, PUBLIC_ACTION.claims);
}
async function openPortal(page: Page, portal: Portal, locale: "zh" | "en") {
  // The ordinary existing UI performs the verification and creates the
  // server-side session. No credential is extracted or logged by this test.
  await page.goto(portal.portalPath);
  await fillIdentity(page, portal, locale);
  const opened = await responseFor(page, "POST", portal.apiPath + "/session", () => openButton(page, locale).click());
  expect(opened.status()).toBe(200);
  await expect(page.getByRole("status").filter({ hasText: locale === "zh" ? "身份已核验" : "Identity verified" })).toBeVisible();
}
async function records(page: Page): Promise<Records> {
  const response = await page.request.get(fixturePath + "/records");
  await expect(response).toBeOK();
  return response.json();
}

// The first run retained each observation. These same real two-build
// scenarios now enforce the reviewed regression expectations.
type FilingReleaseVerdict = "PASS" | "FAIL" | "UNVERIFIED" | "INVALID";

test.describe("ordinary filing release witness", () => {
  let releases: RuntimeReleases | undefined;
  test.beforeAll(async () => {
    // Two real builds in this new diagnostic only, not the existing cases.
    test.setTimeout(240_000);
    releases = await buildRuntimeReleases("http://127.0.0.1:18763", "claims");
  });
  test.afterAll(() => releases?.cleanup());

  for (const locale of ["zh", "en"] as const) {
    for (const scenario of ["draft", "offline-draft", "verification-refresh", "pending-save", "pending-upload"] as const) {
      test(`observe ordinary filing across a release (${locale}, ${scenario})`, async ({ page, context, baseURL, portal }, testInfo) => {
        test.setTimeout(100_000);
        const rows: Array<{ check: string; verdict: FilingReleaseVerdict; detail: unknown }> = [];
        const evidence = (check: string, verdict: FilingReleaseVerdict, detail: unknown) => {
          const row = { locale, scenario, check, verdict, detail, utc: new Date().toISOString() };
          rows.push({ check, verdict, detail });
          console.log("filing-release-witness " + JSON.stringify(row));
        };
        const screenshot = async (name: string) => {
          try {
            const path = testInfo.outputPath(`release-${locale}-${scenario}-${name}.png`);
            // Never capture identity input, a link, or a token field. The
            // remaining values are explicitly synthetic ordinary form data.
            const mask = page.locator('[data-claim-identity], input[type="password"], input[name*="token" i], textarea[name*="token" i], a[href*="/claims/"]');
            await page.screenshot({ path, mask: [mask], animations: "disabled", timeout: 5_000 });
            await testInfo.attach(`${locale}-${scenario}-${name}`, { path, contentType: "image/png" });
            return true;
          } catch { return false; }
        };
        const clean = (text: string | null) => text?.replace(/https?:\/\/[^\s]+/gu, "[link]").slice(0, 200) ?? null;
        const title = page.getByLabel(locale === "zh" ? "债权名称（合同或事由）" : "Claim name (contract or basis)");
        const principal = page.getByLabel(locale === "zh" ? /本金（元，纯利息/u : /^Principal \(/u);
        const note = page.getByLabel(locale === "zh" ? "申报说明（选填）" : "Filing statement (optional)");
        const save = page.getByRole("button", { name: locale === "zh" ? "保存草稿" : "Save draft", exact: true });
        const saved = page.getByText(locale === "zh" ? /草稿已保存/u : /Draft saved/u);
        const uploadLabel = locale === "zh" ? /^选择并上传附件/u : /^Choose and upload attachment/u;
        const marker = `Synthetic release witness ${locale} ${scenario}`;
        const statement = "Synthetic ordinary filing note";
        const formValues = async () => {
          try {
            return {
              title: (await title.inputValue({ timeout: 1_500 })) === marker,
              principal: Number(await principal.inputValue({ timeout: 1_500 })) === 1250.5,
              note: (await note.inputValue({ timeout: 1_500 })) === statement,
            };
          } catch { return { title: false, principal: false, note: false }; }
        };
        const full = (values: Awaited<ReturnType<typeof formValues>>) => Object.values(values).every(Boolean);
        const sha = () => page.locator("html").getAttribute("data-build-sha").catch(() => null);
        const rowMatches = (state: Records) => state.submissions.length === 1 && state.submissions[0]?.status === "draft"
          && Number(state.submissions[0]?.principal) === 1250.5 && state.submissions[0]?.statement === statement;
        const chosen = async (accept: boolean) => {
          try { return { clicked: true, dialogs: await chooseReleaseRefresh(page, accept) }; }
          catch { return { clicked: false, dialogs: [] as Array<{ type: string; text: string }> }; }
        };
        const ordinaryVisible = async () => {
          try { await title.waitFor({ state: "visible", timeout: 12_000 }); return true; }
          catch { return false; }
        };
        const waitForNew = async () => {
          try {
            await expect(page.locator("html")).toHaveAttribute("data-build-sha", NEW_RELEASE, { timeout: 15_000 });
            return true;
          } catch { return false; }
        };
        const manuallyRefresh = async () => {
          const dialogs: string[] = [];
          const onDialog = async (dialog: import("@playwright/test").Dialog) => {
            dialogs.push(dialog.type());
            await dialog.accept();
          };
          page.on("dialog", onDialog);
          try {
            await page.reload({ waitUntil: "commit", timeout: 15_000 });
            return { reached: await waitForNew(), dialogs };
          } catch { return { reached: false, dialogs }; }
          finally { page.off("dialog", onDialog); }
        };

        let release: Awaited<ReturnType<RuntimeReleases["install"]>> | undefined;
        let stage = "setup";
        let unblock: (() => void) | undefined;
        let pendingResponse: Promise<number> | undefined;
        let writes = 0;
        let inFlightPath: string | undefined;

        try {
          expect(baseURL).toBe("http://127.0.0.1:18763");
          expect(releases).toBeDefined();
          // A release notice must not cover filing actions on a narrow screen.
          await page.setViewportSize({ width: 360, height: 800 });
          await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
          release = await releases!.install(page);
          await page.clock.install();
          await openPortal(page, portal, locale);
          await expect(page.locator("html")).toHaveAttribute("data-build-sha", OLD_RELEASE);
          await expect(title).toBeVisible();
          const baseline = await records(page);
          expect(baseline.submissions).toHaveLength(1);
          expect(baseline.submissions[0]?.status).toBe("draft");
          expect(baseline.attachments).toHaveLength(0);
          await title.fill(marker);
          await principal.fill("1250.50");
          await note.fill(statement);
          expect(full(await formValues())).toBe(true);
          let initialDocuments = release.documents.length;
          expect(initialDocuments).toBeGreaterThan(0);

          let allowVerificationWidget = true;
          const dedicatedRefresh = page.getByRole("button", { name: locale === "zh" ? "刷新页面" : "Refresh page", exact: true });
          if (scenario === "verification-refresh") {
            // A normal browser resource-blocked widget cannot provide a
            // verification token. Use the same existing ordinary failure UI
            // on the already verified draft, not a fabricated update prompt.
            allowVerificationWidget = false;
            let blockedWidgetLoads = 0;
            await page.route(widgetScript, route => {
              if (allowVerificationWidget) return route.fallback();
              blockedWidgetLoads++;
              return route.abort("blockedbyclient");
            });
            const accept = (dialog: import("@playwright/test").Dialog) => void dialog.accept();
            page.on("dialog", accept);
            try {
              await page.reload({ waitUntil: "commit" });
              await expect(page.locator("html")).toHaveAttribute("data-build-sha", OLD_RELEASE);
              await ordinaryVisible();
            } finally { page.off("dialog", accept); }
            const oldRestored = await formValues();
            evidence("ordinary-old-page-refill-before-release", full(oldRestored) ? "PASS" : "FAIL", {
              fields: oldRestored, screenshot: await screenshot("verification-old-page"),
            });
            // Establish that actual widget resource requests were denied; if
            // the control is still missing after the real failure UI it is an
            // observation, not a reason to fake a button or stop other cases.
            await expect.poll(() => blockedWidgetLoads, { timeout: 8_000 }).toBeGreaterThan(0);
            const checkRegion = page.getByRole("region", { name: locale === "zh" ? "提交前安全验证" : "Security check before submission" });
            let dedicatedVisible = false;
            try {
              await checkRegion.getByRole("alert").waitFor({ state: "visible", timeout: 5_000 });
              await checkRegion.getByRole("button", { name: locale === "zh" ? "重试" : "Retry", exact: true }).click();
              await dedicatedRefresh.waitFor({ state: "visible", timeout: 10_000 });
              dedicatedVisible = true;
            } catch { /* actual widget failure did not reach the expected control */ }
            initialDocuments = release.documents.length;
            evidence("dedicated-refresh-entry", dedicatedVisible ? "PASS" : "FAIL", {
              oldVersion: true, blockedWidgetLoads, screenshot: await screenshot("verification-page-entry"),
            });
          }

          const waiting = scenario === "pending-save" || scenario === "pending-upload";
          if (waiting) {
            const method = scenario === "pending-save" ? "PUT" : "POST";
            inFlightPath = `${portal.apiPath}/${scenario === "pending-save" ? "submission" : "attachments"}`;
            let releaseRequest!: () => void;
            const held = new Promise<void>(resolve => { releaseRequest = resolve; });
            unblock = releaseRequest;
            await page.route(inFlightPath, async route => {
              if (route.request().method() !== method) return route.fallback();
              writes++;
              await held;
              await route.continue().catch(() => { /* A reload may have ended this actual request. */ });
            });
            pendingResponse = page.waitForResponse(
              r => r.request().method() === method && new URL(r.url()).pathname === inFlightPath,
              { timeout: 90_000 },
            ).then(r => r.status(), () => 0);
            if (scenario === "pending-save") await save.click();
            else {
              await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
              await page.getByLabel(uploadLabel).setInputFiles({
                name: "synthetic-release-attachment.csv", mimeType: "text/csv",
                buffer: Buffer.from("item,amount\nexample,10\n"),
              });
            }
            await expect.poll(() => writes, { timeout: 8_000 }).toBe(1);
          }

          // Only after a mounted old screen and actual fixture observations
          // do product result classifications begin.
          stage = "release";
          if (scenario === "offline-draft") {
            release.setOffline(true);
            await context.setOffline(true);
            const offline = await page.evaluate(async () => {
              try {
                await fetch("/runtime-version.json", { cache: "no-store" });
                return { offline: !navigator.onLine, failed: false };
              } catch { return { offline: !navigator.onLine, failed: true }; }
            });
            expect(offline).toEqual({ offline: true, failed: true });
            release.publish();
            await page.clock.fastForward(301_000);
            const offlineFields = await formValues();
            const offlineStable = release.documents.length === initialDocuments && await sha() === OLD_RELEASE && full(offlineFields);
            evidence("offline-retains-input", offlineStable ? "PASS" : "FAIL", {
              ...offline, fields: offlineFields, navigationCount: release.documents.length - initialDocuments,
              oldVersion: await sha() === OLD_RELEASE, screenshot: await screenshot("offline"),
            });
            release.setOffline(false);
            await context.setOffline(false);
          } else release.publish();

          const update = await detectPublishedRelease(page, release);
          const expectedNotice = locale === "zh" ? /有新版本/u : /A new version/u;
          const noticeOk = update.naturalCheck && !!update.notice && expectedNotice.test(update.notice);
          if (update.notice) await page.locator(".runtime-update").scrollIntoViewIfNeeded().catch(() => {});
          evidence("natural-version-notice", noticeOk ? "PASS" : "FAIL", {
            naturalCheck: update.naturalCheck, naturalReads: update.naturalReads.length,
            newVersionReads: update.naturalReads.filter(r => r.sha === NEW_RELEASE).length,
            notice: clean(update.notice), screenshot: await screenshot("release-notice"),
          });
          if (update.notice) {
            const notice = page.locator(".runtime-update");
            await save.scrollIntoViewIfNeeded();
            const geometry = await notice.evaluate(el => ({
              position: getComputedStyle(el).position,
              scrollWidth: document.documentElement.scrollWidth,
              viewport: innerWidth,
            }));
            const bar = await notice.boundingBox();
            const action = await save.boundingBox();
            const overlaps = Boolean(bar && action
              && bar.x < action.x + action.width && action.x < bar.x + bar.width
              && bar.y < action.y + action.height && action.y < bar.y + bar.height);
            const fits = geometry.viewport === 360 && geometry.scrollWidth <= geometry.viewport && geometry.position === "static" && !overlaps;
            evidence("narrow-without-obstruction", fits ? "PASS" : "FAIL", {
              ...geometry, overlaps, screenshot: await screenshot("narrow-layout"),
            });
          } else evidence("narrow-without-obstruction", "UNVERIFIED", { reason: "No natural version notice" });
          const during = await formValues();
          const stayed = release.documents.length === initialDocuments && await sha() === OLD_RELEASE && full(during);
          evidence("no-forced-refresh", stayed ? "PASS" : "FAIL", {
            fields: during, navigationCount: release.documents.length - initialDocuments,
            oldVersion: await sha() === OLD_RELEASE, assetFailures: release.assetFailures.length,
          });

          if (scenario === "draft" && update.notice) {
            stage = "unconfirmed-preservation";
            // A browser may reject draft storage writes. Only the existing
            // tab-draft keys are blocked in this synthetic test; identity,
            // session, and other storage remain untouched.
            await page.evaluate(() => {
              const original = Storage.prototype.setItem;
              Storage.prototype.setItem = function (key, value) {
                if (key.startsWith("ckdraft.v1.")) throw new DOMException("Test draft storage unavailable", "QuotaExceededError");
                original.call(this, key, value);
              };
              window.addEventListener("witness-restore-draft-storage", () => { Storage.prototype.setItem = original; }, { once: true });
            });
            try {
              const latest = "Synthetic latest note with unconfirmed preservation";
              await note.fill(latest);
              const documents = release.documents.length;
              const action = await chosen(false);
              const expected = locale === "zh"
                ? "无法确认当前草稿已保留。请先完成或复制内容后再刷新。"
                : "Draft preservation could not be confirmed. Finish or copy your changes before refreshing.";
              const stays = release.documents.length === documents && await sha() === OLD_RELEASE
                && await note.inputValue({ timeout: 2_000 }).catch(() => "") === latest;
              const refused = action.clicked && action.dialogs.length === 1 && action.dialogs[0]?.type === "alert"
                && action.dialogs[0]?.text === expected && stays;
              evidence("unconfirmed-preservation-blocks-refresh", refused ? "PASS" : "FAIL", {
                dialogs: action.dialogs.map(d => ({ type: d.type, text: clean(d.text) })), stays,
                navigationCount: release.documents.length - documents, screenshot: await screenshot("unconfirmed-preservation"),
              });
            } finally {
              await page.evaluate(() => window.dispatchEvent(new Event("witness-restore-draft-storage")));
            }
            // Ordinary subsequent editing can safely resume with storage
            // restored; the later approved-refresh test checks this content.
            await note.fill(statement);
          }

          if (waiting) {
            stage = "pending-write";
            const busy = (await page.locator("main.portal").getAttribute("data-refresh-busy").catch(() => null)) === "true";
            const pending = await records(page);
            // The empty list intentionally has a muted placeholder; it is
            // not a confirmed attachment. Check real items and the live
            // ordinary upload state, not the count of placeholder elements.
            const uploadProgress = page.getByRole("status").filter({ hasText: locale === "zh" ? "正在上传，请保留此页。" : "Uploading. Keep this page open." });
            const uploading = scenario === "pending-upload" && await uploadProgress.isVisible();
            const actualAttachmentItems = await page.locator(".attachments li:not(.muted)").count();
            const noPrematureSuccess = scenario === "pending-save"
              ? await saved.count() === 0 && pending.submissions[0]?.principal === baseline.submissions[0]?.principal
              : pending.attachments.length === 0 && actualAttachmentItems === 0 && uploading
                && await page.locator(".attachments li").filter({ hasText: "synthetic-release-attachment.csv" }).count() === 0;
            const noPremature = busy && noPrematureSuccess && writes === 1;
            evidence("pending-write-not-success", noPremature ? "PASS" : "FAIL", {
              busy, requests: writes, submissions: pending.submissions.length, attachments: pending.attachments.length,
              actualAttachmentItems, uploadProgress: uploading ? clean(await uploadProgress.innerText()) : null,
              savedNotice: await saved.count() > 0, screenshot: await screenshot("pending"),
            });
            if (update.notice) {
              const documents = release.documents.length;
              const control = page.locator(".runtime-update button");
              await control.scrollIntoViewIfNeeded();
              const disabled = await control.isDisabled();
              const bbox = await control.boundingBox();
              const warning = await page.locator(".runtime-update").getByText(
                locale === "zh" ? "请等待当前保存或上传结束后再刷新。" : "Wait for any current saving or uploading to finish before refreshing.",
                { exact: true },
              ).isVisible();
              const dialogs: string[] = [];
              const listener = async (dialog: import("@playwright/test").Dialog) => { dialogs.push(dialog.type()); await dialog.dismiss(); };
              page.on("dialog", listener);
              // Real pointer click on the visible native disabled control;
              // no force activation or fabricated DOM event.
              try { if (bbox) await page.mouse.click(bbox.x + bbox.width / 2, bbox.y + bbox.height / 2); }
              finally { page.off("dialog", listener); }
              const blocked = disabled && warning && Boolean(bbox) && dialogs.length === 0
                && release.documents.length === documents && await sha() === OLD_RELEASE;
              evidence("refresh-blocked-during-write", blocked ? "PASS" : "FAIL", {
                disabled, warning, clicked: Boolean(bbox), dialogs,
                navigationCount: release.documents.length - documents, screenshot: await screenshot("pending-notice"),
              });
            } else evidence("refresh-blocked-during-write", "UNVERIFIED", { reason: "No natural version notice" });

            unblock?.(); unblock = undefined;
            const status = await pendingResponse!;
            if (inFlightPath) await page.unroute(inFlightPath);
            const confirmed = await records(page);
            const actual = scenario === "pending-save" ? rowMatches(confirmed) : confirmed.attachments.length === 1
              && confirmed.attachments[0]?.file_name === "synthetic-release-attachment.csv";
            const completion = scenario === "pending-save" ? saved
              : page.locator(".attachments li:not(.muted)").filter({ hasText: "synthetic-release-attachment.csv" });
            let uiConfirmed = false;
            try { await completion.first().waitFor({ state: "visible", timeout: 8_000 }); uiConfirmed = true; } catch { /* observe missing confirmation */ }
            evidence("ordinary-write-completion", status === 200 && actual && uiConfirmed && writes === 1 ? "PASS" : "FAIL", {
              response: status, requests: writes, submissions: confirmed.submissions.length,
              attachments: confirmed.attachments.length, readbackMatches: actual, uiConfirmed,
              screenshot: await screenshot("write-result"),
            });
          } else if (update.notice) {
            stage = "cancel";
            const documents = release.documents.length;
            const action = await chosen(false);
            const retained = await formValues();
            const afterCancel = await records(page);
            const unchanged = afterCancel.submissions.length === baseline.submissions.length
              && afterCancel.submissions[0]?.id === baseline.submissions[0]?.id
              && afterCancel.submissions[0]?.status === baseline.submissions[0]?.status
              && afterCancel.submissions[0]?.principal === baseline.submissions[0]?.principal
              && afterCancel.submissions[0]?.statement === baseline.submissions[0]?.statement
              && afterCancel.attachments.length === baseline.attachments.length;
            evidence("cancel-refresh", action.clicked && action.dialogs.some(d => d.type === "confirm")
              && release.documents.length === documents && full(retained) && unchanged && await sha() === OLD_RELEASE ? "PASS" : "FAIL", {
              dialogs: action.dialogs.map(d => ({ type: d.type, text: clean(d.text) })), fields: retained, unchanged,
              navigationCount: release.documents.length - documents, screenshot: await screenshot("cancel"),
            });
          } else {
            evidence("cancel-refresh", "UNVERIFIED", { reason: "No natural version notice" });
          }

          // The request (if any) has been released before any intentional reload.
          stage = "refresh";
          let usedManual = false;
          if (scenario === "verification-refresh") {
            // The actual dedicated control, not the generic release button.
            const clickDedicated = async (accept: boolean) => {
              const dialogs: Array<{ type: string; text: string | null }> = [];
              const listener = async (dialog: import("@playwright/test").Dialog) => {
                dialogs.push({ type: dialog.type(), text: clean(dialog.message()) });
                if (accept) await dialog.accept(); else await dialog.dismiss();
              };
              page.on("dialog", listener);
              let clicked = false;
              try {
                await dedicatedRefresh.click({ timeout: 5_000 });
                clicked = true;
                if (accept) await waitForNew();
              } catch { /* observed refusal or missing control */ }
              finally { page.off("dialog", listener); }
              return { clicked, dialogs };
            };
            const before = release.documents.length;
            const canceled = await clickDedicated(false);
            const kept = await formValues();
            evidence("dedicated-refresh-cancel", canceled.clicked && canceled.dialogs.some(d => d.type === "confirm")
              && release.documents.length === before && full(kept) && await sha() === OLD_RELEASE ? "PASS" : "FAIL", {
              ...canceled, fields: kept, screenshot: await screenshot("dedicated-cancel"),
            });
            allowVerificationWidget = true;
            const accepted = await clickDedicated(true);
            const reached = await sha() === NEW_RELEASE;
            evidence("approved-dedicated-refresh", accepted.clicked && reached && release.documents.length === before + 1 ? "PASS" : "FAIL", {
              ...accepted, reached, navigationCount: release.documents.length - before,
            });
          } else if (await page.locator(".runtime-update button").isVisible()) {
            const before = release.documents.length;
            const action = await chosen(true);
            const reached = await sha() === NEW_RELEASE;
            evidence("approved-banner-refresh", action.clicked && reached && release.documents.length === before + 1 ? "PASS" : "FAIL", {
              dialogs: action.dialogs.map(d => ({ type: d.type, text: clean(d.text) })), reached,
              navigationCount: release.documents.length - before,
            });
          } else evidence("approved-banner-refresh", "UNVERIFIED", { reason: "No natural version notice" });
          if (await sha() !== NEW_RELEASE) {
            usedManual = true;
            const result = await manuallyRefresh();
            evidence("ordinary-browser-refresh", result.reached ? "PASS" : "FAIL", result);
          }

          const reachedNew = await sha() === NEW_RELEASE;
          let visible = reachedNew && await ordinaryVisible();
          let reverified = false;
          if (reachedNew && !visible && await page.getByLabel(locale === "zh" ? "姓名 / 名称" : "Name / organization").isVisible()) {
            // Normal same-account verification, not a bypass or artificial
            // session. The new screen may require it after a long suspension.
            stage = "ordinary-reverification";
            try {
              await fillIdentity(page, portal, locale);
              const response = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, locale).click());
              reverified = response.status() === 200;
              visible = reverified && await ordinaryVisible();
            } catch { visible = false; }
          }
          stage = "readback";
          const after = await records(page);
          const restored = await formValues();
          const persisted = scenario === "pending-save" ? rowMatches(after)
            : scenario === "pending-upload" ? after.submissions.length === 1 && after.submissions[0]?.status === "draft"
              && after.attachments.length === 1 && after.attachments[0]?.file_name === "synthetic-release-attachment.csv"
            : after.submissions.length === baseline.submissions.length
              && after.submissions[0]?.principal === baseline.submissions[0]?.principal
              && after.submissions[0]?.statement === baseline.submissions[0]?.statement;
          const retained = reachedNew && visible && full(restored) && persisted;
          evidence("new-version-content-readback", retained ? "PASS" : "FAIL", {
            usedManual, reverified, reachedNew, visible, fields: restored, submissions: after.submissions.length,
            attachments: after.attachments.length, persisted, navigationCount: release.documents.length - initialDocuments,
            assetFailures: release.assetFailures.length, screenshot: await screenshot("new-version"),
          });
          if (retained && scenario !== "pending-save") {
            stage = "normal-resumed-save";
            let saveStatus = 0;
            try { saveStatus = (await responseFor(page, "PUT", `${portal.apiPath}/submission`, () => save.click())).status(); }
            catch { /* the normal save action did not produce an observed response */ }
            const readback = await records(page);
            evidence("normal-resumed-draft-save", saveStatus === 200 && rowMatches(readback) ? "PASS" : "FAIL", {
              status: saveStatus, matching: rowMatches(readback), submissions: readback.submissions.length,
              attachments: readback.attachments.length, screenshot: await screenshot("resumed-save"),
            });
          } else if (!retained && scenario !== "pending-save") {
            evidence("normal-resumed-draft-save", "UNVERIFIED", { reason: "New page did not retain all input" });
          }
        } catch {
          // Don't print URLs, fixture access material, or network headers.
          // A setup/readback/manifest error is not a verified product result.
          evidence(stage, "INVALID", { reason: "Evidence prerequisite did not complete", screenshot: await screenshot("invalid") });
        } finally {
          unblock?.();
          release?.setOffline(false);
          await context.setOffline(false).catch(() => {});
          if (inFlightPath) await page.unroute(inFlightPath).catch(() => {});
          await testInfo.attach("filing-release-observations", { body: JSON.stringify({ locale, scenario, rows }), contentType: "application/json" });
        }
        const required = [
          "natural-version-notice", "narrow-without-obstruction", "no-forced-refresh", "new-version-content-readback",
          ...(scenario === "offline-draft" ? ["offline-retains-input"] : []),
          ...(scenario === "verification-refresh"
            ? ["ordinary-old-page-refill-before-release", "dedicated-refresh-entry", "cancel-refresh", "dedicated-refresh-cancel", "approved-dedicated-refresh"]
            : ["approved-banner-refresh"]),
          ...(scenario === "draft" || scenario === "offline-draft" ? ["cancel-refresh"] : []),
          ...(scenario === "draft" ? ["unconfirmed-preservation-blocks-refresh"] : []),
          ...(scenario === "pending-save" || scenario === "pending-upload"
            ? ["pending-write-not-success", "refresh-blocked-during-write", "ordinary-write-completion"] : []),
          ...(scenario !== "pending-save" ? ["normal-resumed-draft-save"] : []),
        ];
        // No expected-failure convention, missing check, or unreadable
        // fixture result can pass the formal regression.
        expect(rows.filter(row => row.verdict !== "PASS")).toHaveLength(0);
        expect(required.every(check => rows.some(row => row.check === check && row.verdict === "PASS"))).toBe(true);
      });
    }
  }
});
