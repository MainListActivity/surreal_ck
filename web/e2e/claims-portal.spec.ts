import { expect, test as base, type Page, type Request, type Response } from "@playwright/test";
import { createServer, type ServerResponse } from "node:http";
import { readdirSync } from "node:fs";
import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
import { installTurnstileFixture, privateFixtureSitekey, verifyTurnstile } from "./turnstile-fixture";
import { claimsProbeNetwork, claimsResourceMeter } from "./claims-portal-resource-meter";

type Portal = { portalPath: string; apiPath: string; name: string; identityCode: string };
type Records = {
  submissions: Array<{ id: string; status: string; principal?: number; submitted_at?: string; updated_at: string; statement?: string }>;
  progress: Array<{ id: string; stage: string }>;
  supplements: Array<{ id: string; direction: string; body: string; request_id?: string }>;
  attachments: Array<{ id: string; file_name: string }>;
};
const fixturePath = "/__claims_fixture";

const test = base.extend<{ portal: Portal }>({
  portal: async ({ request, context, baseURL }, use) => {
    const reset = await request.post(`${fixturePath}/reset`);
    await expect(reset).toBeOK();
    await installTurnstileFixture(context, new URL(baseURL!).origin);
    await use(await reset.json() as Portal);
  },
});

async function responseFor(page: Page, method: string, path: string, action: () => Promise<unknown>): Promise<Response> {
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === method && new URL(candidate.url()).pathname === path, { timeout: 10_000 }),
    action(),
  ]);
  return response;
}

function openButton(page: Page, locale: "zh" | "en") {
  return page.getByRole("button", { name: locale === "zh" ? "进入申报" : "Open filing", exact: true });
}

async function fillIdentity(page: Page, portal: Portal, locale: "zh" | "en" = "zh") {
  await page.getByLabel(locale === "zh" ? "姓名 / 名称" : "Name / organization").fill(portal.name);
  await page.getByLabel(locale === "zh" ? "唯一识别码" : "Unique ID").fill(portal.identityCode);
  await expect(openButton(page, locale)).toBeDisabled();
  await verifyTurnstile(page, PUBLIC_ACTION.claims);
}

async function openPortal(page: Page, portal: Portal, locale: "zh" | "en" = "zh") {
  await page.goto(portal.portalPath);
  await fillIdentity(page, portal, locale);
  const opened = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, locale).click());
  expect(opened.status()).toBe(200);
  await expect(page.getByRole("status").filter({ hasText: locale === "zh" ? "身份已核验" : "Identity verified" })).toBeVisible();
  const { sessionToken } = await opened.json() as { sessionToken: string };
  return `Bearer ${sessionToken}`;
}

async function replay(page: Page, original: Response) {
  const sent = original.request();
  const body = sent.postDataBuffer();
  const token = await sent.headerValue("x-turnstile-token");
  const authorization = await sent.headerValue("authorization");
  expect(body).not.toBeNull();
  expect(token).toBeTruthy();
  expect(authorization).toBeTruthy();
  const response = await page.request.post(original.url(), {
    data: body!, headers: { "content-type": "application/json", "x-turnstile-token": token!, authorization: authorization! },
  });
  expect(response.status()).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: "claims-open-failed" } });
}

async function records(page: Page): Promise<Records> {
  const response = await page.request.get(`${fixturePath}/records`);
  await expect(response).toBeOK();
  return response.json();
}

const storedSessions = (page: Page) => page.evaluate(() => Object.keys(sessionStorage)
  .filter((key) => key.startsWith("claims-portal:session:")).length);

// Loading-only widget: never emits verification credentials and never submits.
const loadOnlyWidget = (failFirstRender = false) => `
(() => {
  let attempts = 0;
  let displayed;
  window.turnstile = {
    render(container) {
      if (++attempts === 1 && ${failFirstRender}) {
        const partial = document.createElement("div");
        partial.textContent = "partial widget";
        container.append(partial);
        throw new Error("synthetic rendering error");
      }
      displayed = document.createElement("div");
      displayed.textContent = "load-only widget";
      container.append(displayed);
      return "load-only-widget";
    },
    reset() {},
    remove() { displayed?.remove(); },
  };
})();
`;
const widgetScript = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

