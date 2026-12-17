/**
 * Read-only startup meter. A browser profile lives only for the current run.
 * Do not add Playwright traces, HAR, screenshots, storageState, or raw network logs.
 */
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const LIVE = "https://l.maplayer.top";
const SIGN_IN_HOSTS = new Set(["https://auth.maplayer.top", "https://o.maplayer.top"]);
const NETWORK = {
  weak: { latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000 },
  "4g-profile": { latency: 80, downloadThroughput: 1_250_000, uploadThroughput: 250_000 },
};
const VIEW = { mobile: { width: 375, height: 812 }, desktop: { width: 1440, height: 900 } };
const GROUPS = ["login", "workspace", "workspaceWarm", "editor", "editorWarm"];
const LOGIN_FIELD = 'input[type=email]:visible,input[name=username]:visible,input[autocomplete=username]:visible,input[type=password]:visible';
const FIRST_BOOK = ".workbook-card .card-main:visible, button.list-row:visible";
const FIRST_CELL = ".rgCell:not(.disabled):visible";
const CELL_INPUT = "revogr-data input:visible, revogr-data textarea:visible, revo-grid input:visible, revo-grid textarea:visible";
const WORKSPACE = /^qa-[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u;

export function options(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: "string", default: "public" },
      base: { type: "string", default: LIVE },
      workspace: { type: "string" },
      device: { type: "string", default: "mobile" },
      profile: { type: "string", default: "weak" },
      samples: { type: "string", default: "3" },
    },
  });
  const u = new URL(values.base);
  const local = u.protocol === "http:" && u.hostname === "127.0.0.1" && !!u.port;
  if ((!local && u.origin !== LIVE) || u.pathname !== "/" || u.search || u.hash || u.username || u.password) throw new Error();
  if (!["public", "guided"].includes(values.mode) || !Object.hasOwn(VIEW, values.device) || !Object.hasOwn(NETWORK, values.profile)) throw new Error();
  if (!/^[1-5]$/u.test(values.samples)) throw new Error();
  if (values.mode === "guided" ? !WORKSPACE.test(values.workspace ?? "") : values.workspace !== undefined) throw new Error();
  return { ...values, base: u.origin, local, samples: Number(values.samples) };
}

function httpKind(url, type) {
  const path = url.pathname;
  if (path === "/api/auth/token") return "token";
  if (path === "/api/session/workspaces") return "workspace-list";
  if (path === "/api/session/startup-workspace") return "workspace-startup";
  if (path === "/api/session/switch-workspace") return "scope";
  if (type === "Document" && path === "/auth/callback") return "callback-document";
  if (type === "Document" && path.endsWith("/authorize")) return "authorize-document";
  if (type === "Document") return "document";
  return "asset-or-other";
}

