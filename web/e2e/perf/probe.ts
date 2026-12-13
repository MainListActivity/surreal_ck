import { capture, viewport } from "./viewport";
import { chromium, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { loginWithPassword } from "../prod-qa/helpers/auth";
import { qaEnv } from "../prod-qa/helpers/env";
import { blocking, summarize, type Sample } from "./metrics";
import { earlyScreens, preview } from "./preview";

const origin = "https://l.maplayer.top";
const cards = ".workbook-card .card-main, .workspace-content button.list-row";
const anon = [
  ["marketing", "https://www.maplayer.top/", "h1"],
  ["discover", origin + "/discover", "main.discover h1"],
  ["login", origin + "/auth/login?signedOut=1", "h1"],
  ["form", origin + "/form", ".placeholder"],
  ["success", origin + "/form-success", ".placeholder"],
  ["root", origin + "/", 'input[type="password"]:visible'],
] as const;
type Target = readonly [string, string, string];
const qa = process.argv[2] === "qa";
let stage = 0;
const result: Record<string, ReturnType<typeof summarize>> = {};
const devices = ["desktop", "mobile"] as const;

async function sample(page: Page, [key, url, selector]: Target, mobile: boolean, first: boolean, html?: string): Promise<Sample> {
  await page.goto("about:blank");
  const cdp = await page.context().newCDPSession(page);
  const scripts = new Set<string>();
  let requests = 0, js = 0, broken = false;
  const onError = () => { broken = true; };
  page.on("pageerror", onError);
  try {
    if (html) await page.route(url, route => route.fulfill({ contentType: "text/html", body: html }));
    await cdp.send("Network.enable");
    await cdp.send("Network.clearBrowserCache");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Emulation.setDeviceMetricsOverride", viewport(mobile));
    if (mobile) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false, latency: 150, downloadThroughput: 200000, uploadThroughput: 93750,
      });
    }
    cdp.on("Network.requestWillBeSent", e => {
      if (!/^https?:/u.test(e.request.url)) return;
      requests++;
      if (e.type === "Script" || /\.m?js$/u.test(new URL(e.request.url).pathname)) scripts.add(e.requestId);
    });
    cdp.on("Network.responseReceived", e => {
      if (scripts.has(e.requestId) && (e.response.status >= 400 || e.response.mimeType.includes("html"))) broken = true;
    });
    cdp.on("Network.loadingFinished", e => {
      if (scripts.delete(e.requestId)) js += e.encodedDataLength;
    });
    cdp.on("Network.loadingFailed", e => {
      if (scripts.delete(e.requestId) && !(key === "root" && e.canceled)) broken = true;
    });
    const response = await page.goto(url, { waitUntil: "commit", timeout: 30000 });
    if (!response?.ok()) throw Error();
    if (key === "root") await page.waitForURL(/^https:\/\/(o|auth)\.maplayer\.top\//u, { waitUntil: "commit", timeout: 35000 });
    await page.locator(selector).first().waitFor({ timeout: 25000 });
    const ready = await page.evaluate(() => performance.now());
    await page.waitForTimeout(4000);
    for (let i = 0; i < 40 && scripts.size; i++) await page.waitForTimeout(200);
    const final = new URL(page.url());
    if (key === "root" ? !["https://o.maplayer.top", "https://auth.maplayer.top"].includes(final.origin)
      : final.origin !== new URL(url).origin || !final.pathname.startsWith(new URL(url).pathname)) throw Error();
    const data = await page.evaluate(() => {
      const perf = (window as unknown as Window & { probe: { lcp: number; tasks: { startTime: number; duration: number }[] } }).probe;
      return { ...perf, end: performance.now(), fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime };
    });
    if (!data.lcp || !data.fcp || broken || scripts.size || !js || !requests) throw Error();
    if (html) {
      const early = await page.evaluate(earlyScreens);
      const expected = key === "book" ? "EditorScreen" : "WorkspaceScreen";
      if (html.includes("const screens = ") ? early.length !== 1 || early[0] !== expected : early.length !== 0) throw Error();
    }
    if (!qa && first && (key === "discover" || key === "login") && final.href === url) {
      const image = await capture(cdp, mobile);
      writeFileSync((mobile ? "mobile_" : "desktop_") + key + ".png", image);
    }
    return { lcp: Math.round(data.lcp), ready: Math.round(ready), js, requests,
      tbt: blocking(data.tasks, data.fcp, data.end) };
  } finally {
    page.off("pageerror", onError);
    await cdp.detach();
    if (html) await page.unroute(url);
  }
}