base("组件被拦截后可用键盘重试，手机布局保留输入，多次失败提示找管理员", async ({ page, request, baseURL }) => {
  const local = new URL(baseURL!).origin;
  const portal = await (await request.post(fixturePath + "/reset")).json() as Portal;
  let attempts = 0;
  let writes = 0;
  page.on("request", entry => {
    if (new URL(entry.url()).pathname.startsWith(portal.apiPath) && entry.method() !== "GET") writes++;
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/*", route => new URL(route.request().url()).origin === local ? route.continue() : route.abort("blockedbyclient"));
  await page.route(widgetScript, route => ++attempts <= 2 ? route.abort("blockedbyclient") :
    route.fulfill({ contentType: "application/javascript", body: loadOnlyWidget() }));
  await page.goto(portal.portalPath + "?lang=zh", { waitUntil: "commit" });
  const app = page.locator("#app");
  const alert = app.getByRole("alert");
  await expect(alert).toContainText("资源被拦截");
  const name = app.getByLabel("姓名 / 名称");
  const code = app.getByLabel("唯一识别码");
  await name.fill(portal.name);
  await code.fill(portal.identityCode);
  const retry = app.getByRole("button", { name: "重试", exact: true });
  await code.focus();
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => attempts).toBe(2);
  await expect(alert).toContainText("资源被拦截");
  await expect(app.getByText(/如果多次失败.*管理员/u)).toBeVisible();
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(app.getByText("load-only widget")).toHaveCount(1);
  await expect(app.getByRole("status").filter({ hasText: "请完成安全验证" })).toBeVisible();
  await expect(name).toHaveValue(portal.name);
  await expect(code).toHaveValue(portal.identityCode);
  await expect(openButton(page, "zh")).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(writes).toBe(0);
});

base("无加载回调达到期限，迟到载入不改状态，渲染失败后仍须人工验证", async ({ page, request, baseURL }) => {
  const local = new URL(baseURL!).origin;
  const portal = await (await request.post(fixturePath + "/reset")).json() as Portal;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  let restoredAttempts = 0;
  let blocked = true;
  let heldHandlers = 0;
  let writes = 0;
  const pending = new Set<Request>();
  page.on("request", entry => {
    if (new URL(entry.url()).pathname.startsWith(portal.apiPath) && entry.method() !== "GET") writes++;
  });
  page.on("requestfinished", entry => pending.delete(entry));
  page.on("requestfailed", entry => pending.delete(entry));
  await page.route("**/*", route => new URL(route.request().url()).origin === local ? route.continue() : route.abort("blockedbyclient"));
  await page.route(widgetScript, async route => {
    attempts++;
    if (blocked) {
      heldHandlers++;
      pending.add(route.request());
      await held;
      // Pending same-URL script fetches may be coalesced by the browser. The
      // late response must never mount a widget, even when it is still delivered.
      try {
        await route.fulfill({ contentType: "application/javascript", headers: { "cache-control": "no-store" }, body: "/* delayed load-only script */" });
      } catch { /* The timed-out request may already have been cancelled. */ }
      finally { heldHandlers--; }
    } else {
      restoredAttempts++;
      await route.fulfill({ contentType: "application/javascript", body: loadOnlyWidget(true) });
    }
  });
  await page.clock.install();
  try {
    await page.goto(portal.portalPath + "?lang=zh", { waitUntil: "commit" });
    const app = page.locator("#app");
    const status = app.getByRole("status").filter({ hasText: "正在加载安全验证" });
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute("aria-live", "polite");
    await expect.poll(() => attempts).toBe(1);
    const name = app.getByLabel("姓名 / 名称");
    const code = app.getByLabel("唯一识别码");
    await name.fill(portal.name);
    await code.fill(portal.identityCode);
    await page.clock.fastForward(15_001);
    await expect(app.getByRole("alert")).toContainText("安全验证加载超时");
    const retry = app.getByRole("button", { name: "重试", exact: true });
    await retry.click();
    // A user can try again even if the network remains unavailable. This
    // attempt must also be bounded, independently of the original fetch.
    await expect(status).toBeVisible();
    await page.clock.fastForward(15_001);
    await expect(app.getByRole("alert")).toContainText("安全验证加载超时");
    await expect(app.getByText(/如果多次失败.*管理员/u)).toBeVisible();
    await expect(retry).toHaveAttribute("aria-disabled", "false");
    await expect(openButton(page, "zh")).toBeDisabled();
    console.log("[claims-widget] repeated deadline", { routeRequests: attempts, heldHandlers, pending: pending.size });
    blocked = false;
    release();
    await expect.poll(() => heldHandlers).toBe(0);
    await expect.poll(() => pending.size).toBe(0);
    await expect(app.getByRole("alert")).toContainText("安全验证加载超时");
    await expect(app.getByText("load-only widget")).toHaveCount(0);
    await retry.click();
    await expect.poll(() => restoredAttempts).toBe(1);
    await expect(app.getByRole("alert")).toContainText("组件无法显示");
    await expect(app.getByText("partial widget")).toHaveCount(0);
    await retry.click();
    await expect(app.getByText("load-only widget")).toHaveCount(1);
    await expect(app.getByRole("alert")).toHaveCount(0);
    await expect(name).toHaveValue(portal.name);
    await expect(code).toHaveValue(portal.identityCode);
    await expect(openButton(page, "zh")).toBeDisabled();
    expect(writes).toBe(0);
    expect(restoredAttempts).toBe(1);
    console.log("[claims-widget] recovered after pending ended", { restoredRequests: restoredAttempts, pending: pending.size });
  } finally { release(); }
});

base("原生浏览器同址在途脚本重试：只读记录环回请求与退场，不经路由模拟", async ({ page }) => {
  const pending = new Set<ServerResponse>();
  let hits = 0;
  let closed = 0;
  let released = false;
  const send = (response: ServerResponse) => {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(200, { "content-type": "application/javascript", "cache-control": "no-store" });
    response.end("/* inert loading-only script */");
  };
  const server = createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      response.end("<!doctype html><html><body><p id='result'></p></body></html>");
    } else if (request.url === "/slow-script.js") {
      hits++;
      pending.add(response);
      response.once("close", () => { closed++; pending.delete(response); });
      if (released) send(response);
    } else { response.writeHead(404).end(); }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("loopback probe unavailable");
    await page.goto(`http://127.0.0.1:${address.port}/`);
    const insert = (label: string) => page.evaluate(label => {
      document.querySelector("script[data-probe]")?.remove();
      const script = document.createElement("script");
      script.dataset.probe = label;
      script.src = "/slow-script.js";
      script.async = true;
      script.onload = () => {
        const result = document.getElementById("result")!;
        if (script.isConnected) result.textContent = label;
      };
      document.head.append(script);
    }, label);
    await insert("first");
    await expect.poll(() => hits).toBe(1);
    const sawSecond = page.waitForEvent("request", { predicate: entry => new URL(entry.url()).pathname === "/slow-script.js", timeout: 1000 }).then(() => true, () => false);
    await insert("second");
    await expect(page.locator("script[data-probe=first]")).toHaveCount(0);
    await expect(page.locator("script[data-probe=second]")).toHaveCount(1);
    const secondBrowserRequest = await sawSecond;
    if (secondBrowserRequest) await expect.poll(() => hits).toBeGreaterThanOrEqual(2);
    console.log("[script-native-probe] before release", { secondBrowserRequest, serverRequests: hits, closed, pending: pending.size });
    released = true;
    for (const response of pending) send(response);
    await expect(page.locator("#result")).toHaveText("second");
    console.log("[script-native-probe] after release", { serverRequests: hits, closed, pending: pending.size });
  } finally {
    released = true;
    for (const response of pending) send(response);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

base("旧同址脚本仍在途时重试，网络恢复后仅当前尝试显示且不核验或提交", async ({ page, request, baseURL }) => {
  const local = new URL(baseURL!).origin;
  const portal = await (await request.post(fixturePath + "/reset")).json() as Portal;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let routeRequests = 0;
  let browserRequests = 0;
  let writes = 0;
  let completed = 0;
  let cancelled = 0;
  page.on("request", entry => {
    if (entry.url() === widgetScript) browserRequests++;
    if (new URL(entry.url()).pathname.startsWith(portal.apiPath) && entry.method() !== "GET") writes++;
  });
  page.on("requestfinished", entry => { if (entry.url() === widgetScript) completed++; });
  page.on("requestfailed", entry => { if (entry.url() === widgetScript) cancelled++; });
  await page.route("**/*", route => new URL(route.request().url()).origin === local ? route.continue() : route.abort("blockedbyclient"));
  await page.route(widgetScript, async route => {
    routeRequests++;
    await held;
    await route.fulfill({ contentType: "application/javascript", headers: { "cache-control": "no-store" }, body: loadOnlyWidget() }).catch(() => {});
  });
  await page.clock.install();
  try {
    await page.goto(portal.portalPath + "?lang=zh", { waitUntil: "commit" });
    const app = page.locator("#app");
    const script = page.locator(`script[src="${widgetScript}"]`);
    const status = app.getByRole("status").filter({ hasText: "正在加载安全验证" });
    await expect(status).toBeVisible();
    await expect.poll(() => routeRequests).toBe(1);
    await expect(script).toHaveCount(1);
    const name = app.getByLabel("姓名 / 名称");
    const code = app.getByLabel("唯一识别码");
    await name.fill(portal.name);
    await code.fill(portal.identityCode);
    await page.clock.fastForward(15_001);
    await expect(app.getByRole("alert")).toContainText("安全验证加载超时");
    await expect(script).toHaveCount(0);
    const sawSecond = page.waitForEvent("request", { predicate: entry => entry.url() === widgetScript, timeout: 1000 }).then(() => true, () => false);
    await app.getByRole("button", { name: "重试", exact: true }).click();
    await expect(status).toBeVisible();
    await expect(script).toHaveCount(1);
    const secondBrowserRequest = await sawSecond;
    console.log("[claims-widget] retry with previous fetch held", { secondBrowserRequest, browserRequests, routeRequests, completed, cancelled });
    release();
    await expect(app.getByText("load-only widget")).toHaveCount(1);
    await expect(app.getByRole("status").filter({ hasText: "请完成安全验证" })).toBeVisible();
    await expect(app.getByRole("alert")).toHaveCount(0);
    await expect(name).toHaveValue(portal.name);
    await expect(code).toHaveValue(portal.identityCode);
    await expect(openButton(page, "zh")).toBeDisabled();
    expect(writes).toBe(0);
    console.log("[claims-widget] recovered during active retry", { browserRequests, routeRequests, completed, cancelled });
  } finally { release(); }
});

base("未核验时两次超时可刷新并重新加载组件，提醒重新输入身份且始终不能提交", async ({ page, request, baseURL }) => {
  const local = new URL(baseURL!).origin;
  const portal = await (await request.post(fixturePath + "/reset")).json() as Portal;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  let refreshRequested = false;
  let writes = 0;
  page.on("request", entry => {
    if (new URL(entry.url()).pathname.startsWith(portal.apiPath) && entry.method() !== "GET") writes++;
  });
  await page.route("**/*", route => new URL(route.request().url()).origin === local ? route.continue() : route.abort("blockedbyclient"));
  await page.route(widgetScript, async route => {
    attempts++;
    if (!refreshRequested) await held;
    await route.fulfill({ contentType: "application/javascript", headers: { "cache-control": "no-store" }, body: loadOnlyWidget() }).catch(() => {});
  });
  await page.clock.install();
  try {
    await page.goto(portal.portalPath + "?lang=zh", { waitUntil: "commit" });
    await expect.poll(() => attempts).toBe(1);
    await page.getByLabel("姓名 / 名称").fill(portal.name);
    await page.getByLabel("唯一识别码").fill(portal.identityCode);
    await page.clock.fastForward(15_001);
    await expect(page.getByRole("alert")).toContainText("安全验证加载超时");
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "正在加载安全验证" })).toBeVisible();
    await page.clock.fastForward(15_001);
    await expect(page.getByRole("alert")).toContainText("安全验证加载超时");
    await expect(page.getByText(/刷新后需重新输入姓名和唯一识别码/u)).toBeVisible();
    expect(attempts).toBe(1);
    refreshRequested = true;
    page.on("dialog", dialog => void dialog.accept());
    const fresh = page.waitForRequest(entry => entry.url() === widgetScript);
    await page.getByRole("button", { name: "刷新页面", exact: true }).click();
    await fresh;
    await expect.poll(() => attempts).toBe(2);
    await expect(page.getByText("load-only widget")).toHaveCount(1);
    await expect(page.getByLabel("姓名 / 名称")).toHaveValue("");
    await expect(page.getByLabel("唯一识别码")).toHaveValue("");
    await expect(openButton(page, "zh")).toBeDisabled();
    expect(writes).toBe(0);
  } finally { release(); }
});

test("静态首屏早于慢分包与链接核验，接管保留两项输入、光标和中文输入法", async ({ page, portal }) => {
  let release!: () => void;
  const loader = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/assets/claims-startup-*.js", async route => { await loader; await route.continue(); });
  let statusReads = 0;
  let prematureWrites = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === `${portal.apiPath}/status`) statusReads++;
    if (new URL(request.url()).pathname.startsWith(portal.apiPath) && request.method() !== "GET") prematureWrites++;
  });
  try {
    const documentResponse = await page.goto(portal.portalPath, { waitUntil: "commit" });
    // 动态 import 会在首帧后插入 modulepreload，只有原始 HTML 能反映静态首包。
    expect(documentResponse).not.toBeNull();
    expect(await documentResponse!.text()).not.toMatch(/<link\b[^>]*href="[^"]*(?:claims-startup|database-sdk|support-widget|JijiAssistant)-/iu);
    const early = page.locator("#claim-start");
    await expect(early.getByRole("heading", { name: "债权申报" })).toBeVisible();
    await early.getByLabel("姓名 / 名称").fill(portal.name);
    const code = early.getByLabel("唯一识别码");
    await code.fill(portal.identityCode);
    await code.evaluate((input: HTMLInputElement) => {
      input.setSelectionRange(2, 5);
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    expect(statusReads).toBe(0);
    // 慢分包可以到达，但活动的输入法组合必须先结束，否则中文末字会丢。
    release();
    await page.waitForFunction(() => performance.getEntriesByType("resource")
      .some(entry => /\/assets\/claims-startup-[^/]+\.js$/u.test(new URL(entry.name).pathname)));
    await expect(code).toBeFocused();
    await code.evaluate(input => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    await expect(early).toHaveCount(0);
    const live = page.locator("#app");
    await expect(live.getByLabel("姓名 / 名称")).toHaveValue(portal.name);
    const liveCode = live.getByLabel("唯一识别码");
    await expect(liveCode).toHaveValue(portal.identityCode);
    await expect(liveCode).toBeFocused();
    expect(await liveCode.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([2, 5]);
    expect(prematureWrites).toBe(0);
    await expect(openButton(page, "zh")).toBeDisabled();
    await verifyTurnstile(page, PUBLIC_ACTION.claims);
    const opened = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, "zh").click());
    expect(opened.status()).toBe(200);
    expect(prematureWrites).toBe(1);
  } finally {
    release();
  }
});