/** Store timings and fixed labels only, never request strings, payloads, or headers. */
export function collectStartup(cdp) {
  const active = new Map();
  const completed = [];
  const ws = [];
  cdp.on("Network.requestWillBeSent", event => {
    const u = new URL(event.request.url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    const prior = active.get(event.requestId);
    if (prior && event.redirectResponse) finish(prior, event.timestamp, event.redirectResponse.encodedDataLength);
    const entry = {
      kind: httpKind(u, event.type), doc: event.type === "Document",
      start: event.wallTime * 1000, rawStart: event.timestamp, bytes: 0, end: null,
    };
    active.set(event.requestId, entry);
    completed.push(entry);
  });
  function finish(row, timestamp, bytes) {
    row.end = row.start + (timestamp - row.rawStart) * 1000;
    row.bytes = Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  }
  cdp.on("Network.loadingFinished", event => {
    const row = active.get(event.requestId);
    if (row) finish(row, event.timestamp, event.encodedDataLength);
    active.delete(event.requestId);
  });
  cdp.on("Network.loadingFailed", event => { active.delete(event.requestId); });
  cdp.on("Network.webSocketWillSendHandshakeRequest", event => { ws.push(["wss", event.timestamp]); });
  cdp.on("Network.webSocketFrameSent", event => { ws.push(["frame", event.timestamp]); });

  return (start, end) => {
    const inWindow = at => at >= start - 3 && at <= end + 3;
    const rows = completed.filter(r => inWindow(r.start));
    const reference = rows[0] ?? completed.at(-1);
    const socketEvents = reference ? ws.filter(([, raw]) => inWindow(reference.start + (raw - reference.rawStart) * 1000)) : [];
    const responseBytes = completed.reduce((sum, r) => r.end !== null && inWindow(r.end) ? sum + r.bytes : sum, 0);
    return {
      ms: end - start, responseBytes, httpRequests: rows.length,
      documentRequests: rows.filter(r => r.doc).length,
      wssHandshakes: socketEvents.filter(([kind]) => kind === "wss").length,
      wssFramesSent: socketEvents.filter(([kind]) => kind === "frame").length,
      // Kinds/offsets of known gates are enough to audit serial legs without logging request details.
      gates: rows.filter(r => r.kind !== "asset-or-other").map(r => ({
        kind: r.kind, atMs: Math.max(0, Math.round(r.start - start)),
        receivedMs: r.end === null || r.end > end ? null : Math.round(r.end - start),
      })),
    };
  };
}

function inside(page, opts) {
  const loc = new URL(page.url());
  const root = "/w/" + opts.workspace;
  if (loc.origin !== opts.base || !(loc.pathname === root || loc.pathname.startsWith(root + "/"))) throw new Error();
}

async function workspacePicker(page, opts) {
  const panel = page.locator(".mobile-bar button").first();
  // Desktop/mobile render the same picker inside different shells.
  if (opts.device === "mobile") await panel.click();
  const toggle = page.locator(".workspace-name:visible").first();
  await toggle.click();
  const row = page.locator(".workspace-row:visible").first();
  await row.waitFor({ state: "visible" });
  if (!await row.isEnabled()) throw new Error();
  inside(page, opts);
  const at = Date.now();
  await toggle.click();
  if (opts.device === "mobile") await panel.click();
  return at;
}

async function editorReady(page, opts) {
  inside(page, opts);
  // Use a synthetic workbook with a first row and a normal editable text field.
  const cell = page.locator(FIRST_CELL).filter({ hasText: /\S/u }).first();
  await cell.waitFor({ state: "visible" });
  const readAt = Date.now();
  await cell.dblclick();
  const field = page.locator(CELL_INPUT).first();
  await field.waitFor({ state: "visible" });
  if (!await field.isEditable()) throw new Error();
  inside(page, opts);
  const editAt = Date.now();
  // Deliberately never type anything or submit an edit.
  await page.keyboard.press("Escape");
  return { readAt, editAt };
}

export async function readSample(browser, opts, hooks = {}) {
  // Only the isolated test harness may drive its fake IdP. Production sign-in stays manual.
  if (hooks.onLogin && !opts.local) return { ok: false, failedStage: "configuration-or-browser" };
  const context = await browser.newContext({ viewport: VIEW[opts.device], locale: "zh-CN", serviceWorkers: "block" });
  let stage = "browser";
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(35_000);
    let callback = null;
    page.on("framenavigated", frame => {
      if (frame !== page.mainFrame()) return;
      const u = new URL(frame.url());
      if (u.origin === opts.base && u.pathname === "/auth/callback") callback = Date.now();
    });
    const cdp = await context.newCDPSession(page);
    const measure = collectStartup(cdp);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { ...NETWORK[opts.profile], offline: false });
    stage = "login";
    const start = Date.now();
    await page.goto(opts.base + "/", { waitUntil: "commit", timeout: 40_000 });
    await page.locator(LOGIN_FIELD).first().waitFor({ state: "visible" });
    const loginOrigin = new URL(page.url()).origin;
    if (!(opts.local ? loginOrigin === opts.base : SIGN_IN_HOSTS.has(loginOrigin))) throw new Error();
    const row = { login: measure(start, Date.now()) };
    if (opts.mode === "public") return { ok: true, row };

    stage = "workspace";
    if (hooks.onLogin) await hooks.onLogin(page);
    else console.error("请在刚打开的临时浏览器中手动登录本次合成账号；不要在终端输入登录信息。");
    // Fresh multi-workspace logins may offer the authorized picker before opening
    // any database. Single-workspace and older versions still open directly.
    const earlyChoice = page.locator(`.workspace-startup .workspace-row[data-workspace-choice="${opts.workspace}"]:enabled:visible`);
    const branch = await Promise.race([
      earlyChoice.waitFor({ state: "visible", timeout: 180_000 }).then(() => "picker"),
      page.waitForURL(url => url.origin === opts.base && url.pathname === "/w/" + opts.workspace, { timeout: 180_000 }).then(() => "direct"),
    ]);
    let selectedAt = null;
    let earlyReady = null;
    if (branch === "picker") {
      if (page.url() !== opts.base + "/") throw new Error();
      earlyReady = Date.now();
      selectedAt = earlyReady;
      await earlyChoice.click();
    }
    await page.waitForURL(url => url.origin === opts.base && url.pathname === "/w/" + opts.workspace, { timeout: 180_000 });
    if (callback === null) throw new Error();
    inside(page, opts);
    const ready = earlyReady ?? await workspacePicker(page, opts);
    row.workspace = measure(callback, ready);

    stage = "editor";
    const book = page.locator(FIRST_BOOK).first();
    await book.waitFor({ state: "visible" });
    inside(page, opts);
    const openAt = Date.now();
    await book.click();
    const cold = await editorReady(page, opts);
    row.editor = {
      ...measure(openAt, cold.editAt), readMs: cold.readAt - openAt,
      callbackToEditMs: cold.editAt - callback,
      workspaceChoiceToWorkbookMs: openAt - (selectedAt ?? ready),
    };

    stage = "editorWarm";
    const warmAt = Date.now();
    await page.reload({ waitUntil: "commit", timeout: 40_000 });
    const warm = await editorReady(page, opts);
    row.editorWarm = { ...measure(warmAt, warm.editAt), readMs: warm.readAt - warmAt };

    stage = "workspaceWarm";
    const homeAt = Date.now();
    await page.goto(opts.base + "/w/" + opts.workspace, { waitUntil: "commit", timeout: 40_000 });
    inside(page, opts);
    row.workspaceWarm = measure(homeAt, await workspacePicker(page, opts));
    return { ok: true, row };
  } catch {
    return { ok: false, failedStage: stage };
  } finally {
    await context.close();
  }
}