async function observe(page: Page) {
  await page.addInitScript(() => {
    const probe = { lcp: 0, tasks: [] as { startTime: number; duration: number }[] };
    Object.assign(window, { probe });
    for (const type of ["largest-contentful-paint", "longtask"]) {
      new PerformanceObserver(list => {
        for (const { startTime, duration } of list.getEntries()) {
          if (type === "longtask") probe.tasks.push({ startTime, duration });
          else probe.lcp = startTime;
        }
      }).observe({ type, buffered: true });
    }
  });
}

async function main() {
  const env = qaEnv();
  const version = async () => {
    const response = await fetch(origin + "/runtime-version.json", { cache: "no-store" });
    const { sha } = await response.json() as { sha?: string };
    if (!sha || !/^[a-f0-9]{40}$/u.test(sha)) throw Error();
    return sha;
  };
  // Chromium and downstream subprocesses never inherit the login variables.
  delete process.env.QA_LOGIN_EMAIL;
  delete process.env.QA_LOGIN_PASSWORD;
  const sha = await version();
  console.log("Production", sha);
  const browser = await chromium.launch();
  const options = { serviceWorkers: "block" as const, locale: "zh-CN" };
  try {
    let session: Page | undefined;
    let targets: readonly Target[] = anon;
    let variants: string[] = [];
    if (qa) {
      stage = 1;
      if (!env.email || !env.password || !env.workspaceSlug || env.baseUrl !== origin || env.fixtureMode || env.writeEnabled) throw Error();
      const home = origin + "/w/" + encodeURIComponent(env.workspaceSlug);
      session = await browser.newPage(options);
      stage = 2;
      if (!(await loginWithPassword(session, env.email, env.password)).ok) throw Error();
      stage = 3;
      await session.goto(home);
      await session.locator(cards).first().waitFor();
      if (session.url().split("?")[0] !== home) throw Error();
      stage = 4;
      await session.locator(cards).first().click();
      await session.locator("revo-grid").first().waitFor();
      const book = new URL(session.url());
      if (!book.href.startsWith(home + "/wb/")) throw Error();
      targets = [["home", home, cards], ["book", book.origin + book.pathname, "revo-grid"]];
      if (process.argv[3] === "compare") {
        stage = 5;
        const live = await (await session.request.get(origin + "/")).text();
        const files = await session.evaluate(() => performance.getEntriesByType("resource").map(e => new URL(e.name).pathname.slice(1)));
        const screen = (name: string) => files.find(x => x.startsWith("assets/" + name + "-") && x.endsWith(".js")) ?? "";
        variants = [live, preview(live, readFileSync("/tmp/perf-preview/index.html", "utf8"),
          screen("WorkspaceScreen"), screen("EditorScreen"))];
      }
      await observe(session);
    }
    let failed = false;
    for (const device of devices) for (const target of targets) {
      const id = device + "_" + target[0];
      const rows: Sample[][] = variants.length ? [[], [], []] : [[]];
      let attempts = 0;
      while (attempts < 10 && rows[0]!.length < 7) {
        attempts++;
        const page = session ?? await browser.newPage(options);
        if (!session) await observe(page);
        let index = 0;
        try {
          const round: Sample[] = [];
          for (const i of variants.length ? (attempts % 2 ? [0, 1, 2] : [0, 2, 1]) : [0]) {
            index = i;
            round[i] = await sample(page, target, device === "mobile", !rows[0]!.length, variants[i - 1]);
          }
          rows.forEach((group, i) => group.push(round[i]!));
        } catch {
          console.log(id, "invalid", attempts, index);
        } finally {
          if (!session) await page.close();
        }
      }
      console.log(id, rows[0]!.length, attempts);
      if (rows[0]!.length < 7) { failed = true; continue; }
      rows.forEach((group, i) => { result[id + ["", "_control", "_preview"][i]] = summarize(group, attempts); });
    }
    if (await version() !== sha || !Object.keys(result).length) throw Error();
    writeFileSync(qa ? "qa.json" : "public.json", JSON.stringify(result), { flag: "wx" });
    if (failed) throw Error();
  } finally {
    await browser.close();
  }
}

main().catch(() => {
  console.error("Measurement incomplete", stage);
  process.exitCode = 1;
});