base("public filing resource measurements with preserved identity and status", async ({ browser, request, baseURL }) => {
  base.setTimeout(240_000);
  const origin = new URL(baseURL!).origin;
  expect(new URL(origin).hostname).toBe("127.0.0.1");
  for (let sample = 1; sample <= 3; sample++) {
    const context = await browser.newContext({ locale: "zh-CN", viewport: {width:375,height:812}, serviceWorkers:"block" });
    try {
      // Use the existing private-loopback fixture contract; routing may disable the HTTP cache,
      // so the repeat is not called warm unless the browser reports cache reuse.
      await installTurnstileFixture(context, origin);
      for (const profile of ["cold-context", "repeat-context"] as const) {
        const reset = await request.post(fixturePath + "/reset");
        await expect(reset).toBeOK();
        const portal = await reset.json() as Portal;
        const page = await context.newPage();
        try {
          const cdp = await context.newCDPSession(page);
          const meter = claimsResourceMeter(cdp, origin);
          await cdp.send("Network.enable");
          await cdp.send("Network.setCacheDisabled", { cacheDisabled:false });
          await cdp.send("Network.emulateNetworkConditions", claimsProbeNetwork);
          let writes = 0;
          page.on("request", event => { if (new URL(event.url()).pathname.startsWith(portal.apiPath) && event.method() !== "GET") writes++; });
          const status = page.waitForResponse(response => response.request().method() === "GET" && new URL(response.url()).pathname === portal.apiPath + "/status", { timeout:90_000 });
          const start = Date.now();
          await page.goto(origin + portal.portalPath + "?lang=zh", {waitUntil:"commit", timeout:90_000});
          const name = page.getByLabel("姓名 / 名称");
          const code = page.getByLabel("唯一识别码");
          await expect(name).toBeEditable({timeout:60_000});
          await expect(code).toBeEditable({timeout:60_000});
          const editableAt = Date.now();
          const staticShellAtEditable = await page.locator("#claim-start").count() === 1;
          await name.fill(portal.name);
          await code.fill(portal.identityCode);
          const filledAt = Date.now();
          await expect(page.locator("#claim-start")).toHaveCount(0,{timeout:90_000});
          const live = page.locator("#app");
          await expect(live.getByLabel("姓名 / 名称")).toHaveValue(portal.name);
          await expect(live.getByLabel("唯一识别码")).toHaveValue(portal.identityCode);
          const takeoverAt = Date.now();
          const statusResponse = await status;
          expect(statusResponse.status()).toBe(200);
          expect(await statusResponse.json()).toMatchObject({ok:true,tokenStatus:"active"});
          await expect(openButton(page,"zh")).toBeDisabled();
          await expect(page.getByRole("button", {name:`Turnstile fixture / ${PUBLIC_ACTION.claims}`,exact:true})).toBeVisible({timeout:60_000});
          const statusReadyAt = Date.now();
          expect(writes).toBe(0);
          await verifyTurnstile(page, PUBLIC_ACTION.claims);
          await expect(openButton(page,"zh")).toBeEnabled();
          const verificationStart = Date.now();
          const opened = await responseFor(page,"POST",`${portal.apiPath}/session`,() => openButton(page,"zh").click());
          expect(opened.status()).toBe(200);
          await expect(page.getByRole("status").filter({hasText:"身份已核验"})).toBeVisible({timeout:60_000});
          const verifiedAt = Date.now();
          expect(writes).toBe(1);
          console.log("[claims-resource-probe]", JSON.stringify({sample,profile,browser:browser.version(),viewport:{width:375,height:812},network:claimsProbeNetwork,
            staticShellAtEditable, editable:meter.phase(start,editableAt), firstFill:meter.phase(start,filledAt),
            takeover:meter.phase(start,takeoverAt), statusReady:meter.phase(start,statusReadyAt), verified:meter.phase(start,verifiedAt),
            verification:meter.phase(verificationStart,verifiedAt)}));
        } finally { await page.close(); }
      }
    } finally { await context.close(); }
  }
});

test("public filing uses its form without downloading the workspace database SDK", async ({ page, portal }) => {
  const sdk = readdirSync(new URL("../../dist/claims-portal-browser/assets",import.meta.url))
    .filter(file => /^database-sdk-[\w-]+\.js$/u.test(file));
  expect(sdk).toHaveLength(1);
  const requested: string[] = [];
  page.on("request", event => {
    const file = new URL(event.url()).pathname.split("/").at(-1);
    if (file && sdk.includes(file)) requested.push(file);
  });
  await openPortal(page, portal);
  await expect(page.locator("#claim-start")).toHaveCount(0);
  expect(requested).toEqual([]);
});

test("轻入口不依赖任何外部资源，英文和脚本故障提示可读，无脚本不假装可以提交", async ({ page, browser, portal, baseURL }) => {
  await page.route("**/assets/**", route => route.abort("failed"));
  await page.goto(portal.portalPath + "?lang=en-US", { waitUntil: "commit" });
  await expect(page.locator("#claim-start").getByRole("heading", { name: "Claim filing" })).toBeVisible();
  await expect(page.getByLabel("Unique ID")).toBeEditable();
  await expect(page.getByRole("button", { name: "Open filing" })).toHaveCount(0);
  await expect(page.getByText("Loading was interrupted. Nothing was sent.", { exact: false })).toBeVisible();

  const offlineJs = await browser.newContext({ baseURL, javaScriptEnabled: false });
  try {
    const noScript = await offlineJs.newPage();
    await noScript.goto(portal.portalPath);
    await expect(noScript.getByText(/请启用 JavaScript/u)).toBeVisible();
    await expect(noScript.getByLabel("唯一识别码")).not.toBeVisible();
  } finally {
    await offlineJs.close();
  }
});

test("同一标签页刷新从服务端恢复核验，新标签页需要核验", async ({ page, context, portal }) => {
  await openPortal(page, portal);
  const verified = page.getByRole("status").filter({ hasText: "身份已核验" });
  const expiry = await verified.locator("time").getAttribute("datetime");
  expect(expiry).toBeTruthy();
  const restored = await responseFor(page, "GET", `${portal.apiPath}/submission`, () => page.reload());
  expect(restored.status()).toBe(200);
  await expect(verified.locator("time")).toHaveAttribute("datetime", expiry!);
  await expect(page.getByRole("button", { name: "进入申报" })).toHaveCount(0);
  expect(await storedSessions(page)).toBe(1);
  expect((await context.cookies()).some(({ name }) => name === "claims_portal_sess")).toBe(false);

  const otherTab = await context.newPage();
  try {
    await otherTab.goto(portal.portalPath);
    await expect(otherTab.getByLabel("唯一识别码")).toBeVisible();
    await expect(otherTab.getByRole("status").filter({ hasText: "身份已核验" })).toHaveCount(0);
  } finally {
    await otherTab.close();
  }
});