export function summarizeStartup(samples) {
  const med = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  const result = {};
  for (const group of GROUPS) {
    const rows = samples.map(s => s[group]).filter(Boolean).sort((a, b) => a.ms - b.ms);
    if (!rows.length) continue;
    const numbers = Object.keys(rows[0]).filter(key => typeof rows[0][key] === "number");
    const median = Object.fromEntries(numbers.map(key => [key, med(rows.map(r => r[key]))]));
    result[group] = { median, timesMs: rows.map(r => r.ms), representativeGates: rows[Math.floor(rows.length / 2)].gates };
  }
  return result;
}

async function readRelease(opts) {
  const response = await fetch(opts.base + "/runtime-version.json", {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error();
  const result = await response.json();
  if (typeof result.sha === "string" && /^[0-9a-f]{40}$/u.test(result.sha)) return result.sha;
  if (opts.local) return null;
  throw new Error();
}

async function main() {
  // Debug modes can log requests/actions. Fail before making any request, including version checks.
  if (["DEBUG", "PWDEBUG", "NODE_DEBUG", "NODE_DEBUG_NATIVE"].some(key => process.env[key])) throw new Error();
  const opts = options(process.argv.slice(2));
  const release = await readRelease(opts);
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ headless: opts.mode === "public" });
  try {
    const samples = [];
    for (let i = 0; i < opts.samples; i++) {
      const result = await readSample(browser, opts);
      if (!result.ok) {
        console.log(JSON.stringify({ ok: false, stage: result.failedStage, sample: i + 1 }));
        process.exitCode = 1;
        return;
      }
      samples.push(result.row);
    }
    if (await readRelease(opts) !== release) {
      console.log('{"ok":false,"stage":"release-changed"}');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ ok: true, release, mode: opts.mode,
      device: opts.device, profile: opts.profile, samples: opts.samples, results: summarizeStartup(samples),
    }));
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    console.log('{"ok":false,"stage":"configuration-or-browser"}');
    process.exitCode = 1;
  });
}

