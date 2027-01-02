import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const base = "https://l.maplayer.top";
const idp = "https://o.maplayer.top";
const loginOrigins = [idp, "https://auth.maplayer.top"];
const pageOptions = { locale: "zh-CN", timezoneId: "America/Phoenix", viewport: { width: 1280, height: 800 } };

export function checkWindow(now = Date.now()) {
  // Include the entire job budget before the maintenance window (MST is UTC-7).
  const minutes = (Math.floor(now / 60000) + 17 * 60) % 1440;
  assert(minutes < 12 * 60 + 5 || minutes >= 13 * 60 + 30);
}

export function batch(raw) {
  const rows = JSON.parse(raw);
  assert(Array.isArray(rows) && [2, 9].includes(rows.length));
  const users = rows.map(({ email, pass, activationUrl }) => {
    assert(/^qa-onboard-[a-z0-9-]{1,24}@qa\.maplayer\.top$/.test(email));
    assert(typeof pass === "string" && pass.length >= 16);
    const url = new URL(activationUrl);
    assert(url.origin === idp && !url.username && !url.password);
    return { email, pass, activationUrl, slug: email.split("@")[0] };
  });
  assert(new Set(users.map(u => u.email)).size === users.length);
  assert(new Set(users.map(u => u.activationUrl)).size === users.length);
  return users;
}

async function fresh(browser) {
  const page = await browser.newPage(pageOptions);
  page.setDefaultTimeout(45000);
  await page.context().addCookies([{ name: "mp_lang", value: "zh", url: base }]);
  return page;
}

function verifyLogin(page) {
  assert(loginOrigins.includes(new URL(page.url()).origin));
}

export async function activate(browser, user) {
  const page = await fresh(browser);
  try {
    await page.goto(user.activationUrl, { waitUntil: "domcontentloaded" });
    const fields = page.locator("input[type=password]:visible");
    await fields.first().waitFor();
    verifyLogin(page);
    const email = page.locator("input[type=email]");
    if (await email.isVisible()) await email.fill(user.email);
    for (const input of await fields.all()) await input.fill(user.pass);
    await page.locator("button[type=submit]").click();
    await page.locator(".done").waitFor();
  } finally {
    await page.context().close();
  }
}

const paths = new Map([
  ["/api/auth/token", "token"], ["/api/session/startup-workspace", "startup"],
  ["/api/pro-trial/accounts", "accounts"], ["/api/pro-trial/preview", "preview"],
  ["/api/pro-trial/start", "accepted"], ["/api/session/workspaces", "list"],
  ["/api/session/switch-workspace", "switch"],
  ["/api/session/workspace-selection-receipts/v1/status", "receiptStatus"],
  ["/api/session/workspace-selection-receipts/v1/switch", "receiptSwitch"],
]);

// Only fixed labels and timing numbers leave the browser. Never emit exceptions,
// Playwright diagnostics, network URLs, response bodies or authentication data.
export async function measure(browser, user, index, release, sync) {
  const page = await fresh(browser);
  const marks = {};
  let start;
  const mark = key => { marks[key] ??= Math.round(performance.now() - start); };
  let success = false;
  try {
    await page.goto(base + "/auth/login", { waitUntil: "commit" });
    const email = page.locator('input[type=email],input[name=email],input[name=username],input[autocomplete=username],input[name=login]').first();
    await email.waitFor();
    verifyLogin(page);
    await email.fill(user.email);
    const pw = page.locator("input[type=password]:visible").first();
    if (!await pw.isVisible()) await email.press("Enter");
    await pw.waitFor();
    verifyLogin(page);
    await pw.fill(user.pass);
    page.on("response", async response => {
      const url = new URL(response.url());
      if (url.origin !== base || !response.ok()) return;
      if (response.request().resourceType() === "document") mark("callback");
      const key = paths.get(url.pathname);
      if (key) mark(key);
      if (url.pathname.startsWith("/api/pro-trial/jobs/")) {
        const job = await response.json().catch(() => null);
        if (job?.state === "succeeded" && job.result?.slug === user.slug) mark("provisioned");
      }
    });
    page.on("websocket", socket => {
      mark("socketStart");
      socket.on("framereceived", () => {
        mark("socket");
        if (marks.receiptSwitch !== undefined || marks.switch !== undefined) mark("frameAfterSwitch");
      });
    });
    await sync.login();
    checkWindow();
    marks.loginEpochMs = Date.now();
    start = performance.now();
    await pw.press("Enter");
    const create = page.getByRole("button", { name: "新建工作区", exact: true });
    await create.waitFor();
    mark("createReady");
    assert(new URL(page.url()).origin === base);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.buildSha?.slice(0, 8)), release);
    await create.click();
    await page.getByPlaceholder("litigation").waitFor();
    await page.locator(".field input[type=text]").first().fill("QA onboarding");
    await page.getByPlaceholder("litigation").fill(user.slug);
    await page.locator("input[type=checkbox]").first().check();
    const submit = page.locator("button.confirm[type=submit]");
    await submit.click({ trial: true });
    mark("submitReady");
    await sync.submit();
    checkWindow();
    mark("submit");
    marks.submitEpochMs = Date.now();
    marks.pairWaitMs = marks.submit - marks.submitReady;
    await submit.click();
    const blank = page.getByRole("button", { name: /空白工作簿/ }).first();
    await blank.click({ trial: true, timeout: 300000 });
    assert.equal(new URL(page.url()).pathname.split("/")[2], user.slug);
    mark("usable");
    await blank.click();
    await page.locator("revo-grid").first().waitFor({ timeout: 90000 });
    mark("grid");
    await page.locator("revo-grid .rgHeaderCell, revo-grid revogr-header").first().waitFor();
    mark("header");
    assert(marks.provisioned >= marks.submit && marks.usable >= marks.provisioned);
    success = true;
  } finally {
    console.log(JSON.stringify({ index, success, marks }));
    await page.context().close();
  }
}

// A failed participant releases its partner even if it fails before login.
export async function runScenarios(users, visit) {
  assert([2, 9].includes(users.length));
  let offset = 0;
  for (const size of users.length === 2 ? [1, 1] : [1, 1, 1, 1, 1, 2, 2]) {
    let failed = false;
    const gates = [];
    function barrier() {
      const gate = Promise.withResolvers();
      gates.push(gate);
      let ready = 0;
      return async () => {
        if (++ready === size) gate.resolve();
        await gate.promise;
        assert(!failed);
      };
    }
    const sync = { login: barrier(), submit: barrier() };
    await Promise.all(users.slice(offset, offset + size).map(async (user, i) => {
      try {
        await visit(user, offset + i + 1, sync);
      } catch {
        failed = true;
        for (const gate of gates) gate.resolve();
      }
    }));
    assert(!failed);
    offset += size;
  }
}

async function run() {
  const users = batch(process.env.JIJI_ONBOARD_BATCH);
  delete process.env.JIJI_ONBOARD_BATCH;
  const release = process.env.EXPECT_RELEASE;
  assert(/^[a-f0-9]{8}$/.test(release));
  checkWindow();
  const browser = await chromium.launch();
  try {
    for (const user of users) await activate(browser, user);
    console.log("Activation complete");
    await runScenarios(users, (user, index, sync) => measure(browser, user, index, release, sync));
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(() => { console.log("Onboarding measurement incomplete"); process.exitCode = 1; });
}