test("专属链接核验、草稿、提交、补正和再次提交在真实 fork 落库，重放不追加写入", async ({ page, portal }) => {
  await openPortal(page, portal);

  await page.getByLabel("债权名称（合同或事由）").fill("浏览器回归应收款");
  await page.getByLabel(/本金（元，纯利息/u).fill("1250.50");
  await page.getByLabel("申报说明（选填）").fill("已整理对账凭证。");
  const saved = await responseFor(page, "PUT", `${portal.apiPath}/submission`, () => page.getByRole("button", { name: "保存草稿" }).click());
  expect(saved.status()).toBe(200);
  await expect(page.getByText(/草稿已保存/u)).toBeVisible();
  expect(await records(page)).toMatchObject({ submissions: [{ status: "draft", principal: 1250.5 }] });

  const submit = page.getByRole("button", { name: "正式提交申报" });
  await expect(submit).toBeDisabled();
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const attached = await responseFor(page, "POST", `${portal.apiPath}/attachments`, () =>
    page.getByLabel(/^选择并上传附件/u).setInputFiles({
      name: "browser-fixture.csv", mimeType: "text/csv", buffer: Buffer.from("item,amount\nfixture,1250.50\n"),
    }));
  expect(attached.status()).toBe(200);
  await expect(page.getByText(/browser-fixture\.csv/u)).toBeVisible();
  await expect(submit).toBeDisabled();
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const submitted = await responseFor(page, "POST", `${portal.apiPath}/submission/submit`, () => submit.click());
  expect(submitted.status()).toBe(200);
  await expect(page.getByText(/申报回执编号/u)).toBeVisible();
  const first = await records(page);
  expect(first).toMatchObject({ submissions: [{ status: "submitted", principal: 1250.5 }],
    progress: [{ stage: "submitted" }], attachments: [{ file_name: "browser-fixture.csv" }], supplements: [] });
  await replay(page, submitted);
  expect(await records(page)).toEqual(first);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载申报回执与往来记录（PDF）" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.pdf$/u);

  await expect(await page.request.post(`${fixturePath}/supplement`)).toBeOK();
  await page.reload();
  await expect(page.getByText("请补充对账说明", { exact: true })).toBeVisible();
  await page.getByLabel("回复补充要求").fill("已核对凭证并补充说明。");
  const reply = page.getByRole("button", { name: "发送回复" });
  await expect(reply).toBeDisabled();
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const replied = await responseFor(page, "POST", `${portal.apiPath}/submission/supplement`, () => reply.click());
  expect(replied.status()).toBe(200);
  await expect(page.getByText("已核对凭证并补充说明。", { exact: true })).toBeVisible();
  const corrected = await records(page);
  expect(corrected.supplements).toHaveLength(2);
  expect(corrected.supplements).toContainEqual(expect.objectContaining({ direction: "creditor_reply", body: "已核对凭证并补充说明。",
    request_id: expect.stringMatching(/^claim_supplement:/u) }));
  await replay(page, replied);
  expect(await records(page)).toEqual(corrected);

  await page.getByRole("button", { name: "追加/修改申报明细" }).click();
  await page.getByLabel("申报说明（选填）").fill("补正后确认本金不变。");
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const resubmitted = await responseFor(page, "POST", `${portal.apiPath}/submission/submit`, () =>
    page.getByRole("button", { name: "重新提交申报" }).click());
  expect(resubmitted.status()).toBe(200);
  await expect(page.getByText(/申报明细已更新/u)).toBeVisible();
  const final = await records(page);
  expect(final.submissions).toEqual([expect.objectContaining({ id: first.submissions[0].id,
    submitted_at: first.submissions[0].submitted_at, statement: "补正后确认本金不变。" })]);
  expect(final.progress).toEqual(corrected.progress);
  expect(final.supplements).toEqual(corrected.supplements);
  await replay(page, resubmitted);
  expect(await records(page)).toEqual(final);
});

for (const [locale, message, lang] of [
  ["zh", "请求过于频繁，请稍后再试。", "zh-CN"],
  ["en", "Too many requests. Please try again later.", "en-US"],
] as const) {
  test(`${locale} 源站限流返回 429、Retry-After 和对应语言提示`, async ({ page, context, baseURL, portal }) => {
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    // 缺少测试回执的请求只消耗同一来源的核验预算，不能创建申报记录。
    for (let attempt = 0; attempt < 12; attempt++) {
      const response = await page.request.post(`${portal.apiPath}/session`, { data: { name: portal.name, identityCode: portal.identityCode } });
      expect(response.status()).toBe(401);
    }
    const limited = await page.request.post(`${portal.apiPath}/session`, { data: { name: portal.name, identityCode: portal.identityCode } });
    expect(limited.status()).toBe(429);
    expect(await limited.json()).toMatchObject({ error: { code: "public-rate-limited" } });
    await page.goto(portal.portalPath);
    await fillIdentity(page, portal, locale);
    const response = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, locale).click());
    expect(response.status()).toBe(429);
    expect(Number(await response.headerValue("retry-after"))).toBeGreaterThan(0);
    const alert = page.getByRole("alert").filter({ hasText: message });
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute("lang", lang);
    expect(await records(page)).toEqual({ submissions: [], progress: [], supplements: [], attachments: [] });
  });
}

test("旧会话达到有效期后拒绝读写，浏览器引导重新核验", async ({ page, portal }) => {
  const authorization = await openPortal(page, portal);
  const before = await records(page);
  await expect(await page.request.post(`${fixturePath}/expire-session`)).toBeOK();
  const read = await page.request.get(`${portal.apiPath}/submission`, { headers: { authorization } });
  expect(read.status()).toBe(401);
  expect(await read.json()).toMatchObject({ error: { code: "claims-session-invalid" } });
  await page.getByLabel("债权名称（合同或事由）").fill("不应保存的草稿");
  await page.getByLabel(/本金（元，纯利息/u).fill("100");
  const rejected = await responseFor(page, "PUT", `${portal.apiPath}/submission`, () => page.getByRole("button", { name: "保存草稿" }).click());
  expect(rejected.status()).toBe(401);
  await expect(page.getByRole("button", { name: "重新核验身份" })).toBeVisible();
  expect(await storedSessions(page)).toBe(0);
  await expect(page.getByLabel("债权名称（合同或事由）")).toBeDisabled();
  expect(await records(page)).toEqual(before);
});

test.describe("英文债权人门户", () => {
  test.use({ locale: "en-GB" });

  test("按浏览器与 URL 选语言，切换保留会话与草稿，英文提交和补正可用", async ({ page, portal }) => {
    await page.goto(portal.portalPath);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    const support = page.getByRole("button", { name: "Jiji Support", exact: true });
    await expect(support).toBeVisible();
    await support.click();
    await expect(page.getByRole("dialog", { name: "Jiji Support", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close Jiji Support" }).click();
    await fillIdentity(page, portal, "en");
    const session = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, "en").click());
    expect(session.status()).toBe(200);
    await expect(page.getByText("Identity verified", { exact: false })).toBeVisible();
    await expect(page.getByRole("region", { name: "Claim form" })).toBeVisible();
    await expect(page.getByText(/Claims schedule review and objections/u)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Confirm payout bank account" })).toBeVisible();

    await page.getByLabel("Claim name (contract or basis)").fill("Invoice #EN-001");
    await page.getByLabel(/^Principal \(CNY/u).fill("202.50");
    await page.getByLabel("Language", { exact: true }).selectOption("zh");
    await expect(page.getByRole("button", { name: "吉吉客服", exact: true })).toBeVisible();
    await expect(page.getByLabel("债权名称（合同或事由）")).toHaveValue("Invoice #EN-001");
    await expect(page).toHaveURL(/[?&]lang=zh$/u);
    await page.getByLabel("语言", { exact: true }).selectOption("en");
    await expect(page.getByRole("button", { name: "Jiji Support", exact: true })).toBeVisible();
    await expect(page.getByLabel("Claim name (contract or basis)")).toHaveValue("Invoice #EN-001");
    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    await expect(page).toHaveURL(/[?&]lang=en$/u);

    const draft = await responseFor(page, "PUT", `${portal.apiPath}/submission`, () =>
      page.getByRole("button", { name: "Save draft" }).click());
    expect(draft.status()).toBe(200);
    await expect(page.getByText(/Draft saved/u)).toBeVisible();
    await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
    const attachment = await responseFor(page, "POST", `${portal.apiPath}/attachments`, () =>
      page.getByLabel(/^Choose and upload attachment/u).setInputFiles({
        name: "english-fixture.csv", mimeType: "text/csv", buffer: Buffer.from("item,amount\ninvoice,202.50\n"),
      }));
    expect(attachment.status()).toBe(200);
    await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
    const submitted = await responseFor(page, "POST", `${portal.apiPath}/submission/submit`, () =>
      page.getByRole("button", { name: "Submit claim", exact: true }).click());
    expect(submitted.status()).toBe(200);
    await expect(page.getByText("Filing receipt number", { exact: false })).toBeVisible();
    expect(await records(page)).toMatchObject({ submissions: [{ status: "submitted", principal: 202.5 }] });
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download filing receipt and correspondence (PDF)" }).click();
    expect((await download).suggestedFilename()).toMatch(/^Filing receipt-.*\.pdf$/u);

    await expect(await page.request.post(`${fixturePath}/supplement`)).toBeOK();
    const restored = await responseFor(page, "GET", `${portal.apiPath}/submission`, () => page.reload());
    expect(restored.status()).toBe(200);
    await expect(page.getByRole("region", { name: "Claim form" })).toBeVisible();
    await expect(openButton(page, "en")).toHaveCount(0);
    await expect(page.getByText("请补充对账说明", { exact: true })).toBeVisible();
    await page.getByLabel("Reply to supplement request").fill("Please see the attached invoice.");
    await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
    const reply = await responseFor(page, "POST", `${portal.apiPath}/submission/supplement`, () =>
      page.getByRole("button", { name: "Send reply", exact: true }).click());
    expect(reply.status()).toBe(200);
    await expect(page.getByText("Please see the attached invoice.", { exact: true })).toBeVisible();
  });
});

test("刷新时以服务端到期为准，清除凭据并用英文提示重新核验", async ({ page, context, baseURL, portal }) => {
  await context.addCookies([{ name: "mp_lang", value: "en", url: baseURL! }]);
  await openPortal(page, portal, "en");
  await expect(await page.request.post(`${fixturePath}/expire-session`)).toBeOK();
  const response = await responseFor(page, "GET", `${portal.apiPath}/submission`, () => page.reload());
  expect(response.status()).toBe(401);
  const notice = page.getByRole("alert").filter({ hasText: "Your verification session has expired." });
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("lang", "en-US");
  await expect(page.getByLabel("Unique ID")).toBeVisible();
  await expect(openButton(page, "en")).toBeDisabled();
  expect(await storedSessions(page)).toBe(0);
  await fillIdentity(page, portal, "en");
  const reopened = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, "en").click());
  expect(reopened.status()).toBe(200);
  await expect(page.getByRole("status").filter({ hasText: "Identity verified" })).toBeVisible();
});

for (const status of ["exhausted", "revoked"] as const) {
  test(`${status} 链接拒绝已有会话及重新打开`, async ({ page, context, baseURL, portal }) => {
    const locale = status === "revoked" ? "en" : "zh";
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    const authorization = await openPortal(page, portal, locale);
    const before = await records(page);
    await expect(await page.request.post(`${fixturePath}/link/${status}`)).toBeOK();
    const read = await page.request.get(`${portal.apiPath}/submission`, { headers: { authorization } });
    expect(read.status()).toBe(401);
    expect(await read.json()).toMatchObject({ error: { code: "claims-session-invalid" } });
    await page.reload();
    const notice = page.getByRole("alert").filter({ hasText: status === "revoked"
      ? "This filing link has been revoked or replaced." : "该专属申报链接已作废或已被新链接替换" });
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute("lang", status === "revoked" ? "en-US" : "zh-CN");
    await expect(openButton(page, locale)).toHaveCount(0);
    expect(await storedSessions(page)).toBe(0);
    expect(await records(page)).toEqual(before);
  });
}

test.describe("窄屏外部入口", () => {
  test.use({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });

  for (const revoked of [false, true]) {
    test("慢速状态检查时仅允许本地填写，" + (revoked ? "失效后不再显示表单" : "有效后保留输入"), async ({ page, portal }) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let sessions = 0;
      page.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === portal.apiPath + "/session") sessions++;
      });
      await page.route(portal.apiPath + "/status", async (route) => {
        await held;
        await route.continue();
      }, { times: 1 });
      try {
        await page.goto(portal.portalPath);
        await expect(page.getByText("正在读取申报链接状态…")).toBeVisible();
        await page.getByLabel("姓名 / 名称").fill(portal.name);
        await page.getByLabel("唯一识别码").fill(portal.identityCode);
        await expect(openButton(page, "zh")).toBeDisabled();
        await expect(page.getByRole("button", { name: /Turnstile fixture/u })).toHaveCount(0);
        if (revoked) await expect(await page.request.post(fixturePath + "/link/revoked")).toBeOK();
      } finally {
        release();
      }
      if (revoked) {
        await expect(page.getByRole("alert").filter({ hasText: "该专属申报链接已作废" })).toBeVisible();
        await expect(page.getByLabel("唯一识别码")).toHaveCount(0);
        await expect(openButton(page, "zh")).toHaveCount(0);
      } else {
        await verifyTurnstile(page, PUBLIC_ACTION.claims);
        await expect(page.getByLabel("唯一识别码")).toHaveValue(portal.identityCode);
        await expect(openButton(page, "zh")).toBeEnabled();
      }
      expect(sessions).toBe(0);
    });
  }

  test("申报：上传落库但响应中断，重新验证后点重试仅一份，刷新可查进度", async ({ page, portal }) => {
    const workspaceChunks: string[] = [];
    page.on("request", (request) => {
      if (/\/assets\/App-[^/]+\.js$/u.test(request.url())) workspaceChunks.push(request.url());
    });
    await openPortal(page, portal);
    await page.getByLabel("债权名称（合同或事由）").fill("移动端合成账款");
    await page.getByLabel(/本金（元，纯利息/u).fill("1250.50");
    await expect(page.locator(".launcher")).toHaveCSS("position", "static");
    const verify = async () => {
      await page.getByRole("button", { name: "前往安全验证" }).tap();
      await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
      await page.getByRole("button", { name: "返回附件与提交" }).tap();
      await expect(page.locator(".upload-action")).toBeFocused();
    };
    const selectFile = () => page.getByLabel(/^选择并上传附件/u).setInputFiles({
      name: "合成凭证.csv", mimeType: "text/csv", buffer: Buffer.from("item,amount\nmobile,1250.50\n"),
    });
    await page.route(portal.apiPath + "/attachments", async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("connectionreset");
    }, { times: 1 });
    await verify();
    await selectFile();
    await expect(page.getByText(/上传结果未确认/u)).toBeVisible();
    expect((await records(page)).attachments).toHaveLength(1);
    const retry = page.getByRole("button", { name: "重试此文件" });
    await expect(retry).toBeDisabled();
    await verify();
    await expect(page.locator(".upload-action")).toContainText("合成凭证.csv");
    await retry.tap();
    await expect(retry).toHaveCount(0);
    await expect(page.locator(".attachments li")).toHaveCount(1);
    await expect(page.locator(".attachments li")).toContainText("合成凭证.csv");
    await verify();
    await page.getByRole("button", { name: "正式提交申报" }).tap();
    await expect(page.getByText(/申报回执编号/u)).toBeVisible();
    await page.reload();
    await expect(page.getByText(/申报回执编号/u)).toBeVisible();
    await expect(page.getByText(/申报进度/u).first()).toBeVisible();
    expect(await records(page)).toMatchObject({ submissions: [{ status: "submitted", principal: 1250.5 }],
      progress: [{ stage: "submitted" }], attachments: [{ file_name: "合成凭证.csv" }] });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    expect(workspaceChunks).toEqual([]);
  });

  test("参会：核验后仅等候，不加载媒体 SDK、不申请凭证、不提前显示议题内容", async ({ page, portal: _portal }) => {
    const media: string[] = [];
    const waiting = { title: "合成会议", name: "合成参会人", meetingId: "mobile", state: "waiting", ended: false, polls: [] };
    page.on("request", (request) => {
      if (/livekit-client|\/credentials|\/sfu\//u.test(request.url())) media.push(request.url());
    });
    await page.route("**/api/meeting/roster/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/pass-status")) return route.fulfill({ json: { title: waiting.title, status: "open" } });
      if (path.endsWith("/session") || path.endsWith("/verify")) return route.fulfill({ json: waiting });
      return route.fulfill({ status: 409, json: { error: {} } });
    });
    await page.goto("/meeting/roster#pass=local-hold&check_mode=suffix4&check_label=证件号码");
    await page.locator("input[inputmode=numeric]").fill("123456");
    await page.locator("input[type=password]").fill("9876");
    await page.getByRole("button", { name: "Turnstile fixture / " + PUBLIC_ACTION.roster }).tap();
    await page.locator("form button.primary").tap();
    await expect(page.locator(".waiting")).toContainText("主持人准入后即可查看");
    await expect(page.locator(".launcher")).toHaveCSS("position", "static");
    await expect(page.locator("video,audio,.statement-box")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    expect(media).toEqual([]);
  });
});

test("草稿刷新恢复、不存敏感字段、换链接不串，且提交/主动退出/链接失效均清除", async ({ page, portal }) => {
  await openPortal(page, portal);

  const linkToken = new URL(portal.portalPath, "https://fixture.invalid").pathname.split("/").at(-1)!;
  await page.getByLabel("债权名称（合同或事由）").fill("刷新待恢复货款");
  await page.getByLabel(/本金（元，纯利息/u).fill("888.50");
  await page.getByLabel("申报说明（选填）").fill("刷新前未保存说明");

  // 确认只存进当前标签页 sessionStorage (ckdraft.v1.*)，且绝不含令牌、访问码或人机验证票据
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ckdraft.v1.")).length)).toBe(1);
  const dump = await page.evaluate(() => {
    const out: Array<[string, string]> = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i)!;
      if (k.startsWith("ckdraft.v1.")) out.push([k, sessionStorage.getItem(k) ?? ""]);
    }
    return out;
  });
  for (const [key, value] of dump) {
    expect(key).not.toContain(linkToken);
    expect(value).not.toContain(linkToken);
    expect(value).not.toContain(portal.identityCode);
    expect(value).not.toContain("turnstile");
  }

  // 确认不同链接不串草稿：同一 slug 下另一链接 token 不会读到当前草稿
  const otherLinkPath = portal.portalPath.replace(/[^/]+$/, "other-synthetic-token");
  const otherNsMatches = await page.evaluate(async ([slug, otherToken, currentDump]) => {
    const bytes = new TextEncoder().encode(JSON.stringify(["claims-portal-draft-v1", slug, otherToken]));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const expectedKey = `ckdraft.v1.claims-portal%3A${hash}.${encodeURIComponent(slug).replace(/\./g, "%2E")}`;
    return currentDump.some(([k]) => k === expectedKey) || sessionStorage.getItem(expectedKey) !== null;
  }, [portal.portalPath.split("/")[2]!, otherLinkPath.split("/").at(-1)!, dump] as const);
  expect(otherNsMatches).toBe(false);

  // 未保存变更应注册 beforeunload 提醒
  const beforeUnloadPrevented = await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(beforeUnloadPrevented).toBe(true);

  // 刷新后恢复草稿
  const reloaded = await responseFor(page, "GET", `${portal.apiPath}/submission`, () => page.reload());
  expect(reloaded.status()).toBe(200);
  await expect(page.getByText(/已恢复本标签页草稿/u)).toBeVisible();
  await expect(page.getByLabel("债权名称（合同或事由）")).toHaveValue("刷新待恢复货款");
  await expect(page.getByLabel(/本金（元，纯利息/u)).toHaveValue("888.5");
  await expect(page.getByLabel("申报说明（选填）")).toHaveValue("刷新前未保存说明");

  // The already-open fixture session is used only for reading the saved draft.
  // The replacement widgets never supply a verification credential.
  let releaseHung!: () => void;
  const hung = new Promise<void>(resolve => { releaseHung = resolve; });
  let refreshRequested = false;
  let loads = 0;
  const heldRoute = async (route: import("@playwright/test").Route) => {
    loads++;
    if (!refreshRequested) await hung;
    await route.fulfill({ contentType: "application/javascript", headers: { "cache-control": "no-store" }, body: loadOnlyWidget() }).catch(() => {});
  };
  await page.route(widgetScript, heldRoute);
  await page.clock.install();
  try {
    await page.reload({ waitUntil: "commit" });
    await expect.poll(() => loads).toBe(1);
    await expect(page.getByLabel("申报说明（选填）")).toHaveValue("刷新前未保存说明");
    await expect(page.getByRole("status").filter({ hasText: "正在加载安全验证" })).toBeVisible();
    await page.clock.fastForward(15_001);
    await expect(page.getByRole("alert").filter({ hasText: "安全验证加载超时" })).toBeVisible();
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "正在加载安全验证" })).toBeVisible();
    await page.clock.fastForward(15_001);
    await expect(page.getByRole("alert").filter({ hasText: "安全验证加载超时" })).toBeVisible();
    await expect(page.getByText(/未提交的异议、收款账户及未上传的文件需重新填写或选择/u)).toBeVisible();
    expect(loads).toBe(1);

    // Denying the existing draft-store write must keep the current page if the
    // customer declines the explicit warning. No additional fields are stored.
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("ckdraft.v1.")) throw new DOMException("Test storage unavailable", "QuotaExceededError");
        original.call(this, key, value);
      };
      window.addEventListener("test-restore-draft-storage", () => { Storage.prototype.setItem = original; }, { once: true });
    });
    await page.getByLabel("申报说明（选填）").fill("刷新前最后一次修改");
    const denied = page.waitForEvent("dialog");
    const refreshButton = page.getByRole("button", { name: "刷新页面", exact: true });
    const failedClick = refreshButton.click();
    const warning = await denied;
    expect(warning.message()).toContain("无法确认草稿已保存");
    await warning.dismiss();
    await failedClick;
    await expect(page.getByLabel("申报说明（选填）")).toHaveValue("刷新前最后一次修改");
    expect(loads).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event("test-restore-draft-storage")));
    refreshRequested = true;
    const accept = (dialog: import("@playwright/test").Dialog) => void dialog.accept();
    page.on("dialog", accept);
    const fresh = page.waitForRequest(entry => entry.url() === widgetScript);
    await refreshButton.click();
    await fresh;
    await expect.poll(() => loads).toBe(2);
    await expect(page.getByText("load-only widget")).toHaveCount(1);
    await expect(page.getByLabel("债权名称（合同或事由）")).toHaveValue("刷新待恢复货款");
    await expect(page.getByLabel(/本金（元，纯利息/u)).toHaveValue("888.5");
    await expect(page.getByLabel("申报说明（选填）")).toHaveValue("刷新前最后一次修改");
    await expect(page.getByRole("button", { name: "正式提交申报" })).toBeDisabled();
    page.off("dialog", accept);
  } finally {
    releaseHung();
    await page.unroute(widgetScript, heldRoute);
  }
  // Restore the fixture on navigation for the original independent assertions.
  await page.reload();
  await expect(page.getByRole("button", { name: `Turnstile fixture / ${PUBLIC_ACTION.claimsWrite}`, exact: true })).toBeVisible();

  // 主动退出后立即清除草稿与会话
  await page.getByRole("button", { name: "退出申报" }).click();
  await expect(page.getByLabel("唯一识别码")).toBeVisible();
  expect(await storedSessions(page)).toBe(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ckdraft.v1.")).length)).toBe(0);

  // 重新进入后上传附件并正式提交，提交成功立即清除草稿
  await fillIdentity(page, portal, "zh");
  const reopened = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, "zh").click());
  expect(reopened.status()).toBe(200);
  await page.getByLabel("债权名称（合同或事由）").fill("正式提交清草稿");
  await page.getByLabel(/本金（元，纯利息/u).fill("321");
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ckdraft.v1.")).length)).toBe(1);
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const attached = await responseFor(page, "POST", `${portal.apiPath}/attachments`, () =>
    page.getByLabel(/^选择并上传附件/u).setInputFiles({
      name: "draft-clear.csv", mimeType: "text/csv", buffer: Buffer.from("k,v\na,1\n"),
    }));
  expect(attached.status()).toBe(200);
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const submitted = await responseFor(page, "POST", `${portal.apiPath}/submission/submit`, () =>
    page.getByRole("button", { name: "正式提交申报" }).click());
  expect(submitted.status()).toBe(200);
  await expect(page.getByText(/申报回执编号/u)).toBeVisible();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ckdraft.v1.")).length)).toBe(0);

  // 写入一份模拟草稿并使链接失效：刷新状态后立即清除
  await page.getByRole("button", { name: "追加/修改申报明细" }).click();
  await page.getByLabel("申报说明（选填）").fill("链接失效前未提交修改");
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ckdraft.v1.")).length)).toBe(1);
  await expect(await page.request.post(`${fixturePath}/link/revoked`)).toBeOK();
  await page.reload();
  await expect(page.getByRole("alert").filter({ hasText: "该专属申报链接已作废" })).toBeVisible();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ckdraft.v1.")).length)).toBe(0);
});

for (const [locale, expectedMsg] of [
  ["zh", "文件没有传完，请重新上传"],
  ["en", "The file did not finish uploading. Please upload it again."],
] as const) {
  test(`${locale} 上传遇服务重启 503 提示重传、保留已填内容、沿用原幂等键且不重复登记`, async ({ page, context, baseURL, portal }) => {
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    await openPortal(page, portal, locale);

    const nameField = locale === "zh" ? "债权名称（合同或事由）" : "Claim name (contract or basis)";
    const noteField = locale === "zh" ? "申报说明（选填）" : "Filing statement (optional)";
    const uploadLabel = locale === "zh" ? /^选择并上传附件/u : /^Choose and upload attachment/u;
    await page.getByLabel(nameField).fill("重启中断测试债权");
    await page.getByLabel(noteField).fill("保留的说明文字");

    // The already-open synthetic form retains its inputs during an explicit
    // widget display retry. Retrying itself is not verification or submission.
    const check = page.getByRole("region", { name: locale === "zh" ? "提交前安全验证" : "Security check before submission" });
    await check.getByRole("button", { name: locale === "zh" ? "重试" : "Retry", exact: true }).click();
    await expect(check.getByRole("status")).toContainText(locale === "zh" ? "请完成安全验证。如果组件没有显示" : "Complete the security verification.");
    await expect(page.getByLabel(nameField)).toHaveValue("重启中断测试债权");
    await expect(page.getByLabel(noteField)).toHaveValue("保留的说明文字");
    await expect(page.getByRole("button", { name: locale === "zh" ? "正式提交申报" : "Submit claim", exact: true })).toBeDisabled();

    const seenKeys: string[] = [];
    let firstUpload = true;
    await page.route(`${portal.apiPath}/attachments`, async (route) => {
      seenKeys.push((await route.request().headerValue("idempotency-key")) ?? "");
      if (firstUpload) {
        firstUpload = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "hono-origin-unreachable" } }),
        });
        return;
      }
      await route.continue();
    });

    await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
    const failed = await responseFor(page, "POST", `${portal.apiPath}/attachments`, () =>
      page.getByLabel(uploadLabel).setInputFiles({
        name: "restart-retry.csv", mimeType: "text/csv", buffer: Buffer.from("item,amount\nrestart,10\n"),
      }));
    expect(failed.status()).toBe(503);
    await expect(page.getByRole("alert").filter({ hasText: expectedMsg })).toBeVisible();
    await expect(page.getByLabel(nameField)).toHaveValue("重启中断测试债权");
    await expect(page.getByLabel(noteField)).toHaveValue("保留的说明文字");

    // 重新验证并重传同一文件：幂等键一致，仅登记 1 份附件
    await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
    const ok = await responseFor(page, "POST", `${portal.apiPath}/attachments`, () =>
      page.getByLabel(uploadLabel).setInputFiles({
        name: "restart-retry.csv", mimeType: "text/csv", buffer: Buffer.from("item,amount\nrestart,10\n"),
      }));
    expect(ok.status()).toBe(200);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect((await records(page)).attachments).toHaveLength(1);
    await expect(page.locator(".attachments li")).toHaveCount(1);
  });
}

test("官方测试密钥完成核验后：必填星号、逾期未缴费与收费标准、已缴状态、债权转让标注全部正确", async ({ page, portal }) => {
  const late = await page.request.post(`${fixturePath}/late-fee`);
  await expect(late).toBeOK();
  const { feeStandard } = await late.json() as { feeStandard: string };

  // 1. 人机验证前必填星号
  await page.goto(portal.portalPath);
  const nameInput = page.locator('input[data-claim-identity="name"]');
  const codeInput = page.locator('input[data-claim-identity="code"]');
  await expect(nameInput).toBeVisible();
  await expect(codeInput).toBeVisible();
  await expect(nameInput.locator("xpath=ancestor::label[1]//span[contains(@class,'required-mark')]")).toBeVisible();
  await expect(codeInput.locator("xpath=ancestor::label[1]//span[contains(@class,'required-mark')]")).toBeVisible();

  // 2. 通过 Cloudflare 官方测试密钥进入门户，检查逾期未缴费事前告知与收费标准
  await fillIdentity(page, portal, "zh");
  const opened = await responseFor(page, "POST", `${portal.apiPath}/session`, () => openButton(page, "zh").click());
  expect(opened.status()).toBe(200);
  await expect(page.getByText("《企业破产法》第 56 条逾期补充申报事前告知")).toBeVisible();
  await expect(page.getByText(`审查费标准：${feeStandard}`)).toBeVisible();
  await expect(page.getByText(/审查费办理：/u)).toBeVisible();

  await page.getByLabel("债权名称（合同或事由）").fill("逾期审查费测试货款");
  await page.getByLabel(/本金（元，纯利息/u).fill("500");
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const attached = await responseFor(page, "POST", `${portal.apiPath}/attachments`, () =>
    page.getByLabel(/^选择并上传附件/u).setInputFiles({
      name: "late-fee-evidence.csv", mimeType: "text/csv", buffer: Buffer.from("item,amount\nlate,500\n"),
    }));
  expect(attached.status()).toBe(200);
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const submit = page.getByRole("button", { name: "正式提交申报" });
  await expect(submit).toBeDisabled();
  await page.getByLabel(/我已知悉本次申报属第 56 条逾期补充申报/u).check();
  await expect(submit).toBeEnabled();
  const submitted = await responseFor(page, "POST", `${portal.apiPath}/submission/submit`, () => submit.click());
  expect(submitted.status()).toBe(200);

  await expect(page.getByText("逾期补充申报（第 56 条） · 审查费状态：未缴")).toBeVisible();
  await expect(page.getByText(/审查费办理：/u)).toBeVisible();
  await page.getByText("全案《债权表》核查与异议（破产法第 58 条）").click();
  const scheduleTable = page.getByRole("table", { name: "全案债权表" });
  await expect(scheduleTable.getByText("未缴", { exact: true })).toBeVisible();

  console.log("SYNTHETIC_CLAIMS_OK unpaid");
  // 3. 登记已缴后刷新，确认显示已缴状态与回单说明，且不再提示未缴办理方式
  const paid = await page.request.post(`${fixturePath}/fee-paid`);
  await expect(paid).toBeOK();
  await page.reload();
  await expect(page.getByText("逾期补充申报（第 56 条） · 审查费状态：已缴")).toBeVisible();
  await expect(page.getByText("已核对银行缴费回单")).toBeVisible();
  await expect(page.getByText(/审查费办理：/u)).toHaveCount(0);
  await page.getByText("全案《债权表》核查与异议（破产法第 58 条）").click();
  await expect(scheduleTable.getByText("已缴", { exact: true })).toBeVisible();

  console.log("SYNTHETIC_CLAIMS_OK paid");
  // 4. 登记债权转让：旧链接提示因转让作废，新链接显示转让溯源标注并保留已缴状态
  const transferred = await page.request.post(`${fixturePath}/transfer`);
  await expect(transferred).toBeOK();
  const next = await transferred.json() as {
    portalPath: string; apiPath: string; name: string; identityCode: string; originalCreditorName: string; transferAmount: number;
  };
  await page.reload();
  await expect(page.getByRole("alert").filter({ hasText: "该专属申报链接已因债权转让作废" })).toBeVisible();

  await page.goto(next.portalPath);
  await page.getByLabel("姓名 / 名称").fill(next.name);
  await page.getByLabel("唯一识别码").fill(next.identityCode);
  await verifyTurnstile(page, PUBLIC_ACTION.claims);
  const reopened = await responseFor(page, "POST", `${next.apiPath}/session`, () => openButton(page, "zh").click());
  expect(reopened.status()).toBe(200);
  await expect(page.locator("#transfer-provenance-title")).toHaveText("债权转让溯源记录");
  await expect(page.getByText(new RegExp(`${next.name}.*受让自.*${next.originalCreditorName}`, "u"))).toBeVisible();
  await expect(page.getByText(/通知日期 2026-08-01.*转让金额\s*[¥￥]\s*500\.00/u)).toBeVisible();
  await expect(page.getByText("备注：全部债权转让")).toBeVisible();
  await expect(page.getByText("逾期补充申报（第 56 条） · 审查费状态：已缴")).toBeVisible();
  console.log("SYNTHETIC_CLAIMS_OK transfer");
});

test("官方测试密钥 + 真实 fork 网关：名册会议渲染并计入临时表决权（第 59 条）", async ({ page, portal: _portal }) => {
  const setup = await page.request.post(`${fixturePath}/provisional-voting`);
  await expect(setup).toBeOK();
  const meeting = await setup.json() as {
    meetingPath: string; code: string; name: string; meetingId: string; pollId: string;
    weightBasis: string; temporaryWeightCount: number;
  };
  expect(meeting.weightBasis).toBe("case_approved_with_temporary");
  expect(meeting.temporaryWeightCount).toBe(1);

  await page.goto(meeting.meetingPath);
  await page.getByLabel(/访问码/u).fill(meeting.code);
  await verifyTurnstile(page, PUBLIC_ACTION.roster);
  const verified = await responseFor(page, "POST", "/api/meeting/roster/verify", () =>
    page.getByRole("button", { name: "核验并参会", exact: true }).click());
  expect(verified.status()).toBe(200);

  await expect(page.getByText(/临时表决权（按《企业破产法》第 59 条核定金额）/u)).toBeVisible();
  await expect(page.getByText(/本户无财产担保债权表决权金额 200,000 元/u)).toBeVisible();
  await expect(page.getByText(/未核定无财产担保债权额/u)).toHaveCount(0);

  await page.getByRole("button", { name: "填写表决", exact: true }).click();
  const ballot = page.locator("section.polls article").filter({ has: page.locator("select") }).first();
  await expect(ballot.locator(".standing")).toContainText("临时表决权");
  await expect(ballot.locator(".standing")).toContainText("200,000");
  await page.locator("section.polls select").first().selectOption("approve");
  const voted = await responseFor(page, "POST", `/api/meeting/roster/polls/${encodeURIComponent(meeting.pollId)}/vote`, () =>
    page.getByRole("button", { name: "确认提交", exact: true }).click());
  expect(voted.status()).toBe(200);
  await expect(page.getByText(/VOT-/u)).toBeVisible();
  console.log("SYNTHETIC_CLAIMS_OK temporary-vote");
});

for (const stage of ["draft", "submitted"]) {
  test("paper intake shows attribution and local date after identity verification: " + stage, async ({ page, portal, request }) => {
    await expect(await request.post(fixturePath + "/paper/" + stage)).toBeOK();
    await openPortal(page, portal);
    const panel = page.getByRole("region", { name: "管理人代录" });
    await expect(panel).toContainText("2024-02-01");
    await expect(panel).toContainText("Asia/Shanghai");
    await expect(panel).toContainText("请联系管理人核对");
    if (stage === "draft") {
      await expect(panel).toContainText("暂不能修改");
      await expect(page.getByRole("button", { name: "保存草稿" })).toHaveCount(0);
      await expect(page.locator('input[type="file"]:enabled')).toHaveCount(0);
    } else {
      await expect(page.getByText(/paper\.txt/).first()).toBeVisible();
    }
  });
}

base("私有版显式启用：真正的浏览器表单和数据库，模拟域名回执先拒绝后提交", async ({ page, request, context, baseURL }) => {
  const local = new URL(baseURL!).origin;
  const widgetOrigin = "https://challenges.cloudflare.com";
  const widgetUrl = widgetOrigin + "/turnstile/v0/api.js?render=explicit";
  const outside = new Set<string>();
  page.on("request", entry => { if (new URL(entry.url()).origin !== local) outside.add(entry.url()); });
  await installTurnstileFixture(context, local, privateFixtureSitekey);
  const portal = await (await request.post(fixturePath + "/reset?mode=private-on")).json() as Portal;
  await request.post(fixturePath + "/siteverify/unregistered");
  await page.goto(portal.portalPath);
  const status = await page.request.get(portal.apiPath + "/status");
  expect(status.headers()["cache-control"]).toBe("no-store");
  expect(status.headers()["referrer-policy"]).toBe("no-referrer");
  expect(await status.json()).toMatchObject({ tokenStatus: "active", privateTurnstileSiteKey: privateFixtureSitekey });
  await fillIdentity(page, portal);
  const rejected = await responseFor(page, "POST", portal.apiPath + "/session", () => openButton(page, "zh").click());
  expect(rejected.status()).toBe(401);
  expect(await records(page)).toMatchObject({ submissions: [], progress: [] });
  await request.post(fixturePath + "/siteverify/registered");
  await verifyTurnstile(page, PUBLIC_ACTION.claims);
  const opened = await responseFor(page, "POST", portal.apiPath + "/session", () => openButton(page, "zh").click());
  expect(opened.status()).toBe(200);
  await expect(page.getByText(/身份已核验/u)).toBeVisible();
  await page.getByLabel("债权名称（合同或事由）").fill("私有版浏览器合成债权");
  await page.getByLabel(/本金（元，纯利息/u).fill("68");
  const submit = page.getByRole("button", { name: "正式提交申报" });
  await expect(submit).toBeDisabled();
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const attached = await responseFor(page, "POST", portal.apiPath + "/attachments", () =>
    page.getByLabel(/^选择并上传附件/u).setInputFiles({
      name: "private-fixture.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic"),
    }));
  expect(attached.status()).toBe(200);
  await expect(page.getByText(/private-fixture\.txt/u)).toBeVisible();
  await expect(submit).toBeDisabled();
  await verifyTurnstile(page, PUBLIC_ACTION.claimsWrite);
  const submitted = await responseFor(page, "POST", portal.apiPath + "/submission/submit", () => submit.click());
  expect(submitted.status()).toBe(200);
  expect(await records(page)).toMatchObject({ submissions: [{ status: "submitted", principal: 68 }], progress: [{ stage: "submitted" }] });
  expect(await (await request.get(fixturePath + "/siteverify")).json()).toEqual({ requests: 4 });
  expect([...outside]).toEqual([widgetUrl]);
});

base("私有版默认关闭：不加载任何外站，表单及受保护的后端路由保持拒绝", async ({ page, request, context, baseURL }) => {
  const local = new URL(baseURL!).origin;
  const outside = new Set<string>();
  page.on("request", entry => { if (new URL(entry.url()).origin !== local) outside.add(entry.url()); });
  await installTurnstileFixture(context, local);
  const portal = await (await request.post(fixturePath + "/reset?mode=private-off")).json() as Portal;
  await page.goto(portal.portalPath);
  const app = page.locator("#app");
  await app.getByLabel("姓名 / 名称").fill(portal.name);
  await app.getByLabel("唯一识别码").fill(portal.identityCode);
  await expect(app.getByRole("alert")).toContainText("安全验证暂未配置");
  await expect(openButton(page, "zh")).toBeDisabled();
  await app.getByRole("button", { name: "重试", exact: true }).click();
  await expect(app.getByRole("alert")).toContainText("安全验证暂未配置");
  await expect(app.getByLabel("姓名 / 名称")).toHaveValue(portal.name);
  await expect(app.getByLabel("唯一识别码")).toHaveValue(portal.identityCode);
  await expect(openButton(page, "zh")).toBeDisabled();
  const status = await request.get(portal.apiPath + "/status");
  expect(status.status()).toBe(200);
  expect(await status.json()).not.toHaveProperty("privateTurnstileSiteKey");
  const denied = await request.post(portal.apiPath + "/session", { data: {
    name: portal.name, identityCode: portal.identityCode, turnstileToken: "fixture",
  } });
  expect(denied.status()).toBe(401);
  expect(await (await request.get(fixturePath + "/siteverify")).json()).toEqual({ requests: 0 });
  expect([...outside]).toEqual([]);
});

for (const locale of ["zh", "en"] as const) {
  test(`ordinary filing keeps input and verifies an interrupted save (${locale})`, async ({ page, portal, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    await openPortal(page, portal, locale);
    const title = page.getByLabel(locale === "zh" ? "债权名称（合同或事由）" : "Claim name (contract or basis)");
    const principal = page.getByLabel(locale === "zh" ? /本金（元，纯利息/u : /^Principal \(/u);
    const save = page.getByRole("button", { name: locale === "zh" ? "保存草稿" : "Save draft", exact: true });
    await title.fill("Synthetic filing receipt");
    await principal.fill("1250.50");
    const path = `${portal.apiPath}/submission`;
    const before = await records(page);
    let refused = 0;
    await page.route(path, async route => {
      if (route.request().method() !== "PUT") return route.continue();
      refused++;
      await route.fulfill({ status: 409, json: { error: { code: "workbook-write-archived" } } });
    });
    expect((await responseFor(page, "PUT", path, () => save.click())).status()).toBe(409);
    await expect(page.getByText(locale === "zh" ? /当前无法保存申报/u : /Your filing could not be saved/u)).toBeVisible();
    await expect(title).toHaveValue("Synthetic filing receipt");
    await expect(save).toBeEnabled();
    expect(refused).toBe(1);
    expect(await records(page)).toEqual(before);
    await page.unroute(path);

    let submitted = 0;
    await page.route(path, async route => {
      if (route.request().method() !== "PUT") return route.continue();
      submitted++;
      const committed = await route.fetch();
      expect(committed.status()).toBe(200);
      await route.fulfill({ status: 503, json: { error: { code: "workbook-write-unconfirmed" } } });
    });
    expect((await responseFor(page, "PUT", path, () => save.click())).status()).toBe(503);
    await expect(page.getByText(locale === "zh" ? /申报保存结果尚未确认/u : /The filing save is not confirmed/u)).toBeVisible();
    await expect(title).toHaveValue("Synthetic filing receipt");
    await expect(save).toBeDisabled();
    const confirmedRows = await records(page);
    expect(confirmedRows.submissions).toHaveLength(1);
    expect(confirmedRows.submissions[0]).toMatchObject({ status: "draft", principal: 1250.5 });
    await page.unroute(path);
    const check = page.getByRole("button", { name: locale === "zh" ? "刷新核对结果" : "Refresh and check", exact: true });
    page.once("dialog", dialog => void dialog.accept());
    expect((await responseFor(page, "GET", path, () => check.click())).status()).toBe(200);
    await expect(title).toHaveValue("Synthetic filing receipt");
    expect(submitted).toBe(1);
    expect(await records(page)).toEqual(confirmedRows);
  });
}

for (const locale of ["zh", "en"] as const) {
  test("paper supplement public projection " + locale, async ({ page, context, baseURL, portal, request }) => {
    await context.addCookies([{ name: "mp_lang", value: locale, url: baseURL! }]);
    await page.setViewportSize({ width: locale === "zh" ? 360 : 390, height: 800 });
    await expect(await request.post(fixturePath + "/paper/returned")).toBeOK();
    const authorization = await openPortal(page, portal, locale);
    const response = await page.request.get(portal.apiPath + "/submission", { headers: { authorization } });
    await expect(response).toBeOK();
    const body: unknown = await response.json();
    const privateFields = /PrivateWorkspaceName|admin@fixture\.test|PrivatePaperOperator|PrivateExceptionReason|PrivateReviewer|InternalReviewReason|InternalPaperNote|fixture-admin|fixture-reviewer/u;
    expect(JSON.stringify(body)).not.toMatch(privateFields);
    const additions = (body as { submission?: { paper?: { additions?: unknown } } }).submission?.paper?.additions;
    expect(additions).toEqual([
      { version: 1, status: "requested", request: "请补交收据", received: "2024-02-02", at: expect.any(String) },
    ]);
    const panel = page.getByRole("region", { name: locale === "zh" ? "管理人代录" : "Recorded by the administrator" });
    await expect(panel).toContainText(locale === "zh" ? "需要补充" : "More information needed");
    await expect(panel).toContainText("请补交收据");
    expect(await page.content()).not.toMatch(privateFields);
  });
}

test("公告先到时等待案件时区，状态失败后可重新读取截止日期", async ({ page, portal }) => {
  await page.route(url => url.pathname.startsWith("/api/public/announcements/"), route => route.fulfill({
    json: { announcement: { title: "测试公告", debtor_name: "测试主体", path: "/", filing_deadline: "2027-01-09" } },
  }));
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  await page.route(portal.apiPath + "/status", async route => {
    if (first) {
      first = false;
      await held;
      await route.abort("timedout");
      return;
    }
    const response = await route.fetch();
    await route.fulfill({ response, json: {
      ...await response.json(), filingTimeZone: "America/Phoenix", effectiveFilingDeadline: "2027-01-09",
    } });
  });
  const banner = page.locator(".case-banner");
  try {
    await page.goto(portal.portalPath, { waitUntil: "domcontentloaded" });
    await expect(banner).toContainText("正在读取申报链接状态");
    await expect(banner.locator("time")).toHaveCount(0);
  } finally { release(); }
  await expect(banner).toContainText("暂时无法确认");
  await expect(banner).not.toContainText("Asia/Shanghai");
  await banner.getByRole("button", { name: "重新读取截止日期" }).click();
  await expect(banner).toContainText("2027-01-09 (America/Phoenix)");
});
