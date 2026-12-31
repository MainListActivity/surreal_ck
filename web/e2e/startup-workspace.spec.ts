import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { expect, test, type BrowserContext, type CDPSession, type Page, type Route, type WebSocketRoute, type TestInfo } from "@playwright/test";
import { CborCodec, RecordId, Table, Uuid } from "surrealdb";
import { buildRuntimeReleases, chooseReleaseRefresh, detectPublishedRelease, OLD_RELEASE, NEW_RELEASE, type RuntimeReleases } from "./runtime-release-fixture";

// Only browser fixtures on loopback. The routing test does not use a real identity, token or API.
const jwt = (claims: Record<string, unknown>) => [
  Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url"),
  Buffer.from(JSON.stringify(claims)).toString("base64url"),
  Buffer.from("fixture").toString("base64url"),
].join(".");

for (const scenario of ["accepted", "bad state", "bad nonce"] as const) {
  test(`local OIDC callback: ${scenario}`, async ({ page, baseURL }) => {
    const origin = baseURL!;
    expect(new URL(origin).hostname).toBe("127.0.0.1");
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const identity = { sub: "local-fixture", exp, iss: origin + "/idp", aud: "isolated-startup" };
    const accessToken = jwt(identity);
    let callbackCommitted = false;
    let documentsAfterCallback = 0;
    let tokenRequests = 0;
    let startupRequests = 0;
    let challenge: string | null = null;
    page.on("response", response => {
      if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
      if (callbackCommitted) documentsAfterCallback++;
      if (new URL(response.url()).pathname === "/auth/callback") callbackCommitted = true;
    });
    await page.route("**/api/rum/**", r => r.fulfill({ status: 204 }));
    await page.route(origin + "/idp/authorize**", async r => {
      const url = new URL(r.request().url());
      challenge = url.searchParams.get("code_challenge");
      const state = url.searchParams.get("state")!;
      const callback = new URL("/auth/callback", origin);
      callback.searchParams.set("code", "fixture-code");
      callback.searchParams.set("state", scenario === "bad state" ? "unissued-state" : state);
      await r.fulfill({ status: 302, headers: { location: callback.href } });
    });
    // Give this isolated sign-in a saved OIDC nonce. The existing SDK must reject a mismatch
    // before the new startup entry or any application data can be requested.
    await page.addInitScript(() => {
      if (window.location.pathname !== "/auth/callback") return;
      const pendingState = new URLSearchParams(window.location.search).get("state");
      const key = "mp.oidc-state." + pendingState;
      const raw = sessionStorage.getItem(key);
      if (raw) sessionStorage.setItem(key, JSON.stringify({ ...JSON.parse(raw), nonce: "local-fixture-nonce" }));
    });
    await page.route(origin + "/api/auth/token", async r => {
      tokenRequests++;
      const form = new URLSearchParams(r.request().postData() ?? "");
      expect(form.get("code")).toBe("fixture-code");
      expect(createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")).toBe(challenge);
      const nonce = scenario === "bad nonce" ? "does-not-match" : "local-fixture-nonce";
      await r.fulfill({ json: {
        access_token: accessToken, id_token: jwt({ ...identity, nonce }), token_type: "Bearer",
        scope: "openid profile email", expires_in: 3600,
      } });
    });
    await page.route(origin + "/api/session/startup-workspace", async r => {
      startupRequests++;
      expect(r.request().headers().authorization).toBe("Bearer " + accessToken);
      expect(r.request().postDataJSON()).toEqual({});
      await r.fulfill({ json: { kind: "empty", canCreate: false } });
    });

    await page.goto("/", { waitUntil: "commit" });
    await expect.poll(() => callbackCommitted).toBe(true);
    if (scenario === "accepted") {
      await expect(page).toHaveURL(origin + "/");
      await expect(page.locator("main.no-workspace")).toBeVisible();
      expect(startupRequests).toBe(1);
      expect(documentsAfterCallback).toBe(0);
    } else {
      await expect(page.getByRole("link", { name: /Back to sign[- ]in|返回登录/iu })).toBeVisible();
      await expect(page.locator("main.no-workspace,.workspace-shell,.editor-shell")).toHaveCount(0);
      expect(startupRequests).toBe(0);
    }
    expect(tokenRequests).toBe(scenario === "bad state" ? 0 : 1);
  });
}

const alpha = { slug: "preview-alpha", name: "Fixture Alpha", dbName: "ws_preview_alpha", role: "admin", lastSelectedAt: null };
const beta = { slug: "preview-beta", name: "Fixture Beta", dbName: "ws_preview_beta", role: "participant", lastSelectedAt: null };

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  return { promise, resolve };
}

async function prepareCallback(page: Page, origin: string, emailVerified?: boolean, profileEmail?: string, subject = "local-selector-fixture", target = alpha, adminRole: "Owner" | "Viewer" = "Owner") {
  expect(new URL(origin).hostname).toBe("127.0.0.1");
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const identity = { sub: subject, exp, iss: origin + "/idp", aud: "isolated-startup", email_verified: emailVerified };
  const accessToken = jwt(identity);
  await page.route("**/api/rum/**", r => r.fulfill({ status: 204 }));
  await page.route(origin + "/idp/authorize**", async r => {
    const req = new URL(r.request().url());
    const callback = new URL("/auth/callback", origin);
    callback.searchParams.set("code", "selector-fixture-code");
    callback.searchParams.set("state", req.searchParams.get("state")!);
    await r.fulfill({ status: 302, headers: { location: callback.href } });
  });
  await page.route(origin + "/api/auth/token", r => r.fulfill({ json: {
    access_token: accessToken, id_token: jwt({ ...identity, email: profileEmail }), expires_in: 3600, token_type: "Bearer", scope: "openid profile email",
  } }));
  return {
    accessToken,
    scoped: { accessToken: jwt({ ...identity, ns: "main", db: target.dbName, ac: target.role, RL: [target.role === "admin" ? adminRole : "Editor"] }), expiresIn: 3600 },
  };
}

// Same URL shape returned by the activation completion page. All identity
// and database traffic remains the existing isolated loopback fixture.
for (const language of ["zh", "en"] as const) {
  const opposite = language === "zh" ? "en" : "zh";
  test.describe(`activation entry locale ${language}`, () => {
    test.use({ locale: opposite === "en" ? "en-US" : "zh-CN" });
    test("explicit root language reaches sign-in and the selected workspace", async ({ page, context, baseURL }) => {
      const origin = baseURL!;
      await context.addCookies([{ name: "mp_lang", value: opposite, url: origin }]);
      const identity = await prepareCallback(page, origin);
      let requestedLocale: string | null = null;
      const expectTag = language === "zh" ? "zh-CN" : "en-US";
      // Record only display values on the actual login page. A locator issued
      // while navigation to the IdP is deliberately held waits for that same
      // navigation; observe the mounted login view before leaving instead.
      await page.addInitScript(() => {
        const observer = new MutationObserver(() => {
          if (location.pathname !== "/auth/login") return;
          const main = document.querySelector("main.auth-page");
          const picker = main?.querySelector("select");
          if (main && picker) sessionStorage.setItem("fixture-login-language", JSON.stringify({
            lang: main.getAttribute("lang"), selected: picker.value,
          }));
        });
        observer.observe(document, { attributes: true, childList: true, subtree: true });
      });
      await page.route(origin + "/idp/authorize**", async route => {
        const req = new URL(route.request().url());
        requestedLocale = req.searchParams.get("ui_locales");
        const callback = new URL("/auth/callback", origin);
        callback.searchParams.set("code", "selector-fixture-code");
        callback.searchParams.set("state", req.searchParams.get("state")!);
        await route.fulfill({ status: 302, headers: { location: callback.href } });
      });
      await page.route(origin + "/api/session/workspaces", route =>
        route.fulfill({ json: { workspaces: [alpha], canCreate: false } }));
      await page.route(origin + "/api/session/switch-workspace", route =>
        route.fulfill({ json: { ok: true, ...identity.scoped } }));
      await page.route(origin + "/api/session/workspace-membership", route =>
        route.fulfill({ json: { state: "admin" } }));
      await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", route =>
        route.fulfill({ status: 404 }));
      await page.route(origin + "/api/session/startup-workspace", route =>
        route.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } }));
      const codec = new CborCodec({});
      await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18818\/rpc/u, socket => {
        socket.onMessage(raw => {
          if (typeof raw === "string") return;
          const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
          const parameters = String(rpc.params?.[0] ?? "");
          const rows = /workspace_write_state/iu.test(parameters) ? [{ key: "current", hosted: false }]
            : /workspace_member/iu.test(parameters) ? [{ role: "admin", active: true, subject: "local-selector-fixture" }] : [];
          const result = rpc.method === "version" ? "surrealdb-4.0.1"
            : rpc.method === "live" || rpc.method === "attach" ? new Uuid("00000000-0000-4000-8000-000000000010")
            : rpc.method === "query"
              ? parameters.split(";").filter(statement => statement.trim()).map(() => ({ status: "OK", time: "0ns", result: rows }))
              : null;
          socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
        });
      });
      await page.goto("/?lang=" + language, { waitUntil: "commit" });
      await expect.poll(() => requestedLocale).toBe(expectTag);
      await expect(page.locator(".workspace-shell")).toBeVisible();
      const loginDisplay = await page.evaluate(() => JSON.parse(sessionStorage.getItem("fixture-login-language") ?? "null"));
      expect(loginDisplay).toEqual({ lang: expectTag, selected: language });
      await expect(page.locator(".sidebar-language select")).toHaveValue(language);
      expect((await context.cookies(origin)).find(cookie => cookie.name === "mp_lang")?.value).toBe(language);
    });
  });
}

// Verify the actual rendered public authentication words in both languages.
// Only the existing loopback OIDC/DB fixtures are used; no real meeting is created.
for (const language of ["zh", "en"] as const) {
  const copy = language === "zh" ? {
    lang: "zh-CN", brand: "吉吉", login: "正在前往安全登录…",
    callbackFailed: "登录回调失败", error: "无法登录，请重试。", back: "返回登录",
    checking: "正在核对你可以访问的工作区…", choose: "选择工作区",
    verifyEmail: "请先验证邮箱，才能查看工作区邀请。", admin: "管理员", member: "成员", meeting: "会议",
  } : {
    lang: "en-US", brand: "Jiji", login: "Opening secure sign-in…",
    callbackFailed: "Could not complete sign-in", error: "Could not sign in. Please try again.", back: "Back to sign-in",
    checking: "Checking which workspaces you can access…", choose: "Choose a workspace",
    verifyEmail: "Verify your email before viewing workspace invitations.", admin: "Admin", member: "Member", meeting: "Meetings",
  };
  test(`public login and callback error render complete ${language} copy`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    await prepareCallback(page, origin);
    let tokenRequests = 0;
    let startupRequests = 0;
    // The regular login heading is transient while its IdP navigation is
    // pending. Observe the DOM before the real navigation, as the activation
    // entry test does, not a copy imported from the application.
    await page.addInitScript(() => {
      const observe = () => {
        if (location.pathname !== "/auth/login") return;
        const main = document.querySelector("main.auth-page");
        const heading = main?.querySelector("h1")?.textContent?.trim();
        const brand = main?.querySelector(".brand .name")?.textContent?.trim();
        const picker = main?.querySelector("select");
        if (heading && brand && picker) sessionStorage.setItem("fixture-auth-copy", JSON.stringify({
          heading, brand, lang: main?.getAttribute("lang"), selected: picker.value,
        }));
      };
      new MutationObserver(observe).observe(document, { attributes: true, childList: true, subtree: true });
      observe();
    });
    await page.route(origin + "/idp/authorize**", route => {
      const callback = new URL("/auth/callback", origin);
      callback.searchParams.set("code", "fixture-rejected-code");
      callback.searchParams.set("state", "fixture-unissued-state");
      return route.fulfill({ status: 302, headers: { location: callback.href } });
    });
    await page.route(origin + "/api/auth/token", route => {
      tokenRequests++;
      return route.fulfill({ status: 400 });
    });
    await page.route(origin + "/api/session/startup-workspace", route => {
      startupRequests++;
      return route.fulfill({ status: 400 });
    });
    await page.goto("/?lang=" + language, { waitUntil: "commit" });
    const heading = page.getByRole("heading", { name: copy.callbackFailed, exact: true });
    await expect(heading).toBeVisible();
    const error = page.getByText(copy.error, { exact: true });
    await expect(error).toBeVisible();
    const back = page.getByRole("link", { name: copy.back, exact: true });
    await expect(back).toBeVisible();
    await expect(page.locator("main.auth-page")).toHaveAttribute("lang", copy.lang);
    const login = await page.evaluate(() => JSON.parse(sessionStorage.getItem("fixture-auth-copy") ?? "null"));
    expect(login).toEqual({ heading: copy.login, brand: copy.brand, lang: copy.lang, selected: language });
    expect(tokenRequests).toBe(0);
    expect(startupRequests).toBe(0);
    console.log("PUBLIC_AUTH_COPY_WITNESS " + JSON.stringify({ language, login, callbackHeading: await heading.innerText(), error: await error.innerText(), back: await back.innerText(), tokenRequests, startupRequests }));
  });

  test(`actual login picker and selected workspace meeting entry render complete ${language} copy`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    const identity = await prepareCallback(page, origin, false);
    const peer = await prepareLoginTimingSocket(context, false);
    const first = barrier();
    const requests: unknown[] = [];
    await page.route(origin + "/api/session/workspaces", route =>
      route.fulfill({ json: { workspaces: [alpha, beta], canCreate: false } }));
    await page.route(origin + "/api/session/switch-workspace", route =>
      route.fulfill({ json: { ok: true, ...identity.scoped } }));
    await page.route(origin + "/api/session/workspace-membership", route =>
      route.fulfill({ json: { state: "admin" } }));
    await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", route => route.fulfill({ status: 404 }));
    await page.route(origin + "/api/session/startup-workspace", async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      expect(route.request().headers().authorization).toBe("Bearer " + identity.accessToken);
      if (body.workspaceSlug === alpha.slug) return route.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } });
      expect(body).toEqual({});
      await first.promise;
      return route.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } });
    });
    let unexpectedMeetingRequests = 0;
    await page.route(origin + "/api/meeting/**", route => {
      unexpectedMeetingRequests++;
      return route.fulfill({ status: 403 });
    });
    await page.route(origin + "/api/meeting/v2/member", route => {
      const command = route.request().postDataJSON();
      if (!command || typeof command !== "object" || Object.keys(command).length !== 1 || command.op !== "capability") {
        unexpectedMeetingRequests++;
        return route.fulfill({ status: 403 });
      }
      return route.fulfill({ json: { guestEnabled: false, version: "fixture" } });
    });
    await page.route(origin + "/api/meeting/sfu/availability", route => {
      expect(route.request().method()).toBe("GET");
      return route.fulfill({ json: { enabled: false, maxSeats: 0 } });
    });
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/roster-meetings", route => {
      expect(route.request().method()).toBe("GET");
      return route.fulfill({ json: { meetings: [] } });
    });
    // No device can be acquired by this fixture. Any unexpected acquisition
    // attempt is recorded and fails the test rather than starting media.
    await page.addInitScript(() => {
      const devices = navigator.mediaDevices;
      if (!devices) return;
      for (const name of ["getUserMedia", "getDisplayMedia"] as const) {
        if (typeof devices[name] !== "function") continue;
        Object.defineProperty(devices, name, {
          value: () => {
            sessionStorage.setItem("fixture-unexpected-media", name);
            return Promise.reject(new DOMException("Media is not part of this navigation fixture", "NotAllowedError"));
          },
        });
      }
    });
    // The callback only owns startup selection for the exact "/" return
    // destination. Language is already fixed by the cookie above; a query
    // parameter would test a different, full-navigation destination.
    let phase = "startup";
    let checkingText = "";
    try {
      await page.goto("/", { waitUntil: "commit" });
      try {
        await expect.poll(() => requests).toEqual([{}]);
        const checking = page.getByRole("heading", { name: copy.checking, exact: true });
        await expect(checking).toBeVisible();
        checkingText = await checking.innerText();
        expect(peer.liveSnapshot().opened).toBe(0);
      } finally { first.resolve(); }
      phase = "picker";
      const heading = page.getByRole("heading", { name: copy.choose, exact: true });
      const hint = page.getByText(copy.verifyEmail, { exact: true });
      await expect(heading).toBeVisible();
      await expect(hint).toBeVisible();
      await expect(page.locator("main.auth-page")).toHaveAttribute("lang", copy.lang);
      const admin = page.locator(`button[data-workspace-choice="${alpha.slug}"]`);
      const member = page.locator(`button[data-workspace-choice="${beta.slug}"]`);
      await expect(admin.getByText(alpha.name, { exact: true })).toBeVisible();
      await expect(admin.getByText(copy.admin, { exact: true })).toBeVisible();
      await expect(member.getByText(beta.name, { exact: true })).toBeVisible();
      await expect(member.getByText(copy.member, { exact: true })).toBeVisible();
      await expect(admin).toBeEnabled();
      await expect(member).toBeEnabled();
      const picker = { heading: await heading.innerText(), hint: await hint.innerText(), admin: await admin.innerText(), member: await member.innerText() };
      phase = "workspace";
      await admin.click();
      await expect(page).toHaveURL(origin + "/w/" + alpha.slug);
      await expect(page.locator(".workspace-shell")).toBeVisible();
      const meeting = page.locator(".side-nav").getByRole("button", { name: copy.meeting, exact: true });
      await expect(meeting).toBeVisible();
      await expect(meeting).toBeEnabled();
      const meetingText = await meeting.innerText();
      phase = "meeting";
      await meeting.click();
      await expect(page).toHaveURL(origin + "/w/" + alpha.slug + "/meeting");
      await expect(page.getByTestId("meeting-screen")).toBeVisible();
      await expect(page.getByTestId("meeting-room")).toHaveCount(0);
      await expect(page.getByTestId("prejoin-enter")).toHaveCount(0);
      expect(await page.evaluate(() => sessionStorage.getItem("fixture-unexpected-media"))).toBeNull();
      expect(unexpectedMeetingRequests).toBe(0);
      expect(requests).toEqual([{}, { workspaceSlug: alpha.slug }]);
      console.log("PICKER_MEETING_COPY_WITNESS " + JSON.stringify({ language, checking: checkingText, picker, meeting: meetingText, selectedWorkspace: alpha.slug, enteredMeetingPage: true, acquiredMedia: false, unexpectedMeetingRequests }));
    } catch (error) {
      // Only fixed labels/roles and counts from the isolated fixture.
      // Do not dump the DOM, URL, request bodies or authentication material.
      console.log("PICKER_MEETING_COPY_FAILURE " + JSON.stringify({
        language, phase, startupRequestCount: requests.length,
        checkingHeadingVisible: await page.getByRole("heading", { name: copy.checking, exact: true }).isVisible().catch(() => false),
        checkingTextVisible: await page.getByText(copy.checking, { exact: true }).isVisible().catch(() => false),
        authHeadingCount: await page.locator("main.auth-page h1").count().catch(() => -1),
        pickerHeadingVisible: await page.getByRole("heading", { name: copy.choose, exact: true }).isVisible().catch(() => false),
        workspaceRowCount: await page.locator("main.auth-page .workspace-row").count().catch(() => -1),
        meetingEntryVisible: await page.locator(".side-nav").getByRole("button", { name: copy.meeting, exact: true }).isVisible().catch(() => false),
        unexpectedMeetingRequests,
      }));
      throw error;
    }
  });
}

test("回调到选择器可点的 HTML、JS 和 CSS 不超过 102 KiB gzip", async ({ page, baseURL }) => {
  const origin = baseURL!;
  await prepareCallback(page, origin);
  await page.route(origin + "/api/session/startup-workspace", route =>
    route.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } }));
  const assets = new Set<string>();
  const warm = new Set<string>();
  let callback = false;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== origin) return;
    if (url.pathname === "/auth/callback" && request.isNavigationRequest()) callback = true;
    if (!callback && request.resourceType() === "fetch" && url.pathname.startsWith("/assets/")) warm.add(url.pathname);
    // 按发起而非完成统计，包含动态导入和还在排队的预载，不靠文件名猜依赖。
    if (callback && /\.(?:m?js|css)$/u.test(url.pathname)) assets.add(url.pathname);
  });
  await page.goto("/", { waitUntil: "commit" });
  await page.getByRole("button", { name: /Fixture Alpha/u }).click({ trial: true });
  // 匿名首页必须先去登录；别把进库连接分包挪到跨导航的 keepalive 预取。
  expect([...warm]).toEqual([]);
  expect(callback).toBe(true);
  const workbookPreload = page.locator('link[rel="modulepreload"][fetchpriority="low"][href^="/assets/workbook-list-"]');
  await expect(workbookPreload).toHaveCount(1);
  const readerAsset = await workbookPreload.getAttribute("href");
  expect(readerAsset).toMatch(/^\/assets\/workbook-list-[\w-]+\.js$/u);
  const readerCode = readFileSync(new URL("../dist/startup-e2e" + readerAsset, import.meta.url), "utf8");
  expect(readerCode).not.toMatch(/\b(createFromTemplate|importCsvWorkbook|importXlsxWorkbook|saveCheckRules)\b/u);
  expect([...assets].some(file => /\/(workbooks|csv-import|xlsx-parse-task|dashboard-store|ActivityPanel)-/.test(file))).toBe(false);
  expect([...assets].some(file => file.endsWith(".js"))).toBe(true);
  expect([...assets].some(file => file.endsWith(".css"))).toBe(true);
  // 包含整份入口，移到内联的代码也计入。每个文件按独立 HTTP gzip 响应计算。
  const sizes = ["/index.html", ...assets].map(file => {
    const bytes = gzipSync(readFileSync(new URL("../dist/startup-e2e" + file, import.meta.url))).length;
    return { file, bytes };
  });
  const total = sizes.reduce((sum, item) => sum + item.bytes, 0);
  console.log("Callback gzip bytes", total);
  expect(total, JSON.stringify(sizes.sort((a, b) => b.bytes - a.bytes))).toBeLessThanOrEqual(102 * 1024);
});

test("explicit login still warms only static same-origin assets", async ({ page, baseURL }) => {
  const origin = baseURL!;
  const warm = new Set<string>();
  let crossOriginAsset = false;
  page.on("request", request => {
    const url = new URL(request.url());
    if (request.resourceType() !== "fetch" || !url.pathname.startsWith("/assets/")) return;
    if (url.origin !== origin) crossOriginAsset = true;
    else warm.add(url.pathname);
  });
  await page.route(origin + "/idp/authorize**", r => r.fulfill({ status: 200, contentType: "text/html", body: "<title>Test IdP</title>" }));
  await page.goto("/auth/login", { waitUntil: "commit" });
  await expect.poll(() => warm.size).toBe(3);
  expect([...warm].every(path => /^\/assets\/[\w.-]+-[\w-]{8}\.js$/u.test(path))).toBe(true);
  expect(crossOriginAsset).toBe(false);
  const bytes = [...warm].reduce((sum, path) =>
    sum + gzipSync(readFileSync(new URL("../dist/startup-e2e" + path, import.meta.url))).length, 0);
  expect(bytes).toBeLessThanOrEqual(108 * 1024);
});

test("approved picker waits for this login, never opens a socket first, and recovers the remaining authorized choices", async ({ page, baseURL }) => {
  const origin = baseURL!;
  await page.addInitScript(() => { Object.defineProperty(AbortSignal, "any", { value: undefined }); });
  const identity = await prepareCallback(page, origin);
  const first = barrier();
  const refresh = barrier();
  const requests: unknown[] = [];
  const sockets: string[] = [];
  page.on("websocket", socket => { sockets.push(new URL(socket.url()).hostname); });
  await page.route(origin + "/api/session/startup-workspace", async r => {
    const body = r.request().postDataJSON();
    requests.push(body);
    expect(r.request().headers().authorization).toBe("Bearer " + identity.accessToken);
    if (body.listOnly) {
      await refresh.promise;
      await r.fulfill({ json: { kind: "choices", workspaces: [beta] } });
    } else if (body.workspaceSlug) {
      await r.fulfill({ status: 403, json: { error: { code: "workspace-forbidden" } } });
    } else {
      await first.promise;
      await r.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } });
    }
  });

  await page.goto("/", { waitUntil: "commit" });
  try {
    await expect.poll(() => requests).toEqual([{}]);
    await expect(page.getByText(/Checking which workspaces|正在核对你可以访问/u)).toBeVisible();
    await expect(page.locator(".workspace-row")).toHaveCount(0);
    expect(sockets).toEqual([]);
  } finally { first.resolve(); }
  await expect(page.locator(".workspace-startup .workspace-row")).toHaveCount(2);
  await expect(page.getByRole("button", { name: /Fixture Alpha/u })).toBeEnabled();
  expect(sockets).toEqual([]);
  await page.getByRole("button", { name: /Fixture Alpha/u }).click();
  try {
    await expect.poll(() => requests).toEqual([{}, { workspaceSlug: alpha.slug }, { listOnly: true }]);
    await expect(page.getByRole("button", { name: /Fixture Alpha/u })).toHaveCount(0);
    await expect(page.getByText(/You don’t have access|无权访问该工作区/u)).toBeVisible();
  } finally { refresh.resolve(); }
  await expect(page.getByRole("button", { name: /Fixture Beta/u })).toBeEnabled();
  await expect(page.getByRole("button", { name: /Fixture Alpha/u })).toHaveCount(0);
  await expect(page).toHaveURL(origin + "/");
  expect(sockets).toEqual([]);
});

for (const language of ["zh", "en"] as const) {
  const text = language === "zh" ? {
    denied: /无权访问该工作区/u, account: "当前登录账号：", back: "回到我的工作区", change: "切换账号",
  } : {
    denied: /You don’t have access to this workspace/u, account: "Currently signed in as:", back: "Back to my workspaces", change: "Switch account",
  };
  const email = "synthetic-access-fixture@example.test";
  const blockedSlug = "fixture-inaccessible";
  test(`拒绝访问 ${language}：只显示本人身份，返回自己的工作区`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    await prepareCallback(page, origin, true, email);
    const requests: unknown[] = [];
    const sockets: unknown[] = [];
    page.on("websocket", socket => sockets.push(socket));
    await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", r => r.fulfill({ status: 404 }));
    await page.route(origin + "/api/session/startup-workspace", r => {
      requests.push(r.request().postDataJSON());
      return r.fulfill({ status: 403, json: { error: { code: "workspace-forbidden", message: "Fixture private owner", workspace: "Fixture private workspace" } } });
    });
    await page.route(origin + "/api/session/workspaces", r => r.fulfill({ json: { workspaces: [], canCreate: false } }));
    await page.goto("/w/" + blockedSlug, { waitUntil: "commit" });
    await expect(page.getByText(text.denied)).toBeVisible();
    await expect(page.locator(".access-recovery")).toContainText(text.account);
    await expect(page.locator(".access-recovery bdi")).toHaveText(email);
    await expect(page.getByRole("button", { name: text.change })).toBeEnabled();
    await expect(page.locator("main")).not.toContainText(/Fixture private|fixture-inaccessible/u);
    expect(requests).toEqual([{ workspaceSlug: blockedSlug }]);
    expect(sockets).toEqual([]);
    await page.getByRole("button", { name: text.back }).click();
    await expect(page).toHaveURL(origin + "/");
    await expect(page.locator("main.no-workspace")).toBeVisible();
    expect(requests).toEqual([{ workspaceSlug: blockedSlug }]);
    expect(sockets).toEqual([]);
  });

  test(`已登录无工作区 ${language}：拒绝页支持切换账号并清除原会话`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const accessToken = jwt({ sub: "local-wrong-account", email, exp, iss: origin + "/idp", aud: "isolated-startup" });
    await page.addInitScript(({ token, expiration }) => {
      if (window.location.pathname !== "/w/fixture-inaccessible") return;
      sessionStorage.setItem("oidc.access_token", token);
      sessionStorage.setItem("oidc.exp", String(expiration));
    }, { token: accessToken, expiration: exp });
    await page.route("**/api/rum/**", r => r.fulfill({ status: 204 }));
    await page.route(origin + "/api/session/workspaces", r => r.fulfill({ json: { workspaces: [], canCreate: false } }));
    const authorizations: URL[] = [];
    await page.route(origin + "/idp/authorize**", r => {
      authorizations.push(new URL(r.request().url()));
      return r.fulfill({ status: 200, contentType: "text/html", body: "<title>Fixture isolated login</title>" });
    });
    const sockets: unknown[] = [];
    page.on("websocket", socket => sockets.push(socket));
    await page.goto("/w/" + blockedSlug, { waitUntil: "commit" });
    await expect(page.getByText(text.denied)).toBeVisible();
    await expect(page.locator(".access-recovery bdi")).toHaveText(email);
    await expect(page.getByRole("button", { name: text.back })).toBeEnabled();
    await expect(page.locator("main")).not.toContainText(blockedSlug);
    await page.getByRole("button", { name: text.change }).click();
    await expect(page).toHaveURL(origin + "/auth/login?signedOut=1");
    expect(await page.evaluate(() => sessionStorage.getItem("oidc.access_token"))).toBeNull();
    expect(sockets).toEqual([]);
    await expect(page.getByRole("heading", { name: language === "en" ? "You’re signed out" : "已退出登录", exact: true })).toBeVisible();
    expect(authorizations).toHaveLength(0);
    // A deliberately started top-level login has fresh PKCE and no old workspace destination.
    await page.getByRole("button", { name: language === "en" ? "Sign in again" : "重新登录", exact: true }).click();
    await expect.poll(() => authorizations.length).toBe(1);
    await expect(page).toHaveURL(/\/idp\/authorize\?/u);
    expect(authorizations[0].searchParams.get("prompt")).toBe("login");
    expect(authorizations[0].searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizations[0].searchParams.get("ui_locales")).toBe(language === "en" ? "en-US" : "zh-CN");
    expect(authorizations[0].href).not.toContain(blockedSlug);
  });
}

for (const scenario of ["single workspace", "direct workspace", "invitation or restricted root"] as const) {
  test(`normal login direct behavior: ${scenario}`, async ({ page, baseURL }) => {
    const origin = baseURL!;
    const identity = await prepareCallback(page, origin);
    const target = "/w/" + alpha.slug;
    const invitation = "/?invitation=fixture";
    const path = scenario === "invitation or restricted root" ? invitation : scenario === "direct workspace" ? target + "?fixture=1#anchor" : "/";
    const requests: unknown[] = [];
    await page.route(origin + "/api/session/startup-workspace", async r => {
      requests.push(r.request().postDataJSON());
      await r.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } });
    });
    // Exercise only routing, not a database in this browser-level callback test.
    let invitationReturn = false;
    if (scenario === "invitation or restricted root") await page.route(origin + invitation, async r => {
      invitationReturn = true;
      await r.fulfill({ status: 200, contentType: "text/plain", body: "Existing invitation path" });
    });

    await page.goto("/auth/login?returnTo=" + encodeURIComponent(path), { waitUntil: "commit" });
    if (scenario === "invitation or restricted root") {
      await expect(page.getByText("Existing invitation path")).toBeVisible();
      expect(invitationReturn).toBe(true);
      expect(requests).toEqual([]);
    } else {
      await expect.poll(() => requests.length).toBe(1);
      await expect(page).toHaveURL(origin + path);
      expect(requests).toEqual(scenario === "direct workspace" ? [{ workspaceSlug: alpha.slug }] : [{}]);
    }
    await expect(page.locator(".workspace-startup")).toHaveCount(0);
  });
}

test("changing the login generation while the authorization list is pending hides every old name", async ({ page, baseURL }) => {
  const origin = baseURL!;
  await prepareCallback(page, origin);
  const pending = barrier();
  let requests = 0;
  await page.route(origin + "/api/session/startup-workspace", async r => {
    requests++;
    await pending.promise;
    await r.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } });
  });
  await page.goto("/", { waitUntil: "commit" });
  try {
    await expect.poll(() => requests).toBe(1);
    await page.evaluate(() => sessionStorage.setItem("oidc.access_token", "next-local-fixture"));
  } finally { pending.resolve(); }
  await expect(page.getByText(/Your session has expired|会话已过期，请重新登录/u)).toBeVisible();
  await expect(page.locator(".workspace-row")).toHaveCount(0);
  expect(requests).toBe(1);
});

test("initial membership failure stays in callback and rechecks only on explicit request", async ({ page, baseURL }) => {
  const origin = baseURL!;
  await prepareCallback(page, origin);
  const requests: unknown[] = [];
  const sockets: string[] = [];
  page.on("websocket", socket => sockets.push(new URL(socket.url()).hostname));
  await page.route(origin + "/api/session/startup-workspace", async r => {
    const body = r.request().postDataJSON();
    requests.push(body);
    if (body.listOnly) await r.fulfill({ json: { kind: "choices", workspaces: [beta] } });
    else await r.fulfill({ status: 503, json: { error: { code: "workspace-startup-membership-unavailable" } } });
  });
  await page.goto("/", { waitUntil: "commit" });
  await expect(page.locator(".workspace-startup [role=alert]")).toBeVisible();
  await expect(page.locator(".workspace-row")).toHaveCount(0);
  expect(requests).toEqual([{}]);
  await page.locator(".workspace-recheck").click();
  await expect(page.getByRole("button", { name: /Fixture Beta/u })).toBeEnabled();
  expect(requests).toEqual([{}, { listOnly: true }]);
  expect(sockets).toEqual([]);
});

test("单行重查保留健康行；失效行不能再重试，且整个过程不换票/不开库", async ({ page, baseURL }) => {
  const origin = baseURL!;
  await prepareCallback(page, origin);
  const checked = barrier();
  const requests: unknown[] = [];
  const sockets: unknown[] = [];
  page.on("websocket", socket => sockets.push(socket));
  await page.route(origin + "/api/session/startup-workspace", async r => {
    const input = r.request().postDataJSON();
    requests.push(input);
    if ("recheckSlug" in input) {
      await checked.promise;
      return r.fulfill({ json: { kind: "choices", workspaces: [{ ...beta, availability: "inactive" }] } });
    }
    return r.fulfill({ json: { kind: "choices", workspaces: [alpha, { ...beta, availability: "unverifiable" }] } });
  });
  await page.goto("/", { waitUntil: "commit" });
  const good = page.getByRole("button", { name: /Fixture Alpha/u });
  const bad = page.getByRole("button", { name: /Fixture Beta/u });
  await bad.click();
  try {
    await expect.poll(() => requests).toEqual([{}, { recheckSlug: beta.slug }]);
    await expect(good).toBeEnabled();
    await expect(bad).toBeDisabled();
  } finally { checked.resolve(); }
  await expect(bad).toContainText(/联系管理员|Contact an admin/u);
  await expect(bad).toBeDisabled();
  await expect(good).toBeEnabled();
  expect(requests).toHaveLength(2);
  expect(sockets).toHaveLength(0);
});

for (const verified of [false, true]) {
  test(`邀请提示只取决于本人的邮箱状态，不影响已绑定工作区：verified=${verified}`, async ({ page, baseURL }) => {
    const origin = baseURL!;
    await prepareCallback(page, origin, verified);
    const requests: unknown[] = [];
    await page.route(origin + "/api/session/startup-workspace", r => {
      requests.push(r.request().postDataJSON());
      return r.fulfill({ json: { kind: "choices", workspaces: [alpha] } });
    });
    await page.goto("/", { waitUntil: "commit" });
    await expect(page.getByRole("button", { name: /Fixture Alpha/u })).toBeEnabled();
    const hint = page.getByText(/请先验证邮箱，才能查看工作区邀请|Verify your email before viewing workspace invitations/u);
    if (verified) await expect(hint).toHaveCount(0);
    else await expect(hint).toBeVisible();
    expect(requests).toEqual([{}]);
  });
}

test("授权后首页分包不等待 App 下载，授权前无业务请求或数据库连接", async ({ page, baseURL }) => {
  const origin = baseURL!;
  const identity = await prepareCallback(page, origin);
  const app = barrier();
  const authorize = barrier();
  const traffic: string[] = [];
  let pending = false;
  let readiness = 0;
  page.on("websocket", () => traffic.push("ws"));
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (/^\/assets\/(WorkspaceScreen|EditorScreen)-.*\.js$/u.test(path)) traffic.push(path.split("-")[0]!);
    if (path === "/api/session/workspace-selection-receipts/v1/status" && request.method() === "GET") return;
    if (path.startsWith("/api/") && !path.startsWith("/api/rum/") &&
      !["/api/rum", "/api/auth/token", "/api/session/startup-workspace"].includes(path)) traffic.push("api");
  });
  await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", async route => {
    readiness++;
    expect(route.request().method()).toBe("GET");
    expect(route.request().headers()["x-workspace-selection-slug"]).toBe(alpha.slug);
    await route.fulfill({ status: 404 }); // Old Origin, before any versioned mutation.
  });
  await page.route(/\/assets\/App-[\w-]+\.js$/u, async route => {
    await app.promise;
    await route.continue();
  });
  await page.route(origin + "/api/session/startup-workspace", async route => {
    if (!route.request().postDataJSON().workspaceSlug) {
      await route.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } });
      return;
    }
    pending = true;
    await authorize.promise;
    await route.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } });
  });
  try {
    await page.goto("/", { waitUntil: "commit" });
    await page.getByRole("button", { name: /Fixture Alpha/u }).click();
    await expect.poll(() => pending).toBe(true);
    expect(traffic).toEqual([]);
    expect(readiness).toBe(1);
    authorize.resolve();
    await expect.poll(() => traffic).toEqual(["/assets/WorkspaceScreen"]);
  } finally {
    authorize.resolve();
    app.resolve();
  }
});

test("回调界面分包阻塞时已换票，挂载后只消费一次结果", async ({ page, baseURL }) => {
  const origin = baseURL!;
  await prepareCallback(page, origin);
  const view = barrier();
  let blocked = false;
  let exchanges = 0;
  let checks = 0;
  page.on("request", request => {
    if (request.url() === origin + "/api/auth/token") exchanges++;
  });
  await page.route(/\/assets\/callback-[\w-]+\.js$/u, async route => {
    blocked = true;
    await view.promise;
    await route.continue();
  });
  await page.route(origin + "/api/session/startup-workspace", async route => {
    checks++;
    await route.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } });
  });
  try {
    await page.goto("/", { waitUntil: "commit" });
    await expect.poll(() => blocked).toBe(true);
    await expect.poll(() => exchanges).toBe(1);
    expect(checks).toBe(0);
  } finally {
    view.resolve();
  }
  await expect(page.getByRole("button", { name: /Fixture Alpha/u })).toBeVisible();
  expect(exchanges).toBe(1);
  expect(checks).toBe(1);
});

test.describe("回调业务计时", () => {
  test.use({ userAgent: "SckSynth/1" });
  for (const optOut of [false, true]) {
    test(optOut ? "GPC 阻止采集" : "只发送固定模板和时长，不传回调、工作区或凭据", async ({ page, baseURL }) => {
      const origin = baseURL!;
      const rows: string[] = [];
      await page.addInitScript(block => {
        Object.defineProperty(navigator, "globalPrivacyControl", { value: block });
      }, optOut);
      await prepareCallback(page, origin);
      await page.route(origin + "/api/session/startup-workspace", route =>
        route.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } }));
      await page.route(origin + "/api/rum", async route => {
        const req = route.request();
        const row = req.postDataJSON();
        if (row.metric) {
          const headers = await req.allHeaders();
          expect(headers.cookie ?? headers.authorization ?? headers.referer).toBeUndefined();
          expect(row).toEqual({ metric: expect.any(String), path: "/auth/callback", value: expect.any(Number), release: "a".repeat(40) });
          rows.push(row.metric);
        }
        await route.fulfill({ status: 204 });
      });
      await page.goto("/", { waitUntil: "commit" });
      await page.getByRole("button", { name: /Fixture Alpha/u }).click({trial:true});
      if (optOut) {
        await page.waitForLoadState("networkidle");
        expect(rows).toEqual([]);
      } else await expect.poll(() => rows).toEqual(["TOKEN_START", "PICKER_READY"]);
    });
  }
});

test("已发送新版选库但结果不明：只重查名单，不回落到旧写入路径", async ({ page, baseURL }) => {
  const origin = baseURL!;
  await prepareCallback(page, origin);
  const legacy: unknown[] = [];
  let calls = 0;
  await page.route(origin + "/api/session/startup-workspace", route => {
    const body: unknown = route.request().postDataJSON();
    legacy.push(body);
    return route.fulfill({ json: { kind: "choices", workspaces: [alpha, beta] } });
  });
  const prefix = origin + "/api/session/workspace-selection-receipts/v1";
  await page.route(prefix + "/status", route => route.fulfill({
    json: { protocol: "workspace-scope-receipt/v1", allowed: true },
  }));
  await page.route(prefix + "/startup", route => {
    calls++;
    const input = route.request().postDataJSON() as Record<string, unknown>;
    expect(input.workspaceSlug).toBe(alpha.slug);
    expect(String(input.requestId).length).toBe(36);
    expect(String(input.proof).length).toBe(43);
    return route.fulfill({ status: 409, json: { error: { code: "workspace-selection-result-unknown" } } });
  });
  await page.goto("/", { waitUntil: "commit" });
  await page.getByRole("button", { name: /Fixture Alpha/u }).click();
  await expect(page.getByText(/暂时无法确认工作区是否已切换|Could not confirm the workspace switch/u)).toBeVisible();
  await expect(page.getByRole("button", { name: /Fixture Alpha/u })).toBeVisible();
  expect(calls).toBe(1);
  expect(legacy).toEqual([{}, { listOnly: true }]);
});

test("首页跳转不等待登录界面，界面随后挂载不会重复发起登录", async ({ page, baseURL }) => {
  const ui = barrier();
  const redirect = barrier();
  let attempts = 0;
  await page.route("**/assets/login-*.js", async route => {
    await ui.promise;
    await route.continue();
  });
  await page.route(baseURL + "/idp/authorize**", async route => {
    attempts++;
    await redirect.promise;
    await route.fulfill({ status: 204 });
  });
  try {
    await page.goto("/", { waitUntil: "commit" });
    await expect.poll(() => attempts).toBe(1);
    redirect.resolve();
    ui.resolve();
    await page.waitForSelector("#app > *", { state: "attached" });
    expect(attempts).toBe(1);
    const tries = await page.evaluate(() => sessionStorage.getItem("ck.auth.auto-redirect.v1"));
    expect(JSON.parse(tries ?? "[]")).toHaveLength(1);
  } finally {
    ui.resolve();
    redirect.resolve();
  }
});

// Route fulfilment only touches loopback documents; there is no real identity or billing transaction.
test("CSP script-src self allows the valid HTML data block, without any configuration fetch", async ({ page, baseURL }) => {
  const requestPaths: string[] = [];
  page.on("request", request => requestPaths.push(new URL(request.url()).pathname));
  await page.route("**/auth/login?signedOut=1&lang=en", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": "script-src 'self'; connect-src 'self'" } });
  });
  await page.goto("/auth/login?signedOut=1&lang=en");
  await expect(page.getByRole("heading", { name: "You’re signed out" })).toBeVisible();
  expect(await page.locator("#sck-runtime-config").textContent()).toContain(baseURL + "/idp");
  expect(requestPaths).not.toContain("/runtime-config.json");
  expect(await page.locator("html").getAttribute("data-runtime-config")).toBeNull();
});

for (const [name, path] of [["application", "/"], ["claim entry", "/claims/fixture/claim-fixture"], ["embedded sign-in", "/auth/embed.html"]] as const) {
  test(`${name} stops before authentication or customer traffic when the HTML config is invalid`, async ({ page, baseURL }) => {
    const unexpected: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.origin !== baseURL || /^\/(api|idp|rpc)\//u.test(url.pathname)) unexpected.push(url.pathname);
    });
    await page.route(url => url.pathname === path, async route => {
      if (!route.request().isNavigationRequest()) return route.continue();
      const response = await route.fetch();
      const html = await response.text();
      expect(html).toContain('id="sck-runtime-config"');
      await route.fulfill({ response, body: html.replace(/(<script id="sck-runtime-config" type="application\/json">)[^<]*(<\/script>)/u, "$1null$2") });
    });
    await page.goto(path + "?lang=en");
    await expect(page.locator("html")).toHaveAttribute("data-runtime-config", "invalid");
    await expect(page.locator(".sck-runtime-config-error")).toBeVisible();
    expect(unexpected).toEqual([]);
  });
}

// Exercise the first-workspace dialog through the existing loopback API/SDK
// fixtures. The real browser mounts the production application and runs its
// normal navigation, connection and startup components.
test("first trial workspace uses one completed entry", async ({ page, context, baseURL }) => {
  const origin = baseURL!;
  const identity = await prepareCallback(page, origin, true);
  let trialCreated = false;
  let trialStarts = 0;
  let switches = 0;
  let listsAfterTrial = 0;
  let opened = 0;
  let authenticated = 0;
  await page.route(origin + "/api/session/startup-workspace", route =>
    route.fulfill({ json: { kind: "empty", canCreate: true } }));
  await page.route(origin + "/api/session/workspaces", async route => {
    const created = trialCreated;
    if (created) {
      const request = ++listsAfterTrial;
      // Hold one ordinary list response briefly, leaving any later entry free
      // to complete. No authentication failure or malformed response injected.
      if (request === 2) await new Promise(resolve => setTimeout(resolve, 350));
    }
    await route.fulfill({ json: { workspaces: created ? [alpha] : [], canCreate: true } });
  });
  await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", route =>
    route.fulfill({ status: 404 }));
  await page.route(origin + "/api/session/switch-workspace", route => {
    switches++;
    return route.fulfill({ json: { ok: true, ...identity.scoped } });
  });
  await page.route(origin + "/api/session/workspace-membership", route =>
    route.fulfill({ json: { state: "admin" } }));
  await page.route(origin + "/api/pro-trial/accounts", route =>
    route.fulfill({ json: [{ key: "fixture-account", name: "Trial fixture" }] }));
  await page.route(origin + "/api/pro-trial/preview**", route =>
    route.fulfill({ json: {
      revision: "fixture-revision", researchRate: 1, startedAt: "2027-01-01T00:00:00Z",
      endsAt: "2027-01-08T00:00:00Z", allowance: 500, collections: [], capacity: [],
      reminderHours: [], excludes: [], expiry: "", fixture: true,
    } }));
  const jobId = "a".repeat(64);
  await page.route(origin + "/api/pro-trial/start**", route => {
    trialStarts++;
    expect(route.request().postDataJSON()).toMatchObject({ slug: alpha.slug, name: alpha.name });
    return route.fulfill({ status: 202, json: { jobId } });
  });
  await page.route(origin + "/api/pro-trial/jobs/" + jobId, route => {
    trialCreated = true;
    return route.fulfill({ json: { state: "succeeded", result: {
      slug: alpha.slug, startedAt: "2027-01-01T00:00:00Z", endsAt: "2027-01-08T00:00:00Z", state: "active",
    } } });
  });
  const codec = new CborCodec({});
  await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18818\/rpc/u, socket => {
    const connection = ++opened;
    socket.onMessage(raw => {
      if (typeof raw === "string") return;
      const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
      if (rpc.method === "authenticate") authenticated++;
      const query = String(rpc.params?.[0] ?? "");
      const rows = /workspace_write_state/iu.test(query) ? [{ key: "current", hosted: false }]
        : /workspace_member/iu.test(query) ? [{ role: "admin", active: true, subject: "local-selector-fixture" }] : [];
      const result = rpc.method === "version" ? "surrealdb-4.0.1"
        : rpc.method === "live" || rpc.method === "attach" ? new Uuid("00000000-0000-4000-8000-000000000010")
        : rpc.method === "query" ? query.split(";").filter(s => s.trim()).map(() => ({ status: "OK", time: "0ns", result: rows }))
        : null;
      socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
    });
    socket.onClose(() => console.log("trial fixture socket closed", connection));
  });
  await page.goto("/?lang=en", { waitUntil: "commit" });
  await page.getByRole("button", { name: "New workspace" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(alpha.name);
  await page.getByRole("textbox", { name: "Workspace identifier" }).fill(alpha.slug);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Start 7-day Pro trial" }).click();
  await expect(page).toHaveURL(origin + "/w/" + alpha.slug);
  await expect.poll(async () => {
    return await page.locator(".workspace-shell").count()
      + await page.getByText("Could not connect to your workspace.", { exact: true }).count();
  }).toBe(1);
  // Let the previously delayed ordinary list response settle. Check stable
  // final state, rather than accepting a transient successful render.
  await page.waitForTimeout(700);
  console.log("trial fixture result", JSON.stringify({ trialStarts, switches, listsAfterTrial, opened, authenticated,
    workspace: await page.locator(".workspace-shell").count(),
    failure: await page.getByText("Could not connect to your workspace.", { exact: true }).count() }));
  expect(trialStarts).toBe(1);
  expect(switches).toBe(1);
  expect(opened).toBe(1);
  expect(authenticated).toBe(1);
  await expect(page.locator(".workspace-shell")).toBeVisible();
  await expect(page.getByText("Could not connect to your workspace.", { exact: true })).toHaveCount(0);
});

for (const abandoned of ["success", "failure"] as const) {
  test(`a superseded workspace initialization ignores its late ${abandoned}`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: "en", url: origin }]);
    const identity = await prepareCallback(page, origin);
    await page.route(origin + "/api/session/startup-workspace", route =>
      route.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } }));
    const delayed = barrier();
    let subsequentLists = 0;
    let switchCount = 0;
    let selectedRole = alpha.role;
    let sockets = 0;
    const diagnostics: unknown[] = [];
    await page.route(origin + "/api/rum/error", async route => {
      diagnostics.push(route.request().postDataJSON());
      await route.fulfill({ status: 204 });
    });
    await page.route(origin + "/api/session/workspaces", async route => {
      const sequence = ++subsequentLists;
      if (sequence === 1) {
        await delayed.promise;
        if (abandoned === "failure") {
          await route.fulfill({ status: 400, json: { error: { code: "fixture-list-failed" } } });
          return;
        }
      }
      await route.fulfill({ json: { workspaces: [alpha, beta], canCreate: false } });
    });
    await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", route =>
      route.fulfill({ status: 404 }));
    await page.route(origin + "/api/session/switch-workspace", route => {
      switchCount++;
      expect(route.request().postDataJSON()).toEqual({ workspaceSlug: beta.slug });
      selectedRole = beta.role;
      // Use the same isolated fixture identity and its normally selected
      // participant workspace, never a real token or account.
      const claims = JSON.parse(Buffer.from(identity.accessToken.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
      return route.fulfill({ json: { ok: true, accessToken: jwt({ ...claims, ns: "main", db: beta.dbName, ac: beta.role, RL: ["Editor"] }), expiresIn: 3600 } });
    });
    await page.route(origin + "/api/session/workspace-membership", route =>
      route.fulfill({ json: { state: selectedRole } }));
    const codec = new CborCodec({});
    await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18818\/rpc/u, socket => {
      sockets++;
      socket.onMessage(raw => {
        if (typeof raw === "string") return;
        const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
        const query = String(rpc.params?.[0] ?? "");
        const rows = /workspace_write_state/iu.test(query) ? [{ key: "current", hosted: false }] : [];
        const result = rpc.method === "version" ? "surrealdb-4.0.1"
          : rpc.method === "live" || rpc.method === "attach" ? new Uuid("00000000-0000-4000-8000-000000000010")
          : rpc.method === "query" ? query.split(";").filter(s => s.trim()).map(() => ({ status: "OK", time: "0ns", result: rows }))
          : null;
        socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
      });
    });
    await page.goto("/", { waitUntil: "commit" });
    await expect(page.locator(".workspace-shell")).toBeVisible();
    await expect(page).toHaveURL(origin + "/w/" + alpha.slug);
    // Normal history navigation, with one list read held in flight.
    await page.evaluate(slug => {
      history.pushState({}, "", "/w/" + slug);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, beta.slug);
    await expect.poll(() => subsequentLists).toBe(1);
    await page.goBack();
    await expect(page).toHaveURL(origin + "/w/" + alpha.slug);
    await expect(page.locator(".workspace-shell")).toBeVisible();
    await expect.poll(() => subsequentLists).toBe(2);
    delayed.resolve();
    await page.waitForTimeout(400);
    await expect(page.locator(".workspace-shell")).toBeVisible();
    await expect(page.getByText("Could not connect to your workspace.", { exact: true })).toHaveCount(0);
    expect(switchCount).toBe(0);
    expect(sockets).toBe(1);
    expect(diagnostics.filter(item => JSON.stringify(item).includes("workspace-entry:"))).toEqual([]);

    if (abandoned === "success") {
      // The ordinary workspace picker still performs one real new entry for
      // a different listed workspace, and route startup reuses that entry.
      await page.locator("button.workspace-name").click();
      await page.locator(`[data-workspace-choice="${beta.slug}"]`).click();
      await expect(page).toHaveURL(origin + "/w/" + beta.slug);
      await expect(page.locator(".workspace-shell")).toBeVisible();
      await expect(page.locator("button.workspace-name")).toHaveText(beta.name);
      expect(switchCount).toBe(1);
      expect(sockets).toBe(2);
    }
  });
}

for (const language of ["en", "zh"] as const) {
  test(`a failed connection can reconnect without signing in again (${language})`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    const identity = await prepareCallback(page, origin);
    const diagnostics: Record<string, unknown>[] = [];
    let sockets = 0;
    let switches = 0;
    await page.route(origin + "/api/rum/error", async route => {
      diagnostics.push(route.request().postDataJSON());
      await route.fulfill({ status: 204 });
    });
    await page.route(origin + "/api/session/startup-workspace", route =>
      route.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } }));
    await page.route(origin + "/api/session/workspaces", route =>
      route.fulfill({ json: { workspaces: [alpha], canCreate: false } }));
    await page.route(origin + "/api/session/switch-workspace", route => {
      switches++;
      return route.fulfill({ json: { ok: true, ...identity.scoped } });
    });
    await page.route(origin + "/api/session/workspace-membership", route =>
      route.fulfill({ json: { state: "admin" } }));
    const codec = new CborCodec({});
    await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18818\/rpc/u, socket => {
      const connection = ++sockets;
      socket.onMessage(raw => {
        if (typeof raw === "string") return;
        const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
        if (connection === 1 && rpc.method === "authenticate") {
          // A real failed connection through the SDK, not an injected page error.
          // This deliberately inert diagnostic marker must never be reported.
          socket.send(Buffer.from(codec.encode({ id: rpc.id, error: { code: -32000, message: "fixture-private-diagnostic-marker" } })));
          return;
        }
        const query = String(rpc.params?.[0] ?? "");
        const rows = /workspace_write_state/iu.test(query) ? [{ key: "current", hosted: false }] : [];
        const result = rpc.method === "version" ? "surrealdb-4.0.1"
          : rpc.method === "live" || rpc.method === "attach" ? new Uuid("00000000-0000-4000-8000-000000000010")
          : rpc.method === "query" ? query.split(";").filter(s => s.trim()).map(() => ({ status: "OK", time: "0ns", result: rows }))
          : null;
        socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
      });
    });
    await page.goto("/", { waitUntil: "commit" });
    const failure = language === "en" ? "Could not connect to your workspace." : "工作区连接失败。";
    await expect(page.getByText(failure, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: language === "en" ? "Sign in again" : "重新登录" })).toBeVisible();
    await expect(page.locator(".workspace-shell")).toHaveCount(0);
    expect(sockets).toBe(1);
    await expect.poll(() => diagnostics.filter(item => item.msg === "workspace-entry:authentication").length).toBe(1);
    const report = diagnostics.find(item => item.msg === "workspace-entry:authentication")!;
    expect(Object.keys(report).filter(key => key !== "r").sort()).toEqual(["k", "l", "msg", "p", "v"]);
    expect(JSON.stringify(diagnostics)).not.toContain("fixture-private-diagnostic-marker");
    expect(JSON.stringify(diagnostics)).not.toContain(identity.scoped.accessToken);
    await page.getByRole("button", { name: language === "en" ? "Reconnect" : "重新连接", exact: true }).click();
    await expect(page.locator(".workspace-shell")).toBeVisible();
    await expect(page).toHaveURL(origin + "/w/" + alpha.slug);
    await expect(page.getByText(failure, { exact: true })).toHaveCount(0);
    expect(sockets).toBe(2);
    expect(switches).toBe(0);
  });
}

// Normal browser lifecycle coverage, using only isolated loopback API/SDK fixtures.
test("fresh login opens the selected read-only workspace", async ({ page, baseURL }) => {
  const origin = baseURL!;
  const identity = await prepareCallback(page, origin, true, "viewer@example.test", "viewer", alpha, "Viewer");
  await page.route(origin + "/api/session/startup-workspace", r =>
    r.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } }));
  await page.route(origin + "/api/session/workspace-membership", r => r.fulfill({ json: { state: "admin" } }));
  const peer = await prepareLoginTimingSocket(page.context(), true, { readOnly: true });
  await page.goto("/", { waitUntil: "commit" });
  await expect.poll(() => peer.liveSnapshot().opened).toBeGreaterThan(0);
  await expect(page.getByText(peer.workbookName, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "New document" })).toBeDisabled();
  await expect(page.getByRole("link", { name: "Upgrade or renew" }).first()).toHaveAttribute("href", /billing/);
  await expect(page.getByText(/workspace is read-only|工作区.*只读/i).first()).toBeVisible();
  await expect(page.locator(".workspace-shell")).toBeVisible();
  await expect(page.locator("button.workspace-name")).toHaveText(alpha.name);
});

async function prepareSessionTab(tab: Page, origin: string, target = alpha, subject = "local-selector-fixture") {
  const identity = await prepareCallback(tab, origin, true, `${subject}@example.test`, subject, target);
  await tab.route(origin + "/api/session/startup-workspace", r =>
    r.fulfill({ json: { kind: "selected", target, ticket: identity.scoped } }));
  await tab.route(origin + "/api/session/workspaces", r =>
    r.fulfill({ json: { workspaces: [target], canCreate: false } }));
  await tab.route(origin + "/api/session/switch-workspace", r =>
    r.fulfill({ json: { ok: true, ...identity.scoped } }));
  await tab.route(origin + "/api/session/workspace-selection-receipts/v1/status", r => r.fulfill({ status: 404 }));
  await tab.route(origin + "/api/session/workspace-membership", r => r.fulfill({ json: { state: target.role } }));
}
async function sessionTabDatabase(tab: Page, observe?: (socket: WebSocketRoute) => void) {
  const codec = new CborCodec({});
  await tab.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18818\/rpc/u, socket => {
    observe?.(socket);
    socket.onMessage(raw => {
      if (typeof raw === "string") return;
      const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
      const query = String(rpc.params?.[0] ?? "");
      const rows = /workspace_write_state/iu.test(query) ? [{ key: "current", hosted: false }] : [];
      const result = rpc.method === "version" ? "surrealdb-4.0.1"
        : rpc.method === "live" || rpc.method === "attach" ? new Uuid("00000000-0000-4000-8000-000000000010")
        : rpc.method === "query" ? query.split(";").filter(s => s.trim()).map(() => ({ status: "OK", time: "0ns", result: rows }))
        : null;
      socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
    });
  });
}
async function enterSessionTab(tab: Page) {
  await tab.bringToFront();
  await tab.goto("/", { waitUntil: "commit" });
  await expect(tab.locator(".workspace-shell")).toBeVisible();
  await expect(tab.locator("button.workspace-name")).toHaveText(alpha.name);
}

for (const language of ["en", "zh"] as const) {
  test(`same-browser tabs follow explicit session ending (${language})`, async ({ page, context, browser, baseURL }) => {
    const origin = baseURL!;
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    const second = await context.newPage();
    await prepareSessionTab(page, origin);
    await prepareSessionTab(second, origin);
    await page.addInitScript(() => {
      document.addEventListener("click", event => {
        const button = event.target instanceof Element ? event.target.closest("button") : null;
        const label = button?.textContent?.trim();
        if (label === "Sign out" || label === "切换账号") {
          // Capture the actual ordinary button event, not Playwright's scheduling.
          sessionStorage.setItem("fixture-local-end-at", String(Date.now()));
        }
      }, true);
    });
    const firstConnections = { opened: 0, closed: 0, lastCloseAt: 0 };
    await sessionTabDatabase(page, socket => {
      firstConnections.opened++;
      let acknowledged = false;
      socket.onClose((code, reason) => {
        if (acknowledged) return;
        acknowledged = true;
        firstConnections.closed++;
        firstConnections.lastCloseAt = Date.now();
        socket.close({ code, reason });
      });
    });
    // Mocked WebSocket routes do not produce Page's network WebSocket event.
    // Observe the actual client-side open/close on the per-page mock server.
    // Keep separate counters for a normal document reload: its old document
    // is destroyed, while the currently connected document must explicitly close.
    await second.addInitScript(() => {
      window.addEventListener("storage", (event) => {
        // Record time only, never the shared value or any user/session data.
        if (event.key === "ck.session.revision.v1") {
          sessionStorage.setItem("fixture-session-end-at", String(Date.now()));
        }
      });
    });
    let secondConnections = { opened: 0, closed: 0, lastCloseAt: 0 };
    let delayCloseAcknowledgement = false;
    const acknowledgeClose = barrier();
    await sessionTabDatabase(second, socket => {
      const counters = secondConnections;
      counters.opened++;
      let acknowledged = false;
      socket.onClose((code, reason) => {
        if (acknowledged) return;
        acknowledged = true;
        counters.closed++;
        counters.lastCloseAt = Date.now();
        // Delay only the final retirement acknowledgement. The receiving view
        // and the outgoing close request must not wait for this simulated peer.
        const release = delayCloseAcknowledgement ? acknowledgeClose.promise : Promise.resolve();
        void release.then(() => socket.close({ code, reason })).catch(() => {});
      });
    });
    await enterSessionTab(page);
    await enterSessionTab(second);
    await expect.poll(() => secondConnections.opened - secondConnections.closed).toBe(1);
    // An ordinary refresh does not end the session in either tab.
    secondConnections = { opened: 0, closed: 0, lastCloseAt: 0 };
    await second.reload({ waitUntil: "commit" });
    await expect(second.locator(".workspace-shell")).toBeVisible();
    await page.bringToFront();
    await expect(page.locator(".workspace-shell")).toBeVisible();
    await expect.poll(() => secondConnections.opened - secondConnections.closed).toBe(1);
    const openedBeforeEnd = secondConnections.opened;
    const separate = await browser.newContext();
    try {
      await separate.addCookies([{ name: "mp_lang", value: language, url: origin }]);
      const otherDevice = await separate.newPage();
      await prepareSessionTab(otherDevice, origin);
      await sessionTabDatabase(otherDevice);
      await enterSessionTab(otherDevice);
      if (language === "zh") {
        // Exercise the application's existing unsaved-content indicator in
        // the retiring view without adding or editing real records.
        await second.bringToFront();
        await second.locator(".workspace-shell").evaluate(el => el.setAttribute("data-unsaved", "true"));
      }
      // All future normal sign-ins from the initiating tab select a different
      // isolated fixture workspace. The receiving tab must stay retired.
      await prepareSessionTab(page, origin, beta, "local-new-session-fixture");
      await page.bringToFront();
      const action = language === "en" ? "Sign out" : "切换账号";
      delayCloseAcknowledgement = true;
      const button = page.getByRole("button", { name: action, exact: true });
      await expect(button).toBeEnabled();
      await expect.poll(() => firstConnections.opened - firstConnections.closed).toBe(1);
      const firstClosedBeforeEnd = firstConnections.closed;
      await button.click();
      // The initiating tab must close its own transport too. Observe the
      // isolated per-page server's close event, not a UI loading indicator.
      await expect.poll(() => firstConnections.closed).toBe(firstClosedBeforeEnd + 1);
      const localEndAt = await page.evaluate(() => Number(sessionStorage.getItem("fixture-local-end-at")));
      expect(localEndAt).toBeGreaterThan(0);
      expect(firstConnections.lastCloseAt - localEndAt).toBeGreaterThanOrEqual(0);
      expect(firstConnections.lastCloseAt - localEndAt).toBeLessThanOrEqual(1_000);
      // A live background tab closes its retiring socket without a reload.
      await expect.poll(() => secondConnections.closed).toBe(openedBeforeEnd);
      await second.bringToFront();
      const notice = language === "en" ? "Signed out in another tab" : "已在其他标签页退出";
      await expect(second.getByRole("heading", { name: notice, exact: true })).toBeVisible();
      await expect(second.locator(".workspace-shell")).toHaveCount(0);
      await expect(second.getByRole("button", { name: language === "en" ? "Sign in again" : "重新登录", exact: true })).toBeEnabled();
      if (language === "zh") await expect(second.getByText("此标签页有未保存的编辑。会话已结束，重新登录后请核对草稿。", { exact: true })).toBeVisible();
      expect(await second.evaluate(() => Boolean(sessionStorage.getItem("oidc.access_token")))).toBe(false);
      const receivedAt = await second.evaluate(() => Number(sessionStorage.getItem("fixture-session-end-at")));
      expect(receivedAt).toBeGreaterThan(0);
      expect(secondConnections.lastCloseAt - receivedAt).toBeGreaterThanOrEqual(0);
      expect(secondConnections.lastCloseAt - receivedAt).toBeLessThanOrEqual(1_000);
      acknowledgeClose.resolve();
      // A new page opened before sign-in completes must ask for explicit sign-in too.
      const freshPage = await context.newPage();
      await prepareSessionTab(freshPage, origin, beta, "local-new-session-fixture");
      await sessionTabDatabase(freshPage);
      await freshPage.goto(origin + "/", { waitUntil: "commit" });
      await expect(freshPage.getByRole("heading", { name: language === "en" ? "You’re signed out" : "已退出登录", exact: true })).toBeVisible();
      await expect(freshPage.locator(".workspace-shell")).toHaveCount(0);
      await freshPage.reload({ waitUntil: "commit" });
      await expect(freshPage.getByRole("heading", { name: language === "en" ? "You’re signed out" : "已退出登录", exact: true })).toBeVisible();
      await page.bringToFront();
      const signInAgain = language === "en" ? "Sign in again" : "重新登录";
      const cancelableSignIn = (route: Route) => route.fulfill({ status: 200, contentType: "text/html",
        body: '<title>Fixture sign-in</title><a href="/">Cancel sign-in</a>' });
      await page.route(origin + "/idp/authorize**", cancelableSignIn);
      // Normal cancellation at the simulated identity provider: return to the
      // application without completing the sign-in request.
      await page.getByRole("button", { name: signInAgain, exact: true }).click();
      await page.getByRole("link", { name: "Cancel sign-in" }).click();
      await expect(page.getByRole("heading", { name: language === "en" ? "You’re signed out" : "已退出登录", exact: true })).toBeVisible();
      await expect(page.locator(".workspace-shell")).toHaveCount(0);
      await page.unroute(origin + "/idp/authorize**", cancelableSignIn);
      await page.getByRole("button", { name: signInAgain, exact: true }).click();
      await expect(page.locator(".workspace-shell")).toBeVisible();
      await expect(page.locator("button.workspace-name")).toHaveText(beta.name);
      await freshPage.bringToFront();
      await freshPage.goto(origin + "/", { waitUntil: "commit" });
      await expect(freshPage.locator(".workspace-shell")).toBeVisible();
      await expect(freshPage.locator("button.workspace-name")).toHaveText(beta.name);
      await freshPage.reload({ waitUntil: "commit" });
      await expect(freshPage.locator("button.workspace-name")).toHaveText(beta.name);
      await freshPage.close();
      await second.bringToFront();
      await second.reload({ waitUntil: "commit" });
      await expect(second.getByRole("heading", { name: notice, exact: true })).toBeVisible();
      await expect(second.locator(".workspace-shell")).toHaveCount(0);
      expect(secondConnections.opened).toBe(openedBeforeEnd);
      await otherDevice.bringToFront();
      await otherDevice.reload({ waitUntil: "commit" });
      await expect(otherDevice.locator(".workspace-shell")).toBeVisible();
      await expect(otherDevice.locator("button.workspace-name")).toHaveText(alpha.name);
    } finally {
      acknowledgeClose.resolve();
      await separate.close();
    }
  });
}

test("ordinary activated-account sign-in completes in the browser and survives a fresh page", async ({ page, context, baseURL }) => {
  const origin = baseURL!;
  await prepareSessionTab(page, origin);
  await sessionTabDatabase(page);
  await enterSessionTab(page);
  const activatedSubject = "activated-fixture";
  await prepareSessionTab(page, origin, beta, activatedSubject);
  const nonce = randomUUID();
  const proof = nonce + "." + createHash("sha256").update(nonce + ":" + activatedSubject).digest("base64url");
  await page.goto(origin + "/auth/login#activated=" + proof, { waitUntil: "commit" });
  await expect(page.locator(".workspace-shell")).toBeVisible();
  await expect(page.locator("button.workspace-name")).toHaveText(beta.name);
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator("button.workspace-name")).toHaveText(beta.name);
  const freshPage = await context.newPage();
  try {
    await prepareSessionTab(freshPage, origin, beta, activatedSubject);
    await sessionTabDatabase(freshPage);
    await freshPage.goto(origin + "/", { waitUntil: "commit" });
    await expect(freshPage.locator("button.workspace-name")).toHaveText(beta.name);
  } finally { await freshPage.close(); }
});

test("session ending during ordinary startup keeps the receiving view retired", async ({ page, context, baseURL }) => {
  const origin = baseURL!;
  const second = await context.newPage();
  await context.addCookies([{ name: "mp_lang", value: "en", url: origin }]);
  await prepareSessionTab(page, origin);
  await prepareSessionTab(second, origin);
  await sessionTabDatabase(page);
  let sockets = 0;
  await sessionTabDatabase(second, () => { sockets++; });
  await enterSessionTab(page);
  const entered = barrier(), release = barrier(), finished = barrier();
  const identity = await prepareCallback(second, origin);
  await second.route(origin + "/api/session/startup-workspace", async r => {
    entered.resolve(); await release.promise;
    try { await r.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } }); }
    catch { /* Ordinary in-flight startup may have been canceled by the retiring view. */ }
    finally { finished.resolve(); }
  });
  await second.goto("/", { waitUntil: "commit" });
  try {
    await entered.promise;
    await page.bringToFront();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await second.bringToFront();
    await expect(second.getByRole("heading", { name: "Signed out in another tab", exact: true })).toBeVisible();
  } finally { release.resolve(); }
  await finished.promise;
  await second.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(second.getByRole("heading", { name: "Signed out in another tab", exact: true })).toBeVisible();
  await expect(second.locator(".workspace-shell")).toHaveCount(0);
  expect(sockets).toBe(0);
});


// Same loopback login and workspace fixtures as the functional tests. Unlike a
// mounted SPA or a redirect document, this IdP fixture includes an editable
// field and an actionable submit button. No live identity or data is used.
const loginProbeNetwork = { latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000, offline: false };
const staticProbePath = /^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|css)$/u;

async function prepareLoginProbe(page: Page, origin: string) {
  const identity = await prepareCallback(page, origin);
  let destination: string | undefined;
  let submitted = 0;
  await page.route(origin + "/idp/authorize**", async route => {
    const request = new URL(route.request().url());
    const callback = new URL("/auth/callback", origin);
    callback.searchParams.set("code", "selector-fixture-code");
    callback.searchParams.set("state", request.searchParams.get("state")!);
    destination = callback.href;
    await route.fulfill({ status: 200, contentType: "text/html", body:
      '<title>Fixture sign-in</title><form action="/idp/fixture-continue"><label>Fixture account<input name="example" required></label><button type="submit">Continue sign-in</button></form>' });
  });
  await page.route(origin + "/idp/fixture-continue**", async route => {
    submitted++;
    expect(destination).toBeDefined();
    await route.fulfill({ status: 302, headers: { location: destination! } });
  });
  await page.route(origin + "/api/session/workspaces", route =>
    route.fulfill({ json: { workspaces: [alpha], canCreate: false } }));
  await page.route(origin + "/api/session/switch-workspace", route =>
    route.fulfill({ json: { ok: true, ...identity.scoped } }));
  await page.route(origin + "/api/session/workspace-membership", route =>
    route.fulfill({ json: { state: "admin" } }));
  await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", route =>
    route.fulfill({ status: 404 }));
  await page.route(origin + "/api/session/startup-workspace", route =>
    route.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } }));
  // Existing healthy loopback and no-active-trial read-only fixture shapes.
  await page.route(origin + "/api/health", route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: { status: "ok", surrealdb: "up" } });
  });
  await page.route(origin + "/api/workspaces/" + alpha.slug + "/pro-trial/reminder", route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ body: "null", contentType: "application/json" });
  });
  // Ordinary read-only summary for this synthetic workspace; no case exists
  // in either workbook-list variant. Keep the request and normal UI path.
  await page.route(origin + "/api/workspaces/" + alpha.slug + "/creditor-announcements/progress", route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: { progress: {
      publishedAnnouncements: 0, latestFilingDeadline: null, rosterSize: 0,
      externalSubmitted: 0, needsInfo: 0, pendingDecision: 0, publishedDecisions: 0,
      rosterMeetingCount: 0, openRosterMeetingCount: 0, latestOpenMeeting: null,
    } } });
  });
  return () => submitted;
}

// Fixed event labels only. These are timings at the simulated SDK peer, not
// a network handshake or authenticated production database duration.
type ProbeStamp = { label: string; time: number };
type OrdinaryObservationReply = { rows: unknown[]; reject?: false } | { reject: true };
const observedLiveTables = ["workspace_write_state", "workspace_member_recheck", "activity_event", "user_notification", "other"] as const;
type ObservedLiveTable = typeof observedLiveTables[number];
type PeerLiveEvent = { kind: "opened" | "closed" | "registered" | "released" | "session-attach"; connection: number; time: number; table?: ObservedLiveTable; ordinal?: number };

// Keep the fixture's original aggregate counter, while distinguishing an
// actual managed LIVE query from the SDK 4.x session-attach RPC. Never log
// query text, parameters, session identities or server-provided values.
function observedLiveTable(statement: string, bindings: Readonly<Record<string, unknown>>): ObservedLiveTable {
  const target = /\bFROM\s+(\$[a-z0-9_]+|[a-z0-9_]+)/iu.exec(statement)?.[1];
  const value = target?.startsWith("$") ? bindings[target.slice(1)] : target;
  const table = value instanceof Table ? value.name : typeof value === "string" ? value : "";
  return observedLiveTables.find(name => name === table) ?? "other";
}
function liveTableCounts(): Record<ObservedLiveTable, number> {
  return { workspace_write_state: 0, workspace_member_recheck: 0, activity_event: 0, user_notification: 0, other: 0 };
}

async function prepareLoginTimingSocket(context: BrowserContext, populated: boolean, options: { readOnly?: boolean; caseTemplate?: boolean; rejectWorkbookRead?: () => boolean; businessRead?: (statement: string) => OrdinaryObservationReply | undefined } = {}) {
  const codec = new CborCodec({});
  let liveSequence = 0;
  let memberReads = 0;
  let templateReads = 0;
  let workbookRejected = 0;
  let stamps: ProbeStamp[] = [];
  let connectionSequence = 0;
  let closedConnections = 0;
  const liveEvents: PeerLiveEvent[] = [];
  const registered = liveTableCounts();
  const released = liveTableCounts();
  const active = new Map<string, { connection: number; table: ObservedLiveTable; ordinal: number }>();
  let attachments = 0;
  const liveId = () => new Uuid("00000000-0000-4000-8000-" + String(++liveSequence).padStart(12, "0"));
  function registerLive(connection: number, table: ObservedLiveTable) {
    const id = liveId();
    const ordinal = liveSequence;
    registered[table]++;
    active.set(String(id), { connection, table, ordinal });
    liveEvents.push({ kind: "registered", connection, table, ordinal, time: Date.now() });
    return id;
  }
  function releaseLive(id: string, connection: number) {
    const entry = active.get(id);
    if (!entry || entry.connection !== connection) {
      // A release which cannot be correlated is still an observable change.
      released.other++;
      liveEvents.push({ kind: "released", connection, table: "other", time: Date.now() });
      return;
    }
    active.delete(id);
    released[entry.table]++;
    liveEvents.push({ kind: "released", ...entry, time: Date.now() });
  }
  function liveSnapshot() {
    const activeCounts = liveTableCounts();
    for (const entry of active.values()) activeCounts[entry.table]++;
    return { total: liveSequence, attachments, opened: connectionSequence, closed: closedConnections,
      registered: { ...registered }, released: { ...released }, active: activeCounts };
  }
  const workbookName = "Example workbook";
  function queryLabel(statement: string) {
    if (/^\s*SELECT \* FROM workbook WHERE lifecycle = NONE OR lifecycle = 'active' ORDER BY updated_at DESC\s*$/iu.test(statement)) return "firstList";
    if (/^\s*SELECT is_admin, disabled_at FROM user WHERE id = fn::current_user\(\) AND kind = 'human' LIMIT 1\s*$/iu.test(statement)) return "memberRead";
    if (/workspace_write_state/iu.test(statement)) return /^\s*LIVE\s+SELECT\b/iu.test(statement) ? "writeSubscription" : "writeRead";
    return undefined;
  }
  function queryResult(statement: string, register: () => Uuid) {
    if (/^\s*LIVE\s+SELECT\b/iu.test(statement)) return register();
    if (options.caseTemplate && /^\s*SELECT \* FROM workbook_template ORDER BY sort_order\s*$/iu.test(statement)) {
      templateReads++;
      return [{ id: new RecordId("workbook_template", "bankruptcy-claims"), key: "bankruptcy-claims",
        label: "Example template", default_name: "Example workbook", icon: "scale", accent: "#8A5A3C",
        sort_order: 60, sheet_defs: [], column_defs: [] }];
    }
    switch (queryLabel(statement)) {
      case "firstList": return populated ? [{
        id: new RecordId("workbook", "example"), name: workbookName,
        lifecycle: "active", updated_at: "2026-01-01T00:00:00Z",
      }] : [];
      case "writeRead": return [{ key: "current", hosted: options.readOnly === true }];
      case "memberRead": memberReads++; return [{ is_admin: true, disabled_at: null }];
      default: return /workspace_member/iu.test(statement) ? [{ role: "admin", active: true, subject: "local-selector-fixture" }] : [];
    }
  }
  await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18818\/rpc/u, socket => {
    const connection = ++connectionSequence;
    liveEvents.push({ kind: "opened", connection, time: Date.now() });
    socket.onClose(() => {
      closedConnections++;
      liveEvents.push({ kind: "closed", connection, time: Date.now() });
      for (const [id, entry] of active) if (entry.connection === connection) releaseLive(id, connection);
    });
    const series = stamps;
    const mark = (label: string) => series.push({ label, time: Date.now() });
    mark("socketPeerOpened");
    socket.onMessage(raw => {
      if (typeof raw === "string") return;
      const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
      const send = (result: unknown) => socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
      if (rpc.method === "authenticate") mark("authPeerRequest");
      const statements = String(rpc.params?.[0] ?? "").split(";").filter(statement => statement.trim());
      const labels = statements.map(queryLabel);
      const observed = (rpc.method === "query_stream" || rpc.method === "query") && options.businessRead
        ? statements.map(statement => /^\s*(?:SELECT|RETURN)\b/iu.test(statement) ? options.businessRead?.(statement) : undefined)
        : [];
      const bindings = (rpc.params?.[1] ?? {}) as Readonly<Record<string, unknown>>;
      const readRows = (statement: string, index: number) => {
        const reply = observed[index];
        if (/^\s*KILL\b/iu.test(statement)) {
          // SDK 2.2.2 uses KILL u"<live UUID>" for managed subscriptions.
          const killId = /^\s*KILL\s+u["']([^"']+)["']\s*$/iu.exec(statement)?.[1];
          const bound = /^\s*KILL\s+\$([a-z0-9_]+)\s*$/iu.exec(statement)?.[1];
          releaseLive(killId ?? (bound ? String(bindings[bound]) : ""), connection);
        }
        return reply && !reply.reject ? reply.rows
          : queryResult(statement, () => registerLive(connection, observedLiveTable(statement, bindings)));
      };
      if (rpc.method === "query_stream" || rpc.method === "query") {
        if (observed.some(reply => reply?.reject)) {
          socket.send(Buffer.from(codec.encode({ id: rpc.id, error: { code: -32000, message: "fixture ordinary read unavailable" } })));
          return;
        }
        for (const label of labels) if (label) mark(label + "Request");
        if (labels.length === 1 && labels[0] === "firstList" && options.rejectWorkbookRead?.()) {
          workbookRejected++;
          socket.send(Buffer.from(codec.encode({ id: rpc.id, error: { code: -32000, message: "fixture ordinary read unavailable" } })));
          return;
        }
      }
      if (rpc.method === "query_stream") {
        send({ stream: "begin", version: 1 });
        for (const [index, statement] of statements.entries()) {
          const result = readRows(statement, index);
          const single = result instanceof Uuid;
          send(single ? { stream: "value", index, value: result } : { stream: "rows", index, values: result });
          send({ stream: "finished", index, single, time: "0ns", type: single ? "live" : "other" });
        }
        send({ stream: "end", results: statements.length });
      } else {
        const rpcLive = () => registerLive(connection,
          observedLiveTable("FROM $target", { target: rpc.params?.[0] }));
        const attachSession = () => {
          const id = liveId(); // Preserve the original peer's fixture response/count.
          attachments++;
          liveEvents.push({ kind: "session-attach", connection, ordinal: liveSequence, time: Date.now() });
          return id;
        };
        const result = rpc.method === "version" ? "surrealdb-4.0.1"
          : rpc.method === "live" ? rpcLive()
          : rpc.method === "attach" ? attachSession()
          : rpc.method === "query" ? statements.map((statement, index) => ({ status: "OK", time: "0ns", result: readRows(statement, index) }))
          : null;
        send(result);
      }
      if (rpc.method === "authenticate") mark("authPeerReply");
      if (rpc.method === "query_stream" || rpc.method === "query") {
        for (const label of labels) if (label) mark(label + "Reply");
      }
    });
  });
  return {
    reset() { stamps = []; memberReads = 0; },
    members: () => memberReads,
    caseTemplateReads: () => templateReads,
    rejectedWorkbookReads: () => workbookRejected,
    liveRegistrations: () => liveSequence,
    liveSnapshot,
    liveEvents: () => liveEvents.map(event => ({ ...event })),
    stamps: () => stamps,
    workbookName,
  };
}

type LoginTimingRequest = {
  asset?: string;
  category?: "callback" | "token" | "startup" | "workspaceList" | "selection" | "member" | "caseProgress" | "trialReminder";
  warm: boolean;
  start: number;
  stamp: number;
  headers?: number;
  end?: number;
  decoded: number;
  encoded: number;
  transfer: number;
  cached: boolean;
  revalidated: boolean;
  failed: boolean;
};
const loginTimingBytes = new Map<string, {raw: number; gzip: number; br: number}>();
function staticTimingBytes(path: string) {
  const cached = loginTimingBytes.get(path);
  if (cached) return cached;
  const data = readFileSync(new URL("../dist/startup-e2e" + path, import.meta.url));
  const bytes = { raw: data.length, gzip: gzipSync(data, { level: 9 }).length,
    br: brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length };
  loginTimingBytes.set(path, bytes);
  return bytes;
}
// Only inspect the static JS closure from the two actual built route chunks.
// Dynamic imports and non-JS resources stay in the aggregate, not this group.
function staticTimingClosure(root: string) {
  const paths = new Set<string>();
  function visit(path: string) {
    if (paths.has(path)) return;
    paths.add(path);
    const source = readFileSync(new URL("../dist/startup-e2e" + path, import.meta.url), "utf8");
    for (const [, relative] of source.matchAll(/(?:\bfrom\s*|\bimport\s*)["']\.\/([\w.-]+\.js)["']/gu)) {
      const next = "/assets/" + relative;
      if (staticProbePath.test(next)) visit(next);
    }
  }
  visit(root);
  return paths;
}

// Observe the existing browser events; do not intercept or alter any asset.
// Never publish URL, request/response body, token, header value, or identity.
function loginTimingMeter(cdp: CDPSession, origin: string) {
  const active = new Map<string, LoginTimingRequest>();
  const rows: LoginTimingRequest[] = [];
  cdp.on("Network.requestWillBeSent", event => {
    const url = new URL(event.request.url);
    if (url.origin !== origin) return;
    const previous = active.get(event.requestId);
    if (previous && event.redirectResponse) {
      previous.end = previous.start + (event.timestamp - previous.stamp) * 1000;
      previous.transfer = event.redirectResponse.encodedDataLength;
    }
    const asset = staticProbePath.test(url.pathname) ? url.pathname : undefined;
    const path = url.pathname;
    let category: LoginTimingRequest["category"];
    if (event.type === "Document" && path === "/auth/callback") category = "callback";
    else if (path === "/api/auth/token") category = "token";
    else if (path === "/api/session/startup-workspace") category = "startup";
    else if (path === "/api/session/workspaces") category = "workspaceList";
    else if (path === "/api/session/switch-workspace") category = "selection";
    else if (path === "/api/session/workspace-membership") category = "member";
    else if (path.endsWith("/creditor-announcements/progress")) category = "caseProgress";
    else if (path.endsWith("/pro-trial/reminder")) category = "trialReminder";
    const row: LoginTimingRequest = {
      asset, category, warm: !!asset && event.type === "Fetch",
      start: event.wallTime * 1000, stamp: event.timestamp, decoded: 0, encoded: 0, transfer: 0,
      cached: false, revalidated: false, failed: false,
    };
    active.set(event.requestId, row);
    rows.push(row);
  });
  cdp.on("Network.requestServedFromCache", event => {
    const row = active.get(event.requestId);
    if (row) row.cached = true;
  });
  cdp.on("Network.responseReceived", event => {
    const row = active.get(event.requestId);
    if (row) {
      row.headers = row.start + (event.timestamp - row.stamp) * 1000;
      row.cached ||= !!event.response.fromDiskCache || !!event.response.fromPrefetchCache;
      row.revalidated ||= event.response.status === 304;
    }
  });
  cdp.on("Network.dataReceived", event => {
    const row = active.get(event.requestId);
    if (row) { row.decoded += event.dataLength; row.encoded += event.encodedDataLength; }
  });
  cdp.on("Network.loadingFinished", event => {
    const row = active.get(event.requestId);
    if (row) {
      row.end = row.start + (event.timestamp - row.stamp) * 1000;
      row.transfer = event.encodedDataLength;
    }
    active.delete(event.requestId);
  });
  cdp.on("Network.loadingFailed", event => {
    const row = active.get(event.requestId);
    if (row) row.failed = true;
    active.delete(event.requestId);
  });
  function summarize(start: number, end: number, selected: LoginTimingRequest[]) {
    const completed = selected.filter(row => row.end !== undefined && row.end <= end + 5);
    const assets = [...new Set(selected.flatMap(row => row.asset ? [row.asset] : []))];
    const fileBytes = assets.reduce((total, path) => {
      const bytes = staticTimingBytes(path);
      return { raw: total.raw + bytes.raw, gzip: total.gzip + bytes.gzip, br: total.br + bytes.br };
    }, { raw: 0, gzip: 0, br: 0 });
    return {
      ms: Math.round(end - start), started: selected.length, completed: completed.length,
      pendingOrFailed: selected.length - completed.length, failed: selected.filter(row => row.failed).length,
      staticRequests: selected.filter(row => row.asset).length, uniqueStatic: assets.length,
      cachedStatic: selected.filter(row => row.asset && row.cached).length,
      revalidatedStatic: selected.filter(row => row.asset && row.revalidated).length,
      completedDecoded: completed.reduce((sum, row) => sum + row.decoded, 0),
      completedEncoded: completed.reduce((sum, row) => sum + row.encoded, 0),
      completedTransfer: completed.reduce((sum, row) => sum + row.transfer, 0),
      fileBytes,
    };
  }
  function phase(start: number, end: number) {
    return summarize(start, end, rows.filter(row => row.start >= start - 5 && row.start <= end + 5));
  }
  function offset(time: number | undefined, reference: number) {
    return time === undefined ? null : Math.round(time - reference);
  }
  function categories(reference: number, cutoff: number) {
    return rows.filter(row => row.category && row.start <= cutoff).map(row => ({
      category: row.category, start: offset(row.start, reference),
      headers: offset(row.headers, reference), end: offset(row.end, reference), failed: row.failed,
    }));
  }
  function group(prefix: "App" | "WorkspaceScreen", reference: number, cutoff: number) {
    const root = rows.find(row => row.asset?.startsWith("/assets/" + prefix + "-"));
    if (!root?.asset) return null;
    const paths = staticTimingClosure(root.asset);
    const groupRows = rows.filter(row => row.asset && paths.has(row.asset) && row.start <= cutoff);
    const firstCompletions = [...paths].map(path => groupRows.filter(row => row.asset === path && row.end !== undefined && row.end <= cutoff && !row.failed)
      .sort((a, b) => a.end! - b.end!)[0]?.end);
    return {
      rootStart: offset(root.start, reference), rootEnd: offset(root.end, reference),
      firstClosureStart: offset(Math.min(...groupRows.map(row => row.start)), reference),
      closureComplete: firstCompletions.every(t => t !== undefined) ? offset(Math.max(...firstCompletions as number[]), reference) : null,
      closureFiles: paths.size, closureCompletedFiles: firstCompletions.filter(t => t !== undefined).length,
      aggregate: summarize(reference, cutoff, groupRows),
    };
  }
  return { rows, phase, categories, group };
}

// For the existing 15-minute Chromium job, measure one fresh/repeat pair in
// each condition without overlapping contexts or reducing any existing tests.
// The repeat is not assumed cached. This is a first sample, not a 3-run median.
for (const entry of ["default", "switch", "anonymous"] as const) {
  for (const populated of [false, true]) {
    test(`login startup timing: ${entry} / ${populated ? "workbook" : "empty"}`, async ({ browser, baseURL }) => {
      test.setTimeout(180_000);
      const origin = baseURL!;
      expect(new URL(origin).hostname).toBe("127.0.0.1");
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 375, height: 812 }, serviceWorkers: "block" });
      try {
        const peer = await prepareLoginTimingSocket(context, populated);
        for (const profile of ["cold-context", "repeat-context"] as const) {
          peer.reset();
          await context.clearCookies();
          const page = await context.newPage();
          try {
            const submissions = await prepareLoginProbe(page, origin);
            // Observe existing app mount and first DOM availability, not
            // component internals. Store only timing labels in this test.
            await page.addInitScript(() => {
              if (window.top !== window) return;
              const stamps: Record<string, number> = {};
              const documentKind = location.pathname === "/auth/callback" ? "callback"
                : location.pathname === "/auth/login" ? "login"
                : location.pathname === "/" ? "root" : location.pathname.startsWith("/w/") ? "workspace" : "other";
              Object.defineProperty(window, "__loginTiming", { value: { documentKind, stamps } });
              const mark = (name: string) => { stamps[name] ??= performance.timeOrigin + performance.now(); };
              let mounts = 0;
              window.addEventListener("ck:mounted", () => mark("mount" + (++mounts)));
              const observe = () => {
                if (document.querySelector(".workspace-shell")) mark("shellVisible");
                if (document.querySelector(".conn-dot.connected")) mark("connectedVisible");
                const button = document.querySelector<HTMLButtonElement>(".qa-brand");
                if (button && !button.disabled) mark("blankEnabled");
                const card = document.querySelector<HTMLButtonElement>(".workbook-card .card-main, .workbook-table .list-row");
                if (card && !card.disabled) mark("cardEnabled");
              };
              new MutationObserver(observe).observe(document, { attributes: true, childList: true, subtree: true });
              observe();
            });
            const cdp = await context.newCDPSession(page);
            const meter = loginTimingMeter(cdp, origin);
            await cdp.send("Network.enable");
            await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
            await cdp.send("Network.emulateNetworkConditions", loginProbeNetwork);
            const start = Date.now();
            const path = entry === "default" ? "/auth/login" : entry === "switch" ? "/auth/login?switchAccount=1" : "/";
            await page.goto(origin + path, { waitUntil: "commit", timeout: 90_000 });
            if (entry === "switch") await page.getByRole("button", { name: "Sign in again", exact: true }).click({ timeout: 60_000 });
            const field = page.getByLabel("Fixture account");
            const submit = page.getByRole("button", { name: "Continue sign-in" });
            await expect(field).toBeEditable({ timeout: 60_000 });
            await expect(submit).toBeEnabled({ timeout: 60_000 });
            const formReady = Date.now();
            await field.fill("example");
            const submittedAt = Date.now();
            await submit.click({ timeout: 60_000 });
            await expect(page).toHaveURL(origin + "/w/" + alpha.slug, { timeout: 90_000 });
            await expect(page.locator(".workspace-shell")).toBeVisible({ timeout: 90_000 });
            await expect(page.locator(".conn-dot.connected")).toHaveCount(1, { timeout: 90_000 });
            await expect(page.getByRole("button", { name: /Blank workbook/u })).toBeEnabled({ timeout: 90_000 });
            await expect.poll(() => peer.members(), { timeout: 90_000 }).toBeGreaterThan(0);
            await expect.poll(() => peer.stamps().some(item => item.label === "firstListReply"), { timeout: 90_000 }).toBe(true);
            const card = page.locator(".workbook-card .card-main, .workbook-table .list-row");
            if (populated) {
              await expect(card).toHaveCount(1, { timeout: 90_000 });
              await expect(card).toContainText(peer.workbookName);
              await expect(card).toBeEnabled();
            } else {
              await expect(card).toHaveCount(0);
              await expect(page.locator(".workspace-content .empty")).toBeVisible();
            }
            await expect(page.locator(".workspace-content .state-msg.error")).toHaveCount(0);
            await expect(page.locator(".conn-dot.connected")).toHaveCount(1);
            await expect(page.getByRole("button", { name: /Blank workbook/u })).toBeEnabled();
            const ready = Date.now();
            const stable = await page.evaluate(expectCard => new Promise<boolean>(resolve => {
              const isReady = () => {
                const button = document.querySelector<HTMLButtonElement>(".qa-brand");
                const cards = document.querySelectorAll<HTMLButtonElement>(".workbook-card .card-main, .workbook-table .list-row");
                return !!document.querySelector(".workspace-shell") && !!document.querySelector(".conn-dot.connected")
                  && !!button && !button.disabled && cards.length === (expectCard ? 1 : 0)
                  && (!expectCard || !cards[0].disabled)
                  && (expectCard || !!document.querySelector(".workspace-content .empty"))
                  && !document.querySelector(".workspace-content .state-msg.error");
              };
              const observer = new MutationObserver(() => { if (!isReady()) finish(false); });
              const timer = setTimeout(() => finish(isReady()), 1_000);
              function finish(ok: boolean) { clearTimeout(timer); observer.disconnect(); resolve(ok); }
              observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
              if (!isReady()) finish(false);
            }), populated);
            expect(stable).toBe(true);
            expect(submissions()).toBe(1);
            const warm = meter.rows.filter(row => row.warm);
            expect(new Set(warm.map(row => row.asset)).size).toBe(entry === "default" ? 3 : 0);
            const dom = await page.evaluate(() => (window as unknown as { __loginTiming: { documentKind: string; stamps: Record<string, number> } }).__loginTiming);
            expect(dom).toBeDefined();
            expect(meter.rows.some(row => row.category === "callback")).toBe(true);
            expect(meter.rows.some(row => row.category === "token" && row.end !== undefined)).toBe(true);
            const requests = (category: LoginTimingRequest["category"]) => meter.rows.filter(row => row.category === category);
            const completed = (category: LoginTimingRequest["category"]) => requests(category).filter(row => row.end !== undefined && !row.failed);
            if (entry === "switch") {
              // Account switching now follows the ordinary top-level login
              // callback. Complete one combined startup with no extra selection.
              expect(requests("startup")).toHaveLength(1);
              expect(completed("startup")).toHaveLength(1);
              expect(requests("selection")).toHaveLength(0);
              expect(completed("selection")).toHaveLength(0);
            } else {
              expect(requests("startup")).toHaveLength(1);
              expect(completed("startup")).toHaveLength(1);
              expect(requests("selection")).toHaveLength(0);
            }
            expect(peer.stamps().filter(item => item.label === "authPeerReply")).toHaveLength(1);
            expect(peer.stamps().some(item => item.label === "writeReadReply")).toBe(true);
            expect(peer.stamps().some(item => item.label === "memberReadReply")).toBe(true);
            const cutoff = Date.now();
            console.log("LOGIN_TIMING_MEASURE", JSON.stringify({
              entry, data: populated ? "workbook" : "empty", profile, browser: browser.version(), network: loginProbeNetwork,
              loginForm: meter.phase(start, formReady), afterSubmit: meter.phase(submittedAt, ready), full: meter.phase(start, ready),
              http: meter.categories(submittedAt, cutoff),
              app: meter.group("App", submittedAt, ready), workspace: meter.group("WorkspaceScreen", submittedAt, ready),
              peer: peer.stamps().map(item => ({ label: item.label, ms: Math.round(item.time - submittedAt) })),
              documentKind: dom.documentKind,
              dom: Object.fromEntries(Object.entries(dom.stamps).map(([key, time]) => [key, Math.round(time - submittedAt)])),
              stableReadyMs: ready - submittedAt, stableForMs: 1_000, memberReads: peer.members(),
              prewarmRequests: warm.length, prewarmBeforeForm: warm.filter(row => row.start <= formReady).length,
            }));
            await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
          } finally { await page.close(); }
        }
      } finally { await context.close(); }
    });
  }
}

// Normal lifecycle transitions in a shared, isolated browser fixture. The
// database model only contains one synthetic workbook and one synthetic row.
function workbookLifecycleFixture(cellConfirmation?: "confirmed" | "unconfirmed", options: { workbookId?: RecordId; holdLifecycle?: boolean; initialLifecycle?: "active" | "trash"; draftColumns?: boolean; rejectSheetList?: () => boolean; emptySheetList?: boolean } = {}) {
  const codec = new CborCodec({});
  const workbook = options.workbookId ?? new RecordId("workbook", "fixture_lifecycle");
  const sheet = new RecordId("sheet", "fixture_lifecycle");
  const row = new RecordId("ent_fixture_lifecycle", "row");
  let lifecycle = options.initialLifecycle ?? "active";
  let revision = lifecycle === "trash" ? 1 : 0;
  let transitions = 0;
  let rowValue = "Synthetic unchanged";
  const createdRows: Array<Record<string, unknown> & { id: RecordId }> = [];
  let createRequests = 0;
  let editRequests = 0;
  let readbacks = 0;
  const acknowledgeReadback = barrier();
  const firstLifecycle = barrier();
  const retryLifecycle = barrier();
  let lifecycleReads = 0;
  let sheetListReads = 0;
  let lastSheetListAt = 0;
  let lastRowReadAt = 0;
  const subscribers = new Map<WebSocketRoute, Uuid>();
  const record = () => ({ id: workbook, name: "Fixture lifecycle workbook", lifecycle, lifecycle_revision: revision });
  const dataTable = { id: sheet, workbook, label: "Fixture sheet", table_name: "ent_fixture_lifecycle", column_defs: [
    { key: "name", label: "Fixture name", field_type: "text", required: true },
    ...(options.draftColumns ? [
      { key: "note", label: "Fixture note", field_type: "text", required: true },
      { key: "final", label: "Fixture final", field_type: "text", required: true },
    ] : []),
  ] };
  const modelRows = () => [
    { id: row, name: rowValue, ...(options.draftColumns ? { note: "Existing note", final: "Existing final" } : {}) },
    ...createdRows,
  ];

  function publish() {
    for (const [socket, liveId] of subscribers) {
      socket.send(Buffer.from(codec.encode({ result: { id: liveId, record: workbook, action: "UPDATE", result: { id: workbook, lifecycle } } })));
    }
  }

  async function install(tab: Page, role: "admin" | "participant" = "admin") {
    await tab.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18818\/rpc/u, socket => {
      socket.onClose((code, reason) => { subscribers.delete(socket); void socket.close({ code, reason }).catch(() => {}); });
      socket.onMessage(async raw => {
        if (typeof raw === "string") return;
        const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
        const sql = String(rpc.params?.[0] ?? "");
        const bindings = (rpc.params?.[1] ?? {}) as Record<string, unknown>;
        let result: unknown = null;
        let changed = false;
        if (rpc.method === "version") result = "surrealdb-4.0.1";
        else if (rpc.method === "live" || rpc.method === "attach") result = new Uuid(randomUUID());
        else if (rpc.method === "query" || rpc.method === "query_stream") {
          let rows: unknown = [];
          if (options.draftColumns && /^\s*CREATE\s+(?:ONLY\s+)?[^;]+\s+CONTENT\s+/iu.test(sql)) {
            const target = Object.values(bindings).find(value => value instanceof RecordId && value.table.name === "ent_fixture_lifecycle") as RecordId | undefined;
            const value = Object.values(bindings).find((value): value is Record<string, unknown> =>
              !!value && typeof value === "object" && "name" in value && "note" in value && "final" in value);
            if (!target || !value) throw new Error("Isolated row create query shape was not recognized");
            createRequests++;
            const record = { id: target, name: value.name, note: value.note, final: value.final };
            createdRows.push(record);
            rows = /CREATE\s+ONLY/iu.test(sql) ? record : [record];
          } else if (/^\s*LIVE SELECT/iu.test(sql)) {
            const liveId = new Uuid(randomUUID());
            const values = Object.values(bindings);
            if (values.some(value => String(value) === "workbook") && values.some(value => String(value) === String(workbook))) {
              subscribers.set(socket, liveId);
            }
            rows = liveId;
          } else if (/^\s*KILL/iu.test(sql)) {
            if (Object.values(bindings).some(value => String(value) === String(subscribers.get(socket)))) subscribers.delete(socket);
          } else if (/workspace_write_state/iu.test(sql)) rows = [{ key: "current", hosted: false }];
          else if (/SELECT is_admin, disabled_at FROM user/iu.test(sql)) rows = [{ is_admin: role === "admin", disabled_at: null }];
          else if (/SELECT id, lifecycle FROM \$wb/iu.test(sql)) {
            const number = ++lifecycleReads;
            const matches = bindings.wb instanceof RecordId
              ? bindings.wb.equals(workbook)
              : String(bindings.wb) === String(workbook) || String(bindings.wb) === `workbook:${String(workbook.id)}`;
            if (options.holdLifecycle && number === 1) {
              await firstLifecycle.promise;
              // A late reply must not replace the newer authoritative state.
              rows = matches ? [{ id: workbook, lifecycle: "trash" }] : [];
            } else {
              if (options.holdLifecycle && number === 2) await retryLifecycle.promise;
              rows = matches ? [{ id: workbook, lifecycle }] : [];
            }
          }
          else if (/SELECT lifecycle_revision, lifecycle FROM \$id/iu.test(sql)) rows = String(bindings.id) === String(workbook) ? [record()] : [];
          else if (/^\s*UPDATE \$id SET\s+lifecycle\s*=/iu.test(sql)) {
            const next = /SET\s+lifecycle\s*=\s*'trash'/iu.test(sql) ? "trash" : "active";
            if (String(bindings.id) === String(workbook) && bindings.revision === revision && next !== lifecycle) {
              lifecycle = next;
              revision++;
              transitions++;
              changed = true;
              rows = [record()];
            }
          } else if (/FROM workbook WHERE lifecycle = NONE OR lifecycle = 'active'/iu.test(sql)) rows = lifecycle === "active" ? [record()] : [];
          else if (/SELECT name, template FROM \$wb/iu.test(sql)) rows = [{ name: record().name }];
          else if (/FROM sheet WHERE workbook = \$wb/iu.test(sql)) {
            sheetListReads++;
            lastSheetListAt = Date.now();
            if (options.rejectSheetList?.()) {
              socket.send(Buffer.from(codec.encode({ id: rpc.id, error: { code: -32000, message: "fixture ordinary read unavailable" } })));
              return;
            }
            rows = options.emptySheetList ? [] : [dataTable];
          }
          else if (/FROM sheet WHERE id = \$dataTable/iu.test(sql)) rows = [dataTable];
          else if (/SELECT count\(\) AS total FROM type::table/iu.test(sql)) rows = [{ total: modelRows().length }];
          else if (cellConfirmation && /^UPDATE ONLY \$record SET/iu.test(sql)) {
            editRequests++;
            if (cellConfirmation === "confirmed") rowValue = String(bindings.v0);
            // Ordinary partial acknowledgement: the product must check the row,
            // and must not claim success before the held read returns.
            rows = { id: row };
          } else if (cellConfirmation && /^SELECT \* FROM \$records/iu.test(sql)) {
            readbacks++;
            await acknowledgeReadback.promise;
            rows = options.draftColumns ? modelRows().filter(item => {
              const requested = Array.isArray(bindings.records) ? bindings.records : [];
              return requested.some(value => value instanceof RecordId && value.equals(item.id));
            }) : modelRows().slice(0, 1);
          } else if (/SELECT \* FROM type::table/iu.test(sql)) {
            lastRowReadAt = Date.now();
            rows = modelRows();
          }
          const statements = sql.split(";").filter(statement => statement.trim());
          if (rpc.method === "query_stream") {
            const send = (result: unknown) => socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
            send({ stream: "begin", version: 1 });
            for (const [index] of statements.entries()) {
              const single = !Array.isArray(rows);
              send(single ? { stream: "value", index, value: rows } : { stream: "rows", index, values: rows });
              send({ stream: "finished", index, single, time: "0ns", type: rows instanceof Uuid ? "live" : "other" });
            }
            send({ stream: "end", results: statements.length });
            if (changed) publish();
            return;
          }
          result = statements.map(() => ({ status: "OK", time: "0ns", result: rows }));
        }
        socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
        if (changed) publish();
      });
    });
  }
  return {
    install, releaseReadback: acknowledgeReadback.resolve,
    releaseFirstLifecycle: firstLifecycle.resolve, releaseRetryLifecycle: retryLifecycle.resolve,
    get lifecycleReads() { return lifecycleReads; },
    get sheetListReads() { return sheetListReads; },
    get lastSheetListAt() { return lastSheetListAt; },
    get lastRowReadAt() { return lastRowReadAt; },
    get transitions() { return transitions; }, get subscriptions() { return subscribers.size; },
    get editRequests() { return editRequests; }, get readbacks() { return readbacks; },
    get createRequests() { return createRequests; }, get rowValue() { return rowValue; },
    get modelRows() { return modelRows(); },
  };
}

for (const language of ["zh", "en"] as const) {
  test(`opened workbook follows shared archive and restore lifecycle (${language})`, async ({ page, context, browser, baseURL }) => {
    const origin = baseURL!;
    const fixture = workbookLifecycleFixture();
    const second = await context.newPage();
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    const memberContext = await browser.newContext();
    try {
      await memberContext.addCookies([{ name: "mp_lang", value: language, url: origin }]);
      const member = await memberContext.newPage();
      await prepareSessionTab(page, origin);
      await prepareSessionTab(second, origin);
      await prepareSessionTab(member, origin, { ...alpha, role: "participant" }, "fixture-normal-member");
      for (const tab of [page, second, member]) {
        await fixture.install(tab, tab === member ? "participant" : "admin");
        await enterSessionTab(tab);
        const card = tab.locator(".workbook-card .card-main").filter({ hasText: "Fixture lifecycle workbook" });
        await expect(card).toBeVisible();
        await card.click();
        await expect(tab.getByText("Synthetic unchanged", { exact: true })).toBeVisible();
        await expect(tab.locator(".editor")).not.toHaveAttribute("inert", "");
      }
      await expect.poll(() => fixture.subscriptions).toBe(3);
      await page.bringToFront();
      await page.getByRole("button", { name: language === "zh" ? "返回" : "Back", exact: true }).first().click();
      const article = page.locator(".workbook-card").filter({ hasText: "Fixture lifecycle workbook" });
      await article.hover();
      await article.locator(".more-trigger").hover();
      page.once("dialog", async dialog => { expect(dialog.type()).toBe("confirm"); await dialog.accept(); });
      await article.getByRole("menuitem", { name: language === "zh" ? "删除" : "Delete", exact: true }).click();
      await expect(article).toHaveCount(0);
      expect(fixture.transitions).toBe(1);
      const notice = language === "zh" ? "此工作簿已移入回收站" : "This workbook has been moved to Trash";
      const restore = language === "zh" ? "恢复工作簿" : "Restore workbook";
      const home = language === "zh" ? "返回首页" : "Back to home";
      for (const tab of [second, member]) {
        await tab.bringToFront();
        await expect(tab.getByText(notice, { exact: true })).toBeVisible();
        await expect(tab.getByText(language === "zh" ? "只读" : "Read only", { exact: true })).toBeVisible();
        await expect(tab.locator(".editor")).toHaveCount(0);
        await expect(tab.getByText("Synthetic unchanged", { exact: true })).toHaveCount(0);
        await expect(tab.getByRole("button", { name: home, exact: true })).toBeEnabled();
      }
      await expect(member.getByRole("button", { name: restore, exact: true })).toHaveCount(0);
      await second.bringToFront();
      await expect(second.getByRole("button", { name: restore, exact: true })).toBeEnabled();
      await second.getByRole("button", { name: restore, exact: true }).click();
      await expect(second.getByText("Synthetic unchanged", { exact: true })).toBeVisible();
      await expect(second.getByText(notice, { exact: true })).toHaveCount(0);
      await member.bringToFront();
      await expect(member.getByText("Synthetic unchanged", { exact: true })).toBeVisible();
      await expect(member.getByText(notice, { exact: true })).toHaveCount(0);
      expect(fixture.transitions).toBe(2);
    } finally { await memberContext.close(); }
  });
}



for (const language of ["zh", "en"] as const) {
  test(`existing archived workbook can return to ordinary editing (${language})`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    const id = new RecordId("workbook", "fixture_lifecycle");
    const fixture = workbookLifecycleFixture("confirmed", { workbookId: id, initialLifecycle: "trash" });
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    await prepareSessionTab(page, origin);
    await fixture.install(page);
    try {
      await enterSessionTab(page);
      // An ordinary saved link to the same synthetic workspace's archived workbook.
      await page.goto(`/w/${alpha.slug}/wb/${encodeURIComponent(String(id))}`, { waitUntil: "commit" });
      const notice = language === "zh" ? "此工作簿已移入回收站" : "This workbook has been moved to Trash";
      const restore = language === "zh" ? "恢复工作簿" : "Restore workbook";
      await expect(page.getByText(notice, { exact: true })).toBeVisible();
      await expect(page.getByText(language === "zh" ? "只读" : "Read only", { exact: true })).toBeVisible();
      await expect(page.locator(".editor")).toHaveCount(0);
      expect(fixture.editRequests).toBe(0);
      await page.getByRole("button", { name: restore, exact: true }).click();
      await expect(page.getByText(notice, { exact: true })).toHaveCount(0);
      const cell = page.locator("revo-grid .rgCell:not(.disabled)").filter({ hasText: "Synthetic unchanged" }).first();
      await expect(cell).toBeVisible();
      await cell.dblclick();
      const input = page.locator("revogr-data input:visible, revogr-data textarea:visible, revo-grid input:visible, revo-grid textarea:visible").first();
      await input.fill("Synthetic changed");
      await input.press("Enter");
      await expect.poll(() => fixture.readbacks).toBe(1);
      const sync = page.locator(".doc-topbar .sync");
      await expect(sync).toContainText(language === "zh" ? "保存中…" : "Saving");
      fixture.releaseReadback();
      await expect(page.getByText("Synthetic changed", { exact: true })).toBeVisible();
      await expect(sync.getByRole("status")).toHaveText(language === "zh" ? "已核对，当前数据与本次提交一致" : "Checked: the current data matches your submission");
      expect(fixture.transitions).toBe(1);
      expect(fixture.editRequests).toBe(1);
      expect(fixture.readbacks).toBe(1);
    } finally { fixture.releaseReadback(); }
  });
}

for (const language of ["zh", "en"] as const) {
  test(`generated workbook route recovers a timed out status read (${language})`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    // A conventional, explicit record ID fixture; the route is the bare
    // generated spelling and the database returns the SDK's typed ID.
    const fixtureWorkbook = new RecordId("workbook", "1234567890abcdef");
    const fixture = workbookLifecycleFixture(undefined, { workbookId: fixtureWorkbook, holdLifecycle: true });
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    await prepareSessionTab(page, origin);
    await fixture.install(page);
    try {
      await enterSessionTab(page);
      await page.goto(`/w/${alpha.slug}/wb/${encodeURIComponent(`workbook:${String(fixtureWorkbook.id)}`)}`, { waitUntil: "commit" });
      const notice = language === "zh" ? "无法确认工作簿状态。目前不能编辑。" : "Could not confirm the workbook status. Editing is unavailable.";
      await expect(page.getByText(notice, { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(".editor")).toHaveCount(0);
      await expect.poll(() => fixture.lifecycleReads).toBe(2);
      fixture.releaseRetryLifecycle();
      await expect(page.getByText("Synthetic unchanged", { exact: true })).toBeVisible();
      await expect(page.locator(".editor")).not.toHaveAttribute("inert", "");
      await expect(page.getByText(notice, { exact: true })).toHaveCount(0);
      fixture.releaseFirstLifecycle();
      await expect(page.getByText("Synthetic unchanged", { exact: true })).toBeVisible();
      await expect.poll(() => fixture.subscriptions).toBe(1);
      expect(fixture.lifecycleReads).toBe(2);
      expect(fixture.editRequests).toBe(0);
    } finally {
      fixture.releaseFirstLifecycle();
      fixture.releaseRetryLifecycle();
    }
  });
}

for (const [language, confirmation] of [["zh", "unconfirmed"], ["en", "confirmed"]] as const) {
  test(`ordinary cell save waits for a confirmed receipt (${language})`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    const fixture = workbookLifecycleFixture(confirmation);
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    await prepareSessionTab(page, origin);
    await fixture.install(page);
    try {
      await enterSessionTab(page);
      await page.locator(".workbook-card .card-main").filter({ hasText: "Fixture lifecycle workbook" }).click();
      const cell = page.locator("revo-grid .rgCell:not(.disabled)").filter({ hasText: "Synthetic unchanged" }).first();
      await expect(cell).toBeVisible();
      await cell.dblclick();
      const input = page.locator("revogr-data input:visible, revogr-data textarea:visible, revo-grid input:visible, revo-grid textarea:visible").first();
      await input.fill("Synthetic changed");
      await input.press("Enter");
      await expect.poll(() => fixture.readbacks).toBe(1);
      const sync = page.locator(".doc-topbar .sync");
      const savedLabel = language === "zh" ? "已保存" : "Saved";
      await expect(sync).toContainText(language === "zh" ? "保存中…" : "Saving");
      await expect(sync).not.toHaveText(savedLabel);
      fixture.releaseReadback();
      if (confirmation === "confirmed") {
        await expect(page.getByText("Synthetic changed", { exact: true })).toBeVisible();
        await expect(sync.getByRole("status")).toHaveText("Checked: the current data matches your submission");
        await expect(sync).not.toContainText("Saving");
      } else {
        await expect(page.locator(".write-issue[data-write-issue=unconfirmed]")).toHaveText("保存结果仍未确认。请先核对原次结果，不要重复提交。");
        await expect(sync).not.toHaveText(savedLabel);
      }
      expect(fixture.editRequests).toBe(1);
      expect(fixture.readbacks).toBe(1);
    } finally { fixture.releaseReadback(); }
  });
}

// Measurement-only first pass on the current production UI. These witnesses
// record the actual outcome of each independent scenario. Setup assertions
// remain strict; product observations are classified in the resulting report,
// then become strict regression assertions with the corresponding fix.
test.describe("workspace release continuity witnesses", () => {
  test.describe.configure({ timeout: 120000 });
  let releases: RuntimeReleases;
  test.beforeAll(async () => {
    test.setTimeout(240000);
    releases = await buildRuntimeReleases("http://127.0.0.1:18817", "workspace");
  });
  test.afterAll(() => releases?.cleanup());
  test.afterEach(async ({ page }, info) => {
    if (info.status !== info.expectedStatus && !page.isClosed()) {
      // Only the isolated synthetic application viewport, not the browser URL
      // or identity-provider inputs. Preserve real evidence for early assertions.
      try {
        await info.attach("release-witness-failure", { body: await page.screenshot({ timeout: 5000,
          mask: [page.locator(".auth-panel input, input[type=password], input[type=url]")],
        }), contentType: "image/png" });
      } catch { /* The original assertion still decides the test. */ }
    }
  });

  async function visible(locator: import("@playwright/test").Locator, timeout = 3000) {
    try { await locator.waitFor({ state: "visible", timeout }); return true; }
    catch { return false; }
  }
  async function inputValue(locator: import("@playwright/test").Locator) {
    return await visible(locator, 1500) ? await locator.inputValue() : null;
  }
  async function texts(locator: import("@playwright/test").Locator) {
    return (await locator.allTextContents()).map(text => text.trim());
  }
  async function focused(locator: import("@playwright/test").Locator) {
    return await visible(locator, 1500) && await locator.evaluate(element => element.matches(":focus"));
  }
  const activeInput = (page: Page) => page.locator("revogr-data input:visible, revogr-data textarea:visible, revo-grid input:visible, revo-grid textarea:visible").first();
  const ordinaryCell = (page: Page) => page.locator("revo-grid .rgCell:not(.disabled)").filter({ hasText: "Synthetic unchanged" }).first();
  const currentSha = (page: Page) => page.locator("html").getAttribute("data-build-sha", { timeout: 10000 });
  async function sample(page: Page, name: string, lang: string, data: { result: string } & Record<string, unknown>) {
    // Capture the actual isolated UI, not a generated screenshot. The existing
    // startup job does not itself publish a GitHub artifact; these remain normal
    // Playwright attachments unless the job's existing archive covers them.
    const witness = { name, lang, utc: new Date().toISOString(), data };
    console.log("runtime-release-witness " + JSON.stringify(witness));
    if (data.result !== "PASS") {
      await test.info().attach(name + "-" + lang, { body: await page.screenshot({ timeout: 5000 }), contentType: "image/png" });
    }
    expect(data.result, name + " (" + lang + ")").toBe("PASS");
  }

  async function enter(page: Page, context: BrowserContext, language: "zh" | "en", fixture: ReturnType<typeof workbookLifecycleFixture>) {
    await context.addCookies([{ name: "mp_lang", value: language, url: "http://127.0.0.1:18817" }]);
    await page.clock.install();
    const release = await releases.install(page);
    await prepareSessionTab(page, "http://127.0.0.1:18817");
    await fixture.install(page);
    await enterSessionTab(page);
    await page.locator(".workbook-card .card-main").filter({ hasText: "Fixture lifecycle workbook" }).click();
    await expect(ordinaryCell(page)).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-build-sha", OLD_RELEASE);
    // If the ordinary old app cannot load its old release metadata, the
    // comparison is invalid, rather than automatically a product result.
    await expect.poll(() => release.runtimeReads.some(item => item.sha === OLD_RELEASE), { timeout: 10000 }).toBe(true);
    return release;
  }

  async function observedSameAccountLogin(tab: Page, lang: "zh" | "en", scenario: string) {
    // Record only normal request phases, statuses and view classification:
    // never OIDC query parameters, token bodies, or private paths.
    const phase = (url: string) => {
      const pathname = new URL(url).pathname;
      switch (pathname) {
        case "/idp/authorize": return "authorize";
        case "/auth/callback": return "callback";
        case "/auth/login": return "login";
        case "/api/auth/token": return "token";
        case "/api/session/startup-workspace": return "startup";
        case "/": return "root";
        default: return pathname.startsWith("/w/") ? "workspace" : pathname.startsWith("/assets/") ? "static" : "other";
      }
    };
    const responsePhases: Array<{ step: string; status: number }> = [];
    const navigationPhases: string[] = [];
    const dialogTypes: string[] = [];
    const failedRequestPhases: string[] = [];
    let pageErrors = 0;
    const observeRequestFailure = (request: import("@playwright/test").Request) => {
      const step = phase(request.url());
      if (step !== "other") failedRequestPhases.push(step);
    };
    const observePageError = () => { pageErrors++; };
    const observeResponse = (response: import("@playwright/test").Response) => {
      const step = phase(response.url());
      if (step !== "other" && (step !== "static" || response.status() >= 400)) responsePhases.push({ step, status: response.status() });
    };
    const observeNavigation = (frame: import("@playwright/test").Frame) => {
      if (frame === tab.mainFrame()) navigationPhases.push(phase(frame.url()));
    };
    const observeDialog = async (dialog: import("@playwright/test").Dialog) => {
      dialogTypes.push(dialog.type());
      // The user explicitly starts re-entry after the ended session and
      // confirmed draft clearance. A native navigation confirmation is an
      // ordinary browser action, not an identity shortcut.
      if (dialog.type() === "beforeunload") await dialog.accept();
      else await dialog.dismiss();
    };
    tab.on("response", observeResponse);
    tab.on("framenavigated", observeNavigation);
    tab.on("requestfailed", observeRequestFailure);
    tab.on("pageerror", observePageError);
    tab.on("dialog", observeDialog);
    try {
      await tab.getByRole("button", { name: lang === "en" ? "Sign in again" : "重新登录", exact: true }).click();
      await expect(tab.locator(".workspace-shell")).toBeVisible({ timeout: 15000 });
      console.log("runtime-release-relogin-step " + JSON.stringify({ lang, scenario, result: "PASS", responsePhases, navigationPhases, dialogTypes, failedRequestPhases, pageErrors }));
    } catch (error) {
      console.log("runtime-release-relogin-step " + JSON.stringify({ lang, scenario, result: "FAIL", responsePhases, navigationPhases, dialogTypes, failedRequestPhases, pageErrors,
        currentPhase: phase(tab.url()), mountedBuild: await tab.locator("html").getAttribute("data-build-sha"), headings: await texts(tab.locator("main h1")),
      }));
      await test.info().attach("same-account-relogin-" + lang + "-" + scenario, { body: await tab.screenshot({ timeout: 5000,
        mask: [tab.locator(".auth-panel input, input[type=password], input[type=url]")],
      }), contentType: "image/png" });
      throw error;
    } finally {
      tab.off("response", observeResponse);
      tab.off("framenavigated", observeNavigation);
      tab.off("requestfailed", observeRequestFailure);
      tab.off("pageerror", observePageError);
      tab.off("dialog", observeDialog);
    }
  }

  for (const lang of ["zh", "en"] as const) {
    const expectedNotice = lang === "zh" ? "有新版本，刷新后生效" : "A new version is available. Refresh to update.";
    const expectedConfirm = lang === "zh" ? "刷新会丢失未保存的内容" : "Reloading will discard unsaved changes";
    const savedLabel = lang === "zh" ? "已保存" : "Saved";
    const formView = lang === "zh" ? "表单视图" : "Form view";
    const fillForm = lang === "zh" ? "填写表单" : "Fill in form";

    for (const offline of [false, true]) {
      test(`release witness: ordinary cell input ${lang} ${offline ? "network return" : "online"}`, async ({ page, context }) => {
        const fixture = workbookLifecycleFixture("confirmed");
        try {
          const release = await enter(page, context, lang, fixture);
          await ordinaryCell(page).dblclick();
          const input = activeInput(page);
          const value = "Synthetic release cell draft";
          await input.fill(value);
          await expect(input).toHaveValue(value);
          expect(fixture.editRequests).toBe(0);
          const documentCount = release.documents.length;
          const net: Record<string, unknown> = {};
          if (offline) {
            await context.setOffline(true);
            release.setOffline(true);
            await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
            release.publish();
            await page.clock.fastForward(301000);
            net.duringOnline = await page.evaluate(() => navigator.onLine);
            net.requestFailed = await page.evaluate(async () => {
              try { await fetch("/runtime-version.json", { cache: "no-store" }); return false; }
              catch { return true; }
            });
            expect(net.requestFailed).toBe(true);
            net.input = await inputValue(input);
            net.documents = release.documents.length - documentCount;
            net.edits = fixture.editRequests;
            await context.setOffline(false);
            release.setOffline(false);
            await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
          } else release.publish();

          const update = await detectPublishedRelease(page, release);
          const before = { value: await inputValue(input), focused: await focused(input), reloads: release.documents.length - documentCount, edits: fixture.editRequests, sha: await currentSha(page) };
          const cancel = update.notice ? await chooseReleaseRefresh(page, false) : [];
          const kept = { value: await inputValue(input), focused: await focused(input), reloads: release.documents.length - documentCount, edits: fixture.editRequests, sha: await currentSha(page) };
          const accept = update.notice ? await chooseReleaseRefresh(page, true) : [];
          let recoveryItem = false, recovered = false, completed = false, reloadReadback = false;
          let newDocumentCount = 0;
          const sha = await currentSha(page);
          if (sha === NEW_RELEASE && await visible(page.locator(".doc-topbar"), 10000)) {
            const draft = page.locator(".draft-restore-item").filter({ hasText: value });
            recoveryItem = await visible(draft, 12000);
            if (recoveryItem) {
              await draft.locator(".draft-refill").click();
              try { await expect(activeInput(page)).toHaveValue(value, { timeout: 12000 }); recovered = true; }
              catch { /* record the actual separate refill result */ }
              if (recovered) {
                await activeInput(page).press("Enter");
                await expect.poll(() => fixture.readbacks, { timeout: 10000 }).toBe(1);
                fixture.releaseReadback();
                completed = await visible(page.getByText(value, { exact: true }), 10000) && fixture.editRequests === 1 && fixture.rowValue === value;
                newDocumentCount = release.documents.filter(d => d.sha === NEW_RELEASE).length;
                if (completed) {
                  const beforeReadbackDocuments = release.documents.length;
                  await page.reload();
                  reloadReadback = await visible(page.locator("revo-grid .rgCell").filter({ hasText: value }), 10000) &&
                    release.documents.length === beforeReadbackDocuments + 1 && fixture.editRequests === 1 && fixture.rowValue === value;
                }
              }
            }
          }
          const pass = update.notice?.includes(expectedNotice) && update.naturalCheck && before.value === value && before.reloads === 0 && before.edits === 0 &&
            kept.value === value && kept.focused && kept.reloads === 0 && kept.edits === 0 && cancel.some(d => d.text.includes(expectedConfirm)) &&
            sha === NEW_RELEASE && recovered && completed && reloadReadback && newDocumentCount === 1 && !release.assetFailures.some(failure => failure.phase === "retained" && failure.oldOnly);
          await sample(page, "ordinary cell", lang, { result: pass ? "PASS" : "FAIL", offline, net, update, before, cancel, kept, accept, sha, recoveryItem, recovered, completed, reloadReadback, newDocumentCount, finalEdits: fixture.editRequests, finalRow: fixture.rowValue, documents: release.documents, assetFailures: release.assetFailures });
        } finally {
          fixture.releaseReadback();
          await context.setOffline(false);
        }
      });
    }

    for (const confirmation of ["confirmed", "unconfirmed"] as const) {
    test(`release witness: pending cell receipt ${lang} ${confirmation}`, async ({ page, context }) => {
      const fixture = workbookLifecycleFixture(confirmation);
      try {
        const release = await enter(page, context, lang, fixture);
        await page.clock.fastForward(295000);
        await ordinaryCell(page).dblclick();
        const value = "Synthetic release pending receipt";
        await activeInput(page).fill(value);
        await activeInput(page).press("Enter");
        await expect.poll(() => fixture.readbacks, { timeout: 10000 }).toBe(1);
        const sync = page.locator(".doc-topbar .sync");
        const before = await sync.innerText();
        const documentCount = release.documents.length;
        release.publish();
        const update = await detectPublishedRelease(page, release, 6000);
        const stillBusy = await page.locator(".doc-topbar").getAttribute("data-refresh-busy") === "true";
        expect(stillBusy, "The measured response must still be in flight").toBe(true);
        const dialogs = update.notice ? await chooseReleaseRefresh(page, false) : [];
        const during = { sync: await sync.innerText(), documents: release.documents.length - documentCount, sha: await currentSha(page), edits: fixture.editRequests, reads: fixture.readbacks };
        fixture.releaseReadback();
        const completed = confirmation === "confirmed"
          ? await visible(page.getByText(value, { exact: true }), 10000)
          : await visible(page.locator(".write-issue[data-write-issue=unconfirmed]"), 10000);
        const afterSync = await sync.innerText();
        const errorsAfter = await texts(page.locator(".write-issue"));
        const recoveredAfter = await texts(page.locator(".draft-restore-item"));
        const correctFinal = confirmation === "confirmed" ? fixture.rowValue === value
          : fixture.rowValue === "Synthetic unchanged" && afterSync.trim() !== savedLabel && errorsAfter.length > 0 && recoveredAfter.some(text => text.includes(value));
        const pass = update.naturalCheck && update.notice?.includes(expectedNotice) && before.trim() !== savedLabel &&
          during.sync.trim() !== savedLabel && during.documents === 0 && during.sha === OLD_RELEASE && during.edits === 1 && during.reads === 1 &&
          dialogs.some(d => d.type === "alert") && dialogs.every(d => d.type !== "confirm") && completed && fixture.editRequests === 1 && correctFinal;
        await sample(page, "pending receipt " + confirmation, lang, { result: pass ? "PASS" : "FAIL", update, before, dialogs, during, completed, afterSync, errorsAfter, recoveredAfter, finalEdits: fixture.editRequests, finalRow: fixture.rowValue });
      } finally { fixture.releaseReadback(); }
    });
    }

    test(`release witness: in-progress new grid record ${lang}`, async ({ page, context }) => {
      const fixture = workbookLifecycleFixture("confirmed", { draftColumns: true });
      try {
        const release = await enter(page, context, lang, fixture);
        await page.getByRole("button", { name: lang === "zh" ? "添加新记录" : "Add new record", exact: true }).click();
        await expect(page.locator(".doc-topbar .draft-hint")).toBeVisible();
        const first = page.locator('revo-grid .rgCell[data-rgrow="1"][data-rgcol="0"]:not(.disabled)');
        const second = page.locator('revo-grid .rgCell[data-rgrow="1"][data-rgcol="1"]:not(.disabled)');
        const name = "Synthetic new draft name", note = "Synthetic new draft note", final = "Synthetic final field";
        await expect(first).toBeVisible();
        await first.dblclick();
        await activeInput(page).fill(name);
        await activeInput(page).press("Enter");
        await expect(first).toContainText(name);
        expect(fixture.createRequests).toBe(0);
        await second.dblclick();
        await activeInput(page).fill(note);
        await expect(activeInput(page)).toHaveValue(note);
        const documentCount = release.documents.length;
        const initialRows = fixture.modelRows.length;
        const initialSync = await page.locator(".doc-topbar .sync").innerText();
        expect(initialSync.trim()).not.toBe(savedLabel);
        const draftHint = await page.locator(".doc-topbar .draft-hint").getAttribute("title");
        release.publish();
        const update = await detectPublishedRelease(page, release);
        const cancel = update.notice ? await chooseReleaseRefresh(page, false) : [];
        const retained = await first.isVisible() && (await first.innerText()).trim() === name && await inputValue(activeInput(page)) === note && await focused(activeInput(page));
        const beforeRefresh = { rows: fixture.modelRows.length, creates: fixture.createRequests, docs: release.documents.length - documentCount };
        const accept = update.notice ? await chooseReleaseRefresh(page, true) : [];
        const sha = await currentSha(page);
        const gridReady = sha === NEW_RELEASE && await visible(page.locator("revo-grid"), 10000);
        const restoredRow = gridReady && await visible(first);
        const restoredName = restoredRow ? await first.innerText() : null;
        if (gridReady) await visible(page.locator(".draft-restore-item").filter({ hasText: note }));
        const recovered = gridReady ? await texts(page.locator(".draft-restore-item")) : [];
        const recoveredNote = recovered.some(item => item.includes(note));
        let completed = false, readback = false;
        const restoredSync = gridReady ? await page.locator(".doc-topbar .sync").innerText() : null;
        if (restoredRow && restoredName?.includes(name) && recoveredNote) {
          const draft = page.locator(".draft-restore-item").filter({ hasText: note });
          await draft.locator(".draft-refill").click();
          let refilled = false;
          try { await expect(activeInput(page)).toHaveValue(note, { timeout: 10000 }); refilled = true; }
          catch { /* sample records the actual preservation result */ }
          if (refilled) {
            await activeInput(page).press("Enter");
            const last = page.locator('revo-grid .rgCell[data-rgrow="1"][data-rgcol="2"]:not(.disabled)');
            // Each edit must actually be committed to the visible row before
            // operating on the following field; capture where any loss occurs.
            try {
              await expect(second).toContainText(note);
              console.log("runtime-release-grid-step " + JSON.stringify({ lang, step: "restored-note-committed", name: await first.innerText(), note: await second.innerText(), creates: fixture.createRequests }));
              await last.dblclick();
              await expect(activeInput(page)).toBeVisible();
              await activeInput(page).fill(final);
              await expect(activeInput(page)).toHaveValue(final);
              await activeInput(page).press("Enter");
              await expect.poll(() => fixture.createRequests, { timeout: 10000 }).toBe(1);
            } catch (error) {
              console.log("runtime-release-grid-step " + JSON.stringify({ lang, step: "submit-incomplete",
                visibleName: await visible(first, 500) ? await first.innerText() : null,
                visibleNote: await visible(second, 500) ? await second.innerText() : null,
                visibleFinal: await visible(last, 500) ? await last.innerText() : null,
                sync: await texts(page.locator(".doc-topbar .sync")),
                recovery: await texts(page.locator(".draft-restore-item")),
                creates: fixture.createRequests, rows: fixture.modelRows.length, writes: fixture.editRequests,
              }));
              throw error;
            }
            completed = fixture.modelRows.length === 2 && fixture.modelRows.some(row => row.name === name && "note" in row && row.note === note && "final" in row && row.final === final);
            if (completed) {
              await expect(page.locator(".doc-topbar .draft-hint")).toHaveCount(0);
              await page.reload();
              readback = await visible(page.locator("revo-grid .rgCell").filter({ hasText: name }), 12000)
                && await visible(page.locator("revo-grid .rgCell").filter({ hasText: note }))
                && await visible(page.locator("revo-grid .rgCell").filter({ hasText: final }))
                && fixture.createRequests === 1 && fixture.modelRows.length === 2;
            }
          }
        }
        const pass = update.naturalCheck && update.notice?.includes(expectedNotice) && retained && beforeRefresh.rows === initialRows && beforeRefresh.creates === 0 && beforeRefresh.docs === 0 &&
          sha === NEW_RELEASE && restoredSync?.trim() !== savedLabel && completed && readback && fixture.createRequests === 1;
        await sample(page, "new grid record", lang, { result: pass ? "PASS" : "FAIL", update, initialSync, draftHint, initialRows, cancel, retained, beforeRefresh, accept, sha, gridReady, restoredRow, restoredName, restoredSync, recovered, completed, readback, creates: fixture.createRequests, finalRows: fixture.modelRows.length, documents: release.documents });
      } finally { fixture.releaseReadback(); }
    });

    test(`release witness: new record form ${lang}`, async ({ page, context }) => {
      const fixture = workbookLifecycleFixture("confirmed", { draftColumns: true });
      try {
        const release = await enter(page, context, lang, fixture);
        await page.getByRole("button", { name: formView, exact: true }).click();
        await page.getByRole("button", { name: fillForm, exact: true }).click();
        const fields = page.locator(".form-body input[type=text], .form-body textarea");
        await expect(fields).toHaveCount(3);
        // Establish a real ordinary create with this same fixture before
        // classifying cross-version behavior.
        await fields.nth(0).fill("Synthetic baseline name");
        await fields.nth(1).fill("Synthetic baseline note");
        await fields.nth(2).fill("Synthetic baseline final");
        await page.getByRole("button", { name: lang === "zh" ? "提交记录" : "Submit record", exact: true }).click();
        await expect.poll(() => fixture.createRequests, { timeout: 10000 }).toBe(1);
        await expect.poll(() => fixture.modelRows.length).toBe(2);
        await expect(fields.nth(0)).toHaveValue("");
        const name = "Synthetic release form name", note = "Synthetic release form note", final = "Synthetic release form final";
        await fields.nth(0).fill(name);
        await fields.nth(1).fill(note);
        await expect(fields.nth(0)).toHaveValue(name);
        await expect(fields.nth(1)).toHaveValue(note);
        expect(fixture.createRequests).toBe(1);
        const initialDocuments = release.documents.length;
        release.publish();
        const update = await detectPublishedRelease(page, release);
        const cancel = update.notice ? await chooseReleaseRefresh(page, false) : [];
        const kept = { first: await inputValue(fields.nth(0)), second: await inputValue(fields.nth(1)), focused: await focused(fields.nth(1)), creates: fixture.createRequests, documents: release.documents.length - initialDocuments };
        const accept = update.notice ? await chooseReleaseRefresh(page, true) : [];
        const sha = await currentSha(page);
        let restored = false, completed = false;
        let recoveryText: string[] = [];
        if (sha === NEW_RELEASE && await visible(page.locator(".doc-topbar"), 10000)) {
          await page.getByRole("button", { name: formView, exact: true }).click();
          const recovery = page.locator(".form-recovery");
          if (await visible(recovery)) {
            recoveryText = await texts(recovery);
            await recovery.getByRole("button", { name: lang === "zh" ? "回填" : "Restore", exact: true }).click();
          } else await page.getByRole("button", { name: fillForm, exact: true }).click();
          restored = await inputValue(fields.nth(0)) === name && await inputValue(fields.nth(1)) === note;
          if (restored) {
            await fields.nth(2).fill(final);
            await page.getByRole("button", { name: lang === "zh" ? "提交记录" : "Submit record", exact: true }).click();
            await expect.poll(() => fixture.createRequests, { timeout: 10000 }).toBe(2);
            completed = fixture.modelRows.length === 3 && fixture.modelRows.some(row => row.name === name && "note" in row && row.note === note && "final" in row && row.final === final);
          }
        }
        const pass = update.naturalCheck && update.notice?.includes(expectedNotice) && kept.first === name && kept.second === note && kept.focused && kept.creates === 1 && kept.documents === 0 &&
          sha === NEW_RELEASE && restored && completed && fixture.createRequests === 2;
        await sample(page, "new record form", lang, { result: pass ? "PASS" : "FAIL", update, cancel, kept, accept, sha, recoveryText, restored, completed, creates: fixture.createRequests, finalRows: fixture.modelRows.length, documents: release.documents });
      } finally { fixture.releaseReadback(); }
    });

    test(`release witness: same-browser independent drafts ${lang}`, async ({ page, context }) => {
      const fixture = workbookLifecycleFixture("confirmed");
      const second = await context.newPage();
      try {
        const firstRelease = await enter(page, context, lang, fixture);
        await ordinaryCell(page).dblclick();
        const firstText = "Synthetic first tab draft";
        await activeInput(page).fill(firstText);
        await expect(activeInput(page)).toHaveValue(firstText);
        const secondRelease = await enter(second, context, lang, fixture);
        const secondText = "Synthetic second tab draft";
        await ordinaryCell(second).dblclick();
        await activeInput(second).fill(secondText);
        await expect(activeInput(second)).toHaveValue(secondText);
        expect(fixture.editRequests).toBe(0);
        const firstDocs = firstRelease.documents.length, secondDocs = secondRelease.documents.length;
        firstRelease.publish();
        secondRelease.publish();
        const secondUpdate = await detectPublishedRelease(second, secondRelease);
        const secondCancel = secondUpdate.notice ? await chooseReleaseRefresh(second, false) : [];
        const secondBefore = { value: await inputValue(activeInput(second)), docs: secondRelease.documents.length - secondDocs, sha: await currentSha(second) };
        await page.bringToFront();
        const firstUpdate = await detectPublishedRelease(page, firstRelease);
        const firstBefore = { value: await inputValue(activeInput(page)), docs: firstRelease.documents.length - firstDocs, sha: await currentSha(page) };
        const firstAccept = firstUpdate.notice ? await chooseReleaseRefresh(page, true) : [];
        const firstSha = await currentSha(page);
        let firstRecovery: string[] = [];
        if (firstSha === NEW_RELEASE && await visible(page.locator(".doc-topbar"), 10000)) {
          const recovered = page.locator(".draft-restore-item").filter({ hasText: firstText });
          await visible(recovered);
          firstRecovery = await texts(page.locator(".draft-restore-item"));
        }
        await second.bringToFront();
        const secondAfter = { value: await inputValue(activeInput(second)), docs: secondRelease.documents.length - secondDocs, sha: await currentSha(second) };
        const pass = firstUpdate.naturalCheck && secondUpdate.naturalCheck && firstUpdate.notice?.includes(expectedNotice) && secondUpdate.notice?.includes(expectedNotice) &&
          firstBefore.value === firstText && firstBefore.docs === 0 && secondBefore.value === secondText && secondBefore.docs === 0 &&
          firstSha === NEW_RELEASE && firstRecovery.some(item => item.includes(firstText)) && !firstRecovery.some(item => item.includes(secondText)) &&
          secondAfter.value === secondText && secondAfter.docs === 0 && secondAfter.sha === OLD_RELEASE && fixture.editRequests === 0;
        if (!pass) await test.info().attach("other-tab-" + lang, { body: await second.screenshot(), contentType: "image/png" });
        await sample(page, "same-browser independent drafts", lang, { result: pass ? "PASS" : "FAIL", firstUpdate, secondUpdate, secondCancel, firstBefore, secondBefore, firstAccept, firstSha, firstRecovery, secondAfter, writes: fixture.editRequests, firstDocuments: firstRelease.documents, secondDocuments: secondRelease.documents });
      } finally { fixture.releaseReadback(); await second.close(); }
    });

    test(`ordinary session re-entry control without unfinished records ${lang}`, async ({ page, context, baseURL }) => {
      const origin = baseURL!;
      await context.addCookies([{ name: "mp_lang", value: lang, url: origin }]);
      const second = await context.newPage();
      try {
        // The original normal startup fixture, real browser clock, no release
        // switching and no unfinished rows. This isolates the ordinary login
        // path from the new record-draft implementation.
        for (const tab of [page, second]) {
          await prepareSessionTab(tab, origin);
          await sessionTabDatabase(tab);
          await enterSessionTab(tab);
        }
        await page.bringToFront();
        await page.getByRole("button", { name: lang === "en" ? "Sign out" : "切换账号", exact: true }).click();
        const signInAgain = lang === "en" ? "Sign in again" : "重新登录";
        await expect(second.getByRole("heading", { name: lang === "en" ? "Signed out in another tab" : "已在其他标签页退出", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: signInAgain, exact: true })).toBeVisible();
        await second.bringToFront();
        await prepareSessionTab(second, origin);
        await observedSameAccountLogin(second, lang, "ordinary-control");
        await expect(second.locator("button.workspace-name")).toHaveText(alpha.name);
      } finally { await second.close(); }
    });

    test(`release witness: normal session ending clears unfinished new records ${lang}`, async ({ page, context, baseURL }) => {
      const fixture = workbookLifecycleFixture("confirmed", { draftColumns: true });
      // Read only matching synthetic fields. Never return account data or other draft values.
      const stored = (tab: Page, suffix = "") => tab.evaluate((id) => {
        type Entry = { kind: string; value?: { rowId?: string; columnKey?: string; text?: string;
          sheets?: { rows: { id: string; values: { name?: string } }[] }[] } };
        const entries = Object.keys(sessionStorage).filter(key => key.startsWith("ckdraft.v1."))
          .flatMap((key): Entry[] => {
            const store = JSON.parse(sessionStorage.getItem(key) ?? "{}") as { entries?: Entry[] };
            return store.entries ?? [];
          });
        const rows = entries.filter(entry => entry.kind === "grid-row");
        const cells = entries.filter(entry => entry.kind === "grid-cell" && entry.value?.rowId?.startsWith("__draft:"));
        const row = rows.flatMap(entry => entry.value?.sheets ?? []).flatMap(sheet => sheet.rows)
          .find(item => item.values.name === "Synthetic unfinished record " + id);
        const note = cells.some(entry => entry.value?.rowId === row?.id && entry.value?.columnKey === "note"
          && entry.value.text === "Synthetic unfinished cell " + id);
        return { count: rows.length + cells.length, row: !!row, note };
      }, suffix);
      const storedCount = async (tab: Page) => (await stored(tab)).count;
      const second = await context.newPage();
      try {
        // Ordinary sign-out/re-entry does not publish a release. Use the same
        // actual Vite preview build and normal login fixture as the independently
        // passing no-draft control, with no alternate static route or fake clock.
        // Dual-release asset routing in this ordinary scenario produced a
        // callback asset 404 before the session even reached token exchange.
        const origin = baseURL!;
        await context.addCookies([{ name: "mp_lang", value: lang, url: origin }]);
        for (const tab of [page, second]) {
          await prepareSessionTab(tab, origin);
          await fixture.install(tab);
          await enterSessionTab(tab);
          await tab.locator(".workbook-card .card-main").filter({ hasText: "Fixture lifecycle workbook" }).click();
          await expect(ordinaryCell(tab)).toBeVisible();
          await expect(tab.locator("html")).toHaveAttribute("data-build-sha", "a".repeat(40));
        }
        const tabs = [{ tab: page, id: "A" }, { tab: second, id: "B" }];
        for (const { tab, id } of tabs) {
          await tab.bringToFront();
          await tab.getByRole("button", { name: lang === "zh" ? "添加新记录" : "Add new record", exact: true }).click();
          const first = tab.locator('revo-grid .rgCell[data-rgrow="1"][data-rgcol="0"]:not(.disabled)');
          const note = tab.locator('revo-grid .rgCell[data-rgrow="1"][data-rgcol="1"]:not(.disabled)');
          const name = "Synthetic unfinished record " + id;
          await first.dblclick();
          await activeInput(tab).fill(name);
          await activeInput(tab).press("Enter");
          // Enter can return while the previous editor is still being replaced.
          await expect(first).toContainText(name);
          await expect(activeInput(tab)).toHaveCount(0);
          await expect.poll(async () => (await stored(tab, id)).row).toBe(true);
          await note.dblclick();
          await expect(activeInput(tab)).toBeFocused();
        }
        await Promise.all(tabs.map(({ tab, id }) => activeInput(tab).fill("Synthetic unfinished cell " + id)));
        for (const { tab, id } of tabs) {
          await expect(activeInput(tab)).toHaveValue("Synthetic unfinished cell " + id);
          await expect.poll(() => stored(tab, id)).toEqual({ count: 2, row: true, note: true });
        }
        // The initiating tab uses the ordinary Home / account action.
        // The receiving tab stays in its editor with an active cell capture.
        await page.bringToFront();
        await page.getByRole("button", { name: lang === "en" ? "Back" : "返回", exact: true }).first().click();
        await expect(page.locator(".workspace-shell")).toBeVisible();
        const before = { local: await storedCount(page), other: await storedCount(second) };
        expect(before.local).toBeGreaterThan(0);
        expect(before.other).toBeGreaterThan(0);
        const action = lang === "en" ? "Sign out" : "切换账号";
        await page.getByRole("button", { name: action, exact: true }).click();
        await expect(second.getByRole("heading", { name: lang === "en" ? "Signed out in another tab" : "已在其他标签页退出", exact: true })).toBeVisible();
        // The result must be in the actual isolated application origin,
        // never an identity-provider document with a different storage.
        await expect.poll(() => new URL(page.url()).origin).toBe("http://127.0.0.1:18817");
        expect(new URL(second.url()).origin).toBe("http://127.0.0.1:18817");
        await expect.poll(() => storedCount(page)).toBe(0);
        await expect.poll(() => storedCount(second)).toBe(0);
        const clearedBeforeLogin = { local: await storedCount(page), other: await storedCount(second) };
        // Let the initiating sign-out finish its ordinary visible navigation
        // before starting the next explicit login from the receiving page.
        await expect(page.getByRole("button", { name: lang === "en" ? "Sign in again" : "重新登录", exact: true })).toBeVisible();
        // Same ordinary synthetic identity signs in again through the already
        // installed normal fixture. Clearing is proved before this sign-in.
        await second.bringToFront();
        // The normal callback fixture originally captured an earlier sign-in's
        // response. Issue a fresh ordinary fixture session for the same subject,
        // as the existing explicit sign-in regression does. Do not modify any
        // browser session state or identity control to make this work.
        await prepareSessionTab(second, origin);
        try { await observedSameAccountLogin(second, lang, "unfinished-records"); }
        catch (error) {
          console.log("runtime-release-relogin-cleanup " + JSON.stringify({ lang, action, before, clearedBeforeLogin, writes: fixture.createRequests }));
          throw error;
        }
        await second.locator(".workbook-card .card-main").filter({ hasText: "Fixture lifecycle workbook" }).click();
        await expect(ordinaryCell(second)).toBeVisible();
        await expect(second.locator("html")).toHaveAttribute("data-build-sha", "a".repeat(40));
        await expect(second.locator(".doc-topbar .draft-hint")).toHaveCount(0);
        await expect.poll(() => storedCount(second)).toBe(0);
        expect(fixture.createRequests).toBe(0);
        await sample(second, "normal session ending clears unfinished new records", lang, { result: "PASS", action, before, clearedBeforeLogin, sameAccountAfterLogin: await storedCount(second), writes: fixture.createRequests });
      } finally { fixture.releaseReadback(); await second.close(); }
    });

    test(`release witness: expired previous static files ${lang}`, async ({ page, context }) => {
      const fixture = workbookLifecycleFixture("confirmed", { draftColumns: true });
      try {
        const release = await enter(page, context, lang, fixture);
        const value = "Synthetic old release draft";
        await page.getByRole("button", { name: lang === "zh" ? "添加新记录" : "Add new record", exact: true }).click();
        const cell = page.locator('revo-grid .rgCell[data-rgrow="1"][data-rgcol="0"]:not(.disabled)');
        await cell.dblclick();
        await activeInput(page).fill(value);
        await activeInput(page).press("Enter");
        await expect(cell).toContainText(value);
        expect(fixture.createRequests).toBe(0);
        // Two actual Vite builds can reuse unchanged content-hashed files.
        // Choose the real field-editor chunk that is demonstrably absent from
        // the replacement release, not a reused DataCheckDialog build output.
        const expiredFieldChunk = release.oldOnlyAssets.find(file => /^FieldsModal-.*\.js$/u.test(file));
        expect(expiredFieldChunk, "real old-only field editor chunk").toBeTruthy();
        expect(release.assetRequests.some(request => request.file === expiredFieldChunk)).toBe(false);
        const initialDocuments = release.documents.length;
        release.publish({ keepOldAssets: false });
        // The ordinary add-column entry only opens a dialog; no structure is
        // changed. Its real, not-yet-fetched chunk must now return a 404.
        await page.locator("revo-grid .grid-add-field-header").click();
        const fallback = lang === "zh" ? "页面资源加载失败，请刷新重试" : "Page resources failed to load. Refresh to retry.";
        try { await expect.poll(() => release.assetFailures.some(f => f.phase === "expired" && f.oldOnly && f.file === expiredFieldChunk), { timeout: 10000 }).toBe(true); }
        catch (error) {
          console.log("runtime-release-expiry-step " + JSON.stringify({ lang, expiredFieldChunk,
            requestsAfterPublication: release.assetRequests.filter(request => request.phase === "expired"),
            assetFailures: release.assetFailures, visibleLoading: await texts(page.locator(".load-state")),
          }));
          throw error;
        }
        const notice = page.locator(".runtime-update");
        await expect(notice).toContainText(fallback);
        const afterDetection = { value: await visible(cell) ? await cell.innerText() : null, docs: release.documents.length - initialDocuments, sha: await currentSha(page), actual404: release.assetFailures.filter(f => f.phase === "expired" && f.oldOnly).length };
        const cancel = await chooseReleaseRefresh(page, false);
        const afterCancel = { value: await visible(cell) ? await cell.innerText() : null, docs: release.documents.length - initialDocuments };
        const accept = await chooseReleaseRefresh(page, true);
        const sha = await currentSha(page);
        const recovered = sha === NEW_RELEASE && await visible(cell, 12000) && (await cell.innerText()).includes(value);
        const pass = afterDetection.actual404 > 0 && afterDetection.value?.includes(value) && afterDetection.docs === 0 &&
          afterCancel.value?.includes(value) && afterCancel.docs === 0 && sha === NEW_RELEASE && recovered && fixture.createRequests === 0 &&
          release.documents.filter(d => d.sha === NEW_RELEASE).length === 1;
        await sample(page, "expired previous static files", lang, { result: pass ? "PASS" : "FAIL", afterDetection, cancel, afterCancel, accept, sha, recovered, documents: release.documents, assetFailures: release.assetFailures, creates: fixture.createRequests });
      } finally { fixture.releaseReadback(); }
    });
  }
});


// Formal ordinary-read availability regressions for the confirmed scope.
// Every fixture prerequisite and recovery assertion is strict.
const pageReadCopy = {
  zh: {
    retry: "重试", caseLoading: "正在读取案件进度…",
    caseSummary: "已提交申报 3 户 · 未关闭正式会议 1 场",
  },
  en: {
    retry: "Retry", caseLoading: "Loading case progress…",
    caseSummary: "3 creditors have submitted claims · 1 formal meeting not closed",
  },
} as const;
const ordinaryEmptyProgress = {
  publishedAnnouncements: 0, latestFilingDeadline: null, rosterSize: 0,
  externalSubmitted: 0, needsInfo: 0, pendingDecision: 0, publishedDecisions: 0,
  rosterMeetingCount: 0, openRosterMeetingCount: 0, latestOpenMeeting: null,
};
const ordinaryFilledProgress = {
  ...ordinaryEmptyProgress, publishedAnnouncements: 1, rosterSize: 4, externalSubmitted: 3,
  publishedDecisions: 1, rosterMeetingCount: 2, openRosterMeetingCount: 1,
};

async function preparePageReadObservation(page: Page, context: BrowserContext, origin: string, language: "zh" | "en",
  options: { caseTemplate?: boolean; populated?: boolean; rejectWorkbookRead?: () => boolean; businessRead?: (statement: string) => OrdinaryObservationReply | undefined } = {}) {
  await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
  await prepareSessionTab(page, origin);
  const peer = await prepareLoginTimingSocket(context, !!options.populated, options);
  await page.route(origin + "/api/health", route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: { status: "ok", surrealdb: "up" } });
  });
  await page.route(origin + "/api/workspaces/" + alpha.slug + "/pro-trial/reminder", route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ body: "null", contentType: "application/json" });
  });
  await page.route(origin + "/api/workspaces/" + alpha.slug + "/creditor-announcements/progress", route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: { progress: ordinaryEmptyProgress } });
  });
  return peer;
}

async function snapshotPageReadObservation(page: Page, info: TestInfo, scenario: string, language: "zh" | "en") {
  const file = info.outputPath(scenario + "-" + language + "-before.png");
  await page.screenshot({ path: file, animations: "disabled", mask: [page.locator("input[type=password],input[type=email]")] });
  await info.attach(scenario + "-" + language + "-before", { path: file, contentType: "image/png" });
}

async function recordPageReadObservation(page: Page, info: TestInfo, scenario: string, language: "zh" | "en", result: "PASS" | "FAIL" | "INVALID", detail: Record<string, unknown>) {
  const observation = { scenario, language, result, ...detail };
  console.log("PAGE_READ_WITNESS " + JSON.stringify(observation));
  await info.attach(scenario + "-" + language, { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
  if (result !== "PASS") {
    const file = info.outputPath(scenario + "-" + language + ".png");
    await page.screenshot({ path: file, animations: "disabled", mask: [page.locator("input[type=password],input[type=email]")] });
    await info.attach(scenario + "-" + language + "-screenshot", { path: file, contentType: "image/png" });
  }
}

class InvalidPageReadObservation extends Error {}

function ordinaryObservationError(error: unknown): string {
  const label = error instanceof Error ? `${error.name}: ${error.message.split("\n")[0]}` : "Unknown observation error";
  return label.replace(/https?:\/\/\S+/gu, "[url]").replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "[redacted]").slice(0, 200);
}

async function invalidPageReadObservation(page: Page, info: TestInfo, scenario: string, language: "zh" | "en", error: unknown) {
  const reason = ordinaryObservationError(error);
  info.annotations.push({ type: "diagnostic-invalid", description: reason });
  try {
    await recordPageReadObservation(page, info, scenario, language, "INVALID", { reason });
  } catch (captureError) {
    console.log("PAGE_READ_EVIDENCE_UNAVAILABLE " + JSON.stringify({ scenario, language, reason: ordinaryObservationError(captureError) }));
  }
}

async function requirePageReadFixture(page: Page, info: TestInfo, scenario: string, language: "zh" | "en", check: () => Promise<void>) {
  try { await check(); } catch (error) {
    await invalidPageReadObservation(page, info, scenario, language, error);
    throw new InvalidPageReadObservation("Ordinary read observation fixture did not reach the required page and read");
  }
}

for (const language of ["zh", "en"] as const) {
  const copy = pageReadCopy[language];
  test(`observe home case progress read failure (${language})`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    const peer = await preparePageReadObservation(page, context, origin, language, { caseTemplate: true });
    let reads = 0;
    let finishFailure = false;
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/creditor-announcements/progress", route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      return finishFailure ? route.fulfill({ json: { progress: ordinaryFilledProgress } })
        : route.fulfill({ status: 503, body: "fixture unavailable" });
    });
    const card = page.locator(".case-flow");
    await requirePageReadFixture(page, info, "case-progress", language, async () => {
      await enterSessionTab(page);
      await expect.poll(() => peer.caseTemplateReads()).toBeGreaterThan(0);
      await expect.poll(() => reads).toBeGreaterThan(0);
      await expect(card).toBeVisible();
    });
    await page.waitForTimeout(1900); // existing 1.5s normal retry cadence
    const retry = card.getByRole("button", { name: copy.retry, exact: true });
    const text = (await card.innerText()).trim().slice(0, 300);
    const failureVisible = await card.getByRole("alert").count() > 0;
    const retryAvailable = await retry.count() === 1 && await retry.isEnabled();
    const observation = { reads, loading: text.includes(copy.caseLoading), failureVisible, retryAvailable, pageText: text };
    await snapshotPageReadObservation(page, info, "case-progress", language);
    let recovered: boolean | null = null;
    if (retryAvailable) {
      finishFailure = true;
      await retry.click();
      recovered = await card.getByText(copy.caseSummary, { exact: true }).isVisible();
      if (!recovered) {
        try { await expect(card.getByText(copy.caseSummary, { exact: true })).toBeVisible({ timeout: 5_000 }); recovered = true; }
        catch { recovered = false; }
      }
    }
    await recordPageReadObservation(page, info, "case-progress", language,
      failureVisible && !observation.loading && retryAvailable && recovered ? "PASS" : "FAIL",
      { ...observation, recovered, finalReads: reads });
    expect(observation).toMatchObject({ reads: 2, loading: false, failureVisible: true, retryAvailable: true });
    expect(recovered).toBe(true);
    expect(reads).toBe(3);
  });

  test(`observe workbooks count after an ordinary read failure (${language})`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    let fail = true;
    const peer = await preparePageReadObservation(page, context, origin, language, { populated: true, rejectWorkbookRead: () => fail });
    const home = page.locator(".home");
    await requirePageReadFixture(page, info, "workbooks-count", language, async () => {
      await enterSessionTab(page);
      await expect.poll(() => peer.rejectedWorkbookReads()).toBeGreaterThan(0);
      await expect(home).toBeVisible();
    });
    await page.waitForTimeout(600);
    const count = home.locator(".stats .stat strong").first();
    const header = (await home.locator(".stats").innerText()).trim().slice(0, 200);
    const countText = await count.count() ? (await count.innerText()).trim() : null;
    const error = home.locator(".state-msg.error");
    const errorVisible = await error.isVisible();
    const pageText = errorVisible ? (await error.innerText()).trim().slice(0, 250) : "";
    const retry = error.getByRole("button", { name: copy.retry, exact: true });
    const retryAvailable = await retry.count() === 1 && await retry.isEnabled();
    const rejected = peer.rejectedWorkbookReads();
    const failureResult = errorVisible && countText !== "0" && retryAvailable;
    await snapshotPageReadObservation(page, info, "workbooks-count", language);
    let recovered: boolean | null = null;
    if (retryAvailable) {
      fail = false;
      await retry.click();
      try {
        await expect(home.getByText(peer.workbookName, { exact: true })).toBeVisible({ timeout: 5_000 });
        recovered = true;
      } catch { recovered = false; }
    }
    await recordPageReadObservation(page, info, "workbooks-count", language,
      failureResult && recovered ? "PASS" : "FAIL",
      { header, countText, errorVisible, pageText, retryAvailable, rejected, recovered, finalCount: await count.count() ? (await count.innerText()).trim() : null });
    expect(countText).toBe("—");
    expect(errorVisible).toBe(true);
    expect(retryAvailable).toBe(true);
    expect(rejected).toBeGreaterThan(0);
    expect(recovered).toBe(true);
    await expect(count).toHaveText("1");
  });

  test(`confirmed zero home workbooks and case progress (${language}, 360px)`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    const peer = await preparePageReadObservation(page, context, origin, language, { caseTemplate: true, populated: false });
    await enterSessionTab(page);
    await expect.poll(() => peer.caseTemplateReads()).toBeGreaterThan(0);
    await expect(page.locator(".home .stats .stat strong").first()).toHaveText("0");
    await expect(page.locator(".home .workbook-section .empty")).toBeVisible();
    const zeroCase = language === "zh" ? "已提交申报 0 户 · 未关闭正式会议 0 场" : "0 creditors have submitted claims · 0 formal meetings not closed";
    await expect(page.locator(".case-flow").getByText(zeroCase, { exact: true })).toBeVisible();
    await expect(page.locator(".case-flow [role=alert]")).toHaveCount(0);
  });

  test(`observe trial reminder on a failed boundary read (${language})`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    await preparePageReadObservation(page, context, origin, language);
    let reads = 0;
    let heal = false;
    const threeDays = 3 * 86_400_000;
    const endsAt = new Date(Date.now() + threeDays + 5_000).toISOString();
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/pro-trial/reminder", route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      return reads >= 2 && !heal ? route.fulfill({ status: 503, body: "fixture unavailable" })
        : route.fulfill({ json: { endsAt, remainingMs: reads === 1 ? threeDays + 5_000 : threeDays } });
    });
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/billing/checkout", route => {
      expect(route.request().method()).toBe("GET");
      return route.fulfill({ json: { available: false } });
    });
    const reminder = page.locator(".trial-expiry-reminder");
    let firstText = "";
    await requirePageReadFixture(page, info, "trial-reminder", language, async () => {
      await enterSessionTab(page);
      await expect(reminder).toHaveAttribute("data-reminder-band", "7");
      firstText = (await reminder.innerText()).trim().slice(0, 300);
      await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    });
    await page.waitForTimeout(600);
    const visible = await reminder.isVisible();
    const pageText = visible ? (await reminder.innerText()).trim().slice(0, 300) : "";
    const errorVisible = await reminder.getByRole("alert").count() > 0;
    const retry = reminder.getByRole("button", { name: copy.retry, exact: true });
    const retryAvailable = await retry.count() === 1 && await retry.isEnabled();
    const failedReads = reads;
    const unknownBand = await reminder.getAttribute("data-reminder-band");
    const retainedDate = pageText.includes(language === "zh" ? "上次核实的到期时间" : "Last confirmed end time");
    const retainedHeadline = pageText.includes(language === "zh" ? "试用将在 7 天内到期。" : "Your trial ends within 7 days.");
    const explicitStale = pageText.includes(language === "zh" ? "可能不是最新" : "may not be up to date");
    await snapshotPageReadObservation(page, info, "trial-reminder", language);
    heal = true;
    await page.waitForTimeout(5_000);
    const additionalReads = reads - failedReads;
    let recovered: boolean | null = null;
    if (await retry.count() === 1 && await retry.isEnabled()) {
      await retry.click();
      try { await expect(reminder).toHaveAttribute("data-reminder-band", "3", { timeout: 5_000 }); recovered = true; }
      catch { recovered = false; }
    } else if (await reminder.count() && await reminder.getAttribute("data-reminder-band") === "3") recovered = true;
    await recordPageReadObservation(page, info, "trial-reminder", language,
      visible && errorVisible && retryAvailable && recovered ? "PASS" : "FAIL",
      { firstText, visibleAfterFailure: visible, pageText, errorVisible, retryAvailable, failedReads, unknownBand, retainedDate, retainedHeadline, explicitStale, additionalReadsInFiveSeconds: additionalReads, recovered, finalReads: reads });
    expect(visible).toBe(true);
    expect(errorVisible).toBe(true);
    expect(retryAvailable).toBe(true);
    expect(unknownBand).toBeNull();
    expect(retainedDate).toBe(true);
    expect(retainedHeadline).toBe(true);
    expect(explicitStale).toBe(true);
    expect(failedReads).toBe(2);
    expect(additionalReads).toBe(0);
    expect(reads).toBe(3);
    expect(recovered).toBe(true);
  });

  test(`trial failed-read retry budget and confirmed empty (${language}, 360px)`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.clock.install();
    const origin = baseURL!;
    const peer = await preparePageReadObservation(page, context, origin, language, { populated: true });
    let reads = 0;
    let fail = true;
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/pro-trial/reminder", route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      return fail ? route.fulfill({ status: 503, body: "fixture unavailable" })
        : route.fulfill({ body: "null", contentType: "application/json" });
    });
    await enterSessionTab(page);
    const reminder = page.locator(".trial-expiry-reminder");
    const retry = reminder.getByRole("button", { name: copy.retry, exact: true });
    await expect(reminder.getByRole("alert")).toBeVisible();
    await expect(retry).toBeEnabled();
    expect(reads).toBe(1);
    // Visible events are ordinary notifications; they must not restart an
    // exhausted or pending failed-read round. The clock is test-only.
    const foreground = () => page.evaluate(() => {
      for (let i = 0; i < 4; i++) document.dispatchEvent(new Event("visibilitychange"));
    });
    for (const [before, after, expected] of [[10_000, 6_000, 2], [20_000, 11_000, 3], [45_000, 16_000, 4]] as const) {
      await page.clock.fastForward(before);
      await foreground();
      expect(reads).toBe(expected - 1);
      await page.clock.fastForward(after);
      await expect.poll(() => reads).toBe(expected);
      await expect(retry).toBeEnabled();
    }
    await page.clock.fastForward(300_000);
    await foreground();
    expect(reads).toBe(4);
    await expect(reminder.getByRole("alert")).toBeVisible();
    // A normal same-workspace view transition remounts the reminder without
    // granting another automatic round or revealing somebody else's state.
    await page.locator(".home").getByText(peer.workbookName, { exact: true }).first().click();
    await expect(page.locator(".editor-shell")).toBeVisible();
    await expect(reminder.getByRole("alert")).toBeVisible();
    expect(reads).toBe(4);
    await page.goBack();
    await expect(page.locator(".home")).toBeVisible();
    await expect(reminder.getByRole("alert")).toBeVisible();
    expect(reads).toBe(4);
    fail = false;
    await retry.click();
    await expect.poll(() => reads).toBe(5);
    await expect(reminder).toHaveCount(0);
    await page.clock.fastForward(120_000);
    expect(reads).toBe(5);
  });

  test(`trial reminder remains confirmed if optional eligibility read fails (${language}, 360px)`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    await preparePageReadObservation(page, context, origin, language);
    let reads = 0;
    let eligibilityReads = 0;
    const endsAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/pro-trial/reminder", route => {
      expect(route.request().method()).toBe("GET"); reads++;
      return route.fulfill({ json: { endsAt, remainingMs: 2 * 86_400_000 } });
    });
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/billing/checkout", route => {
      expect(route.request().method()).toBe("GET"); eligibilityReads++;
      return route.fulfill({ status: 503, body: "fixture unavailable" });
    });
    await enterSessionTab(page);
    const reminder = page.locator(".trial-expiry-reminder");
    await expect(reminder).toHaveAttribute("data-reminder-band", "3");
    await expect.poll(() => eligibilityReads).toBe(1);
    await expect(reminder.getByRole("status")).toBeVisible();
    await expect(reminder.getByRole("alert")).toHaveCount(0);
    await expect(reminder.getByRole("link")).toHaveCount(0);
    expect(reads).toBe(1);
  });
}


// A normal ordinary GET that does not produce a response is cancelled at
// its actual read deadline. The following normal retry is not a write.
test("home case progress recovers after an unanswered ordinary read", async ({ page, context, baseURL }) => {
  test.setTimeout(45_000);
  await page.setViewportSize({ width: 360, height: 800 });
  const origin = baseURL!;
  await preparePageReadObservation(page, context, origin, "en", { caseTemplate: true });
  const pending = barrier();
  let reads = 0;
  let firstAt = 0;
  let secondAt = 0;
  await page.route(origin + "/api/workspaces/" + alpha.slug + "/creditor-announcements/progress", async route => {
    expect(route.request().method()).toBe("GET"); reads++;
    if (reads === 1) {
      firstAt = Date.now();
      await pending.promise;
      // The response deliberately arrives after the timed-out operation.
      // Browser cancellation may make delivery impossible; either way that
      // replaced result must not replace the next confirmed result.
      await route.fulfill({ json: { progress: ordinaryEmptyProgress } }).catch(() => {});
    } else {
      secondAt = Date.now();
      await route.fulfill({ json: { progress: ordinaryFilledProgress } });
    }
  });
  try {
    await enterSessionTab(page);
    const card = page.locator(".case-flow");
    await expect.poll(() => reads).toBe(1);
    await expect(card.getByText(pageReadCopy.en.caseLoading, { exact: true })).toBeVisible();
    await expect(card.getByText(pageReadCopy.en.caseSummary, { exact: true })).toBeVisible({ timeout: 32_000 });
    expect(reads).toBe(2);
    expect(secondAt - firstAt).toBeGreaterThanOrEqual(20_000);
    expect(secondAt - firstAt).toBeLessThan(32_000);
    pending.resolve();
    await page.waitForTimeout(300);
    await expect(card.getByText(pageReadCopy.en.caseSummary, { exact: true })).toBeVisible();
    await expect(card.getByRole("alert")).toHaveCount(0);
    console.log("PAGE_READ_DEADLINE " + JSON.stringify({ scenario: "case-progress", firstToRetryMs: secondAt - firstAt, reads }));
  } finally { pending.resolve(); }
});

test("trial reminder is scoped to the normally selected workspace", async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.clock.install();
  const origin = baseURL!;
  await context.addCookies([{ name: "mp_lang", value: "en", url: origin }]);
  const identity = await prepareCallback(page, origin, true, "synthetic-reader@example.test");
  let selectedRole = alpha.role;
  await page.route(origin + "/api/session/startup-workspace", route => route.fulfill({ json: { kind: "selected", target: alpha, ticket: identity.scoped } }));
  await page.route(origin + "/api/session/workspaces", route => route.fulfill({ json: { workspaces: [alpha, beta], canCreate: false } }));
  await page.route(origin + "/api/session/workspace-selection-receipts/v1/status", route => route.fulfill({ status: 404 }));
  let selections = 0;
  await page.route(origin + "/api/session/switch-workspace", route => {
    selections++;
    expect(route.request().postDataJSON()).toEqual({ workspaceSlug: beta.slug });
    selectedRole = beta.role;
    // The existing standard loopback fixture's ordinary second listed choice.
    const claims = JSON.parse(Buffer.from(identity.accessToken.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    return route.fulfill({ json: { ok: true, accessToken: jwt({ ...claims, ns: "main", db: beta.dbName, ac: beta.role, RL: ["Editor"] }), expiresIn: 3600 } });
  });
  await page.route(origin + "/api/session/workspace-membership", route => route.fulfill({ json: { state: selectedRole } }));
  await prepareLoginTimingSocket(context, false);
  await page.route(origin + "/api/health", route => route.fulfill({ json: { status: "ok", surrealdb: "up" } }));
  for (const slug of [alpha.slug, beta.slug]) await page.route(origin + "/api/workspaces/" + slug + "/creditor-announcements/progress", route => {
    expect(route.request().method()).toBe("GET"); return route.fulfill({ json: { progress: ordinaryEmptyProgress } });
  });
  let alphaReads = 0;
  let betaReads = 0;
  const old = barrier();
  await page.route(origin + "/api/workspaces/" + alpha.slug + "/pro-trial/reminder", async route => {
    expect(route.request().method()).toBe("GET"); alphaReads++;
    if (alphaReads === 1) return route.fulfill({ status: 503, body: "fixture unavailable" });
    await old.promise;
    await route.fulfill({ json: { endsAt: new Date(Date.now() + 6 * 86_400_000).toISOString(), remainingMs: 6 * 86_400_000 } }).catch(() => {});
  });
  await page.route(origin + "/api/workspaces/" + beta.slug + "/pro-trial/reminder", route => {
    expect(route.request().method()).toBe("GET"); betaReads++;
    return route.fulfill({ json: { endsAt: new Date(Date.now() + 12 * 3_600_000).toISOString(), remainingMs: 12 * 3_600_000 } });
  });
  try {
    await enterSessionTab(page);
    const reminder = page.locator(".trial-expiry-reminder");
    await expect(reminder.getByRole("alert")).toBeVisible();
    await reminder.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => alphaReads).toBe(2);
    console.log("PAGE_READ_SCOPE_STEP " + JSON.stringify({ stage: "alpha-retry-inflight", alphaReads }));
    const navigation = page.locator(".mobile-bar").getByRole("button", { name: "Navigation", exact: true });
    await expect(navigation).toBeVisible();
    await navigation.click();
    const picker = page.locator("button.workspace-name");
    await expect(picker).toBeVisible();
    console.log("PAGE_READ_SCOPE_STEP " + JSON.stringify({ stage: "mobile-navigation-open" }));
    await picker.click();
    await page.locator(`[data-workspace-choice="${beta.slug}"]`).click();
    await expect(picker).toHaveText(beta.name);
    await expect.poll(() => betaReads).toBe(1);
    console.log("PAGE_READ_SCOPE_STEP " + JSON.stringify({ stage: "beta-entered", alphaReads, betaReads, selections }));
    if (await page.locator(".workspace-shell").evaluate(node => node.classList.contains("show-nav"))) await navigation.click();
    await expect(reminder).toHaveAttribute("data-reminder-band", "1");
    await expect(reminder).toBeVisible();
    old.resolve();
    await page.clock.fastForward(180_000);
    await expect(reminder).toHaveAttribute("data-reminder-band", "1");
    await expect(reminder.getByRole("alert")).toHaveCount(0);
    expect(alphaReads).toBe(2); expect(betaReads).toBe(1); expect(selections).toBe(1);
  } finally { old.resolve(); }
});

for (const network of ["normal", "weak"] as const) {
  for (const repetition of [1, 2, 3]) {
    test(`normal home reads to visible content (${network}, sample ${repetition})`, async ({ page, context, baseURL }) => {
      test.setTimeout(110_000);
      await page.setViewportSize({ width: 360, height: 800 });
      const origin = baseURL!;
      const peer = await preparePageReadObservation(page, context, origin, "en", { populated: true, caseTemplate: true });
      const prefix = origin + "/api/workspaces/" + alpha.slug;
      let requests: Record<string, { start: number; end?: number }> = {};
      async function readFixture(route: Route, key: string, data: unknown) {
        expect(route.request().method()).toBe("GET");
        const stamp = { start: Date.now() } as { start: number; end?: number };
        requests[key] = stamp;
        await route.fulfill({ json: data });
        stamp.end = Date.now();
      }
      const endsAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
      await page.route(prefix + "/creditor-announcements/progress", route => readFixture(route, "case", { progress: ordinaryFilledProgress }));
      await page.route(prefix + "/pro-trial/reminder", route => readFixture(route, "trial", { endsAt, remainingMs: 2 * 86_400_000 }));
      await page.route(prefix + "/billing/checkout", route => readFixture(route, "upgrade", { available: false }));
      // Observe mounted, visible production markers without adding any app UI.
      await page.addInitScript(({ caseSummary, workbookName }) => {
        const stamps: Record<string, number> = {};
        Object.defineProperty(window, "__homeReadObservation", { value: stamps });
        const observe = () => {
          const at = performance.timeOrigin + performance.now();
          const card = document.querySelector(".case-flow");
          if (card?.textContent?.includes(caseSummary)) stamps.case ??= at;
          if (document.querySelector(".trial-expiry-reminder[data-reminder-band='3']")) stamps.trial ??= at;
          const workbook = [...document.querySelectorAll(".workbook-card, .list-row")].find(node => node.textContent?.includes(workbookName));
          if (workbook) stamps.workbook ??= at;
        };
        new MutationObserver(observe).observe(document, { childList: true, subtree: true, attributes: true });
        observe();
      }, { caseSummary: pageReadCopy.en.caseSummary, workbookName: peer.workbookName });
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
      const conditions = network === "weak" ? loginProbeNetwork
        : { latency: 0, downloadThroughput: -1, uploadThroughput: -1, offline: false };
      await cdp.send("Network.emulateNetworkConditions", conditions);
      for (const profile of ["cold-context", "repeat-context"] as const) {
        requests = {};
        peer.reset();
        const started = Date.now();
        if (profile === "cold-context") {
          await page.bringToFront();
          await page.goto("/", { waitUntil: "commit", timeout: 90_000 });
        } else await page.reload({ waitUntil: "commit", timeout: 90_000 });
        await expect(page.locator(".workspace-shell")).toBeVisible({ timeout: 90_000 });
        await expect(page.locator(".case-flow").getByText(pageReadCopy.en.caseSummary, { exact: true })).toBeVisible({ timeout: 90_000 });
        await expect(page.locator(".trial-expiry-reminder")).toHaveAttribute("data-reminder-band", "3", { timeout: 90_000 });
        await expect(page.locator(".home").getByText(peer.workbookName, { exact: true })).toBeVisible({ timeout: 90_000 });
        await expect.poll(() => !!requests.case?.end && !!requests.trial?.end).toBe(true);
        const visible = await page.evaluate(() => (window as unknown as { __homeReadObservation: Record<string, number> }).__homeReadObservation);
        expect(visible.case).toBeDefined(); expect(visible.trial).toBeDefined(); expect(visible.workbook).toBeDefined();
        const workbookRead = peer.stamps().find(stamp => stamp.label === "firstListRequest");
        const workbookReply = peer.stamps().find(stamp => stamp.label === "firstListReply");
        expect(workbookRead).toBeDefined(); expect(workbookReply).toBeDefined();
        console.log("PAGE_READ_TIMING " + JSON.stringify({
          network, conditions, repetition, profile, viewport: { width: 360, height: 800 }, totalMs: Date.now() - started,
          case: { readMs: requests.case.end! - requests.case.start, untilVisibleMs: Math.round(visible.case - requests.case.start) },
          trial: { readMs: requests.trial.end! - requests.trial.start, untilVisibleMs: Math.round(visible.trial - requests.trial.start) },
          workbook: { peerMs: workbookReply!.time - workbookRead!.time, untilVisibleMs: Math.round(visible.workbook - workbookRead!.time) },
        }));
      }
      await cdp.detach();
    });
  }
}


// Ordinary case/allowance reads use the same legitimate synthetic workspace
// and existing SDK peer. The fixture selects fixed display reads only.
const businessObservationCopy = {
  zh: { allowance: "本次预计消耗 5 AI 额度 · 可用 42" },
  en: { allowance: "Estimated cost: 5 AI credits · 42 available" },
} as const;

for (const language of ["zh", "en"] as const) {
  const copy = businessObservationCopy[language];
  for (const prior of [false, true]) {
  test(`AI allowance read failure with ${prior ? "previous" : "no previous"} data (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    const now = Date.now();
    const from = new Date(now - 86_400_000).toISOString(), until = new Date(now + 86_400_000).toISOString();
    await preparePageReadObservation(page, context, origin, language, {
      businessRead(statement) {
        if (/\bFROM ai_rate_card\b/iu.test(statement)) return { rows: [
          { id: new RecordId("ai_rate_card", "example"), amount: 5, revision: 1, revision_label: "Example rate", tier_label: "Example" },
        ] };
        if (/\bFROM ai_allowance_bucket\b/iu.test(statement)) return { rows: [
          { id: new RecordId("ai_allowance_bucket", "example"), kind: "compensation", label: "Example allowance",
            period_key: "independent", total: 42, available: 42, reserved: 0, settled: 0,
            status: "active", effective_from: from, expires_at: until },
        ] };
        return undefined;
      },
    });
    let healed = false;
    let reads = 0;
    let lastRead = 0;
    let chatWrites = 0;
    await page.route(origin + "/api/chat**", route => {
      if (route.request().method() !== "GET") chatWrites++;
      // No chat submission or mutation is part of this read observation.
      return route.fulfill({ status: 503, body: "fixture chat not used" });
    });
    await page.route(origin + "/api/workspaces/" + alpha.slug + "/product-entitlement", route => {
      expect(route.request().method()).toBe("GET");
      reads++; lastRead = Date.now();
      return !healed && (!prior || reads >= 2) ? route.fulfill({ status: 503, body: "fixture unavailable" })
        : route.fulfill({ json: { workspaceSlug: alpha.slug,
          baseSource: { kind: "subscription", sourceId: "quota_subscription:example" },
          effectiveFrom: from, effectiveUntil: until } });
    });
    const drawer = page.locator(".ai-drawer");
    const openAi = page.locator(".home .ai-banner button.ai-action");
    await requirePageReadFixture(page, info, "ai-allowance", language, async () => {
      await enterSessionTab(page);
      const beforeOpen = reads;
      await openAi.click();
      await expect(drawer).toBeVisible();
      await expect.poll(() => reads).toBeGreaterThan(beforeOpen);
    });
    await expect(drawer.locator(".allowance-error[role=status]")).toBeVisible();
    await page.waitForTimeout(900);
    const amountLine = drawer.locator(".allowance-line:not(.allowance-error):not(.allowance-status)");
    const allowanceVisible = await amountLine.isVisible();
    const errorLine = drawer.locator(".allowance-error[role=status]");
    const alerts = (await drawer.getByRole("alert").allInnerTexts()).map(text => text.trim().slice(0, 150));
    const allowanceErrorVisible = await errorLine.isVisible();
    await expect(errorLine.getByText(language === "zh" ? "暂时无法读取 AI 余量，请重试。" : "Could not load the latest AI credits. Try again.", { exact: true })).toBeVisible();
    const retry = errorLine.getByRole("button", { name: pageReadCopy[language].retry, exact: true });
    const retryAvailable = await retry.count() === 1 && await retry.isEnabled();
    const failedReads = reads;
    const staleShown = prior && await amountLine.getByText(language === "zh" ? "上次读取（尚未更新）" : "Last read (not updated)", { exact: true }).isVisible();
    if (prior) await expect(amountLine).toContainText(copy.allowance);
    await snapshotPageReadObservation(page, info, "ai-allowance", language);
    healed = true;
    let recovered = false;
    let normalVisibleMs: number | null = null;
    if (retryAvailable) await retry.click();
    try {
      await expect(amountLine).toContainText(copy.allowance, { timeout: 5_000 });
      recovered = true; normalVisibleMs = Date.now() - lastRead;
    } catch { /* retain observation */ }
    expect(chatWrites).toBe(0);
    await recordPageReadObservation(page, info, "ai-allowance", language,
      allowanceVisible === prior && (!prior || staleShown) && allowanceErrorVisible && retryAvailable && recovered ? "PASS" : "FAIL",
      { prior, allowanceVisible, staleShown, alerts, allowanceErrorVisible, retryAvailable, failedReads, recovered, finalReads: reads, normalVisibleMs, chatWrites });
    expect(allowanceVisible).toBe(prior);
    if (prior) expect(staleShown).toBe(true);
    expect(allowanceErrorVisible).toBe(true);
    expect(retryAvailable).toBe(true);
    expect(recovered).toBe(true);
    expect(reads).toBe(failedReads + 1);
    await expect(errorLine).toHaveCount(0);
    await expect(amountLine.getByText(language === "zh" ? "上次读取（尚未更新）" : "Last read (not updated)", { exact: true })).toHaveCount(0);
  });
  }
}

// Additional ordinary page-read regressions. They exercise only the existing
// loopback browser fixtures and their normal data reads; no business writes.
const ordinaryDashboardRow = {
  id: new RecordId("dashboard_page", "example"), title: "Example dashboard", slug: "example",
  widgets: [], updated_at: "2026-01-01T00:00:00Z",
};
function ordinaryDashboardProbe(state: { failed: boolean; empty: boolean; reads: number; lastRead: number }, statement: string): OrdinaryObservationReply | undefined {
  if (/^\s*SELECT \* FROM dashboard_page WHERE workbook IS NONE ORDER BY updated_at DESC\s*$/iu.test(statement)) {
    state.reads++; state.lastRead = Date.now();
    return state.failed ? { reject: true } : { rows: state.empty ? [] : [ordinaryDashboardRow] };
  }
  if (/^\s*SELECT \* FROM \$page\s*$/iu.test(statement)) return { rows: [ordinaryDashboardRow] };
  return undefined;
}
type OrdinaryActivityRead = "feed" | "overview" | "trend" | "riskCount" | "riskList" | "settings";
function ordinaryActivityProbe(filled: boolean, failures: Set<OrdinaryActivityRead>) {
  const count: Record<OrdinaryActivityRead, number> = { feed: 0, overview: 0, trend: 0, riskCount: 0, riskList: 0, settings: 0 };
  const last: Partial<Record<OrdinaryActivityRead, number>> = {};
  function read(statement: string): OrdinaryObservationReply | undefined {
    let kind: OrdinaryActivityRead | undefined;
    let rows: unknown[] = [];
    if (/\bFROM activity_event\b/iu.test(statement)) {
      if (/GROUP BY day/iu.test(statement)) { kind = "trend"; rows = []; }
      else if (/ORDER BY created_at DESC/iu.test(statement)) {
        kind = "feed";
        rows = [{ id: new RecordId("activity_event", "fixture"), verb: "workbook.create", target_name: "Example activity", created_at: new Date().toISOString() }];
      }
    } else if (/^\s*SELECT count\(\) FROM workbook GROUP ALL\s*$/iu.test(statement)) {
      kind = "overview"; rows = [{ count: 4 }];
    } else if (/\bFROM user_notification\b/iu.test(statement)) {
      if (/^\s*SELECT count\(\)/iu.test(statement)) { kind = "riskCount"; rows = [{ count: 2 }]; }
      else if (/ORDER BY created_at DESC/iu.test(statement)) {
        kind = "riskList";
        rows = [{ id: new RecordId("user_notification", "fixture"), workbook: new RecordId("workbook", "example"),
          workbook_name: "Example workbook", title: "Example risk", body: "Example reminder", severity: "warning", created_at: new Date().toISOString() }];
      }
    } else if (/^\s*SELECT id, name, risk_reminders_enabled FROM workbook\b/iu.test(statement)) {
      kind = "settings";
      rows = [{ id: new RecordId("workbook", "example"), name: "Example reminder settings", risk_reminders_enabled: true }];
    }
    if (!kind) return undefined;
    count[kind]++; last[kind] = Date.now();
    return failures.has(kind) ? { reject: true } : { rows: filled ? rows : [] };
  }
  return { count, last, read };
}

for (const language of ["zh", "en"] as const) {
  const copy = language === "zh" ? {
    retry: "重试", editorError: "无法读取工作簿，请重试。", editorEmpty: "工作簿不包含任何 Sheet",
    dashboardError: "无法加载仪表盘，请重试。", dashboardEmpty: "暂无仪表盘",
    activityTab: "动态", overviewTab: "数据概览", risksTab: "提醒", feedEmpty: "暂无动态",
    feedError: "读取失败，请重试。", unverified: "尚未核实", badgeUnknown: "提醒数量尚未核实",
    inboxEmpty: "暂无待处理风险提醒", inboxError: "提醒加载失败", settingsError: "提醒设置读取失败，请重试。",
  } : {
    retry: "Retry", editorError: "Could not load the workbook. Try again.", editorEmpty: "This workbook has no sheets.",
    dashboardError: "Could not load the dashboard. Try again.", dashboardEmpty: "No dashboards",
    activityTab: "Activity", overviewTab: "Data overview", risksTab: "Notifications", feedEmpty: "No activity yet",
    feedError: "Could not load. Try again.", unverified: "Not confirmed", badgeUnknown: "Notification count not confirmed",
    inboxEmpty: "No pending risk notifications", inboxError: "Could not load notifications.", settingsError: "Could not load reminder settings. Try again.",
  };
  const editorUrl = (origin: string) => origin + "/w/" + alpha.slug + "/wb/" + encodeURIComponent("workbook:fixture_lifecycle");
  const dashboardUrl = (origin: string) => origin + "/w/" + alpha.slug + "/dashboard";
  async function enterMobileActivity(page: Page) {
    await page.locator(".mobile-bar").getByRole("button", { name: copy.activityTab, exact: true }).click();
    const panel = page.locator(".activity-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("tab", { name: copy.activityTab, exact: true })).toBeVisible();
    return panel;
  }
  async function clickReadRetry(scope: import("@playwright/test").Locator) {
    const action = scope.getByRole("button", { name: copy.retry, exact: true });
    await expect(action).toBeVisible();
    await expect(action).toBeEnabled();
    await action.click();
  }

  test(`editor ordinary first read failure recovers through its visible retry (${language}, 360px)`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    let failed = true;
    await page.setViewportSize({ width: 360, height: 800 });
    const fixture = workbookLifecycleFixture(undefined, { rejectSheetList: () => failed });
    await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
    await prepareSessionTab(page, origin);
    await fixture.install(page);
    await enterSessionTab(page);
    await page.goto(editorUrl(origin), { waitUntil: "commit" });
    const body = page.locator(".editor .main-view");
    await expect.poll(() => fixture.sheetListReads).toBeGreaterThan(0);
    await expect(body.getByRole("alert")).toContainText(copy.editorError);
    await expect(body.getByText(copy.editorEmpty, { exact: true })).toHaveCount(0);
    await expect(body.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
    const failedReads = fixture.sheetListReads;
    const lifecycleReads = fixture.lifecycleReads;
    expect(failedReads).toBeLessThanOrEqual(2);
    expect(lifecycleReads).toBe(1);
    failed = false;
    await clickReadRetry(body);
    await expect(page.getByText("Synthetic unchanged", { exact: true }).first()).toBeVisible();
    await expect(body.getByRole("alert")).toHaveCount(0);
    expect(fixture.sheetListReads).toBe(failedReads + 1);
    expect(fixture.lifecycleReads).toBe(lifecycleReads);
    expect(fixture.subscriptions).toBe(1);
    expect(fixture.transitions).toBe(0);
    expect(fixture.createRequests).toBe(0);
    expect(fixture.editRequests).toBe(0);
  });

  test(`editor ordinary successful and confirmed empty reads (${language}, 360px)`, async ({ browser, baseURL }, info) => {
    test.setTimeout(90_000);
    const origin = baseURL!;
    const results: Array<{ sample: number; navigationToReadyMs: number; listToReadyMs: number; rowToReadyMs: number }> = [];
    for (const sample of [1, 2, 3, 4]) {
      const context = await browser.newContext({ viewport: { width: 360, height: 800 } });
      try {
        const page = await context.newPage();
        const fixture = workbookLifecycleFixture(undefined, { emptySheetList: sample === 4 });
        await context.addCookies([{ name: "mp_lang", value: language, url: origin }]);
        await prepareSessionTab(page, origin);
        await fixture.install(page);
        await enterSessionTab(page);
        const started = Date.now();
        await page.goto(editorUrl(origin), { waitUntil: "commit" });
        await expect.poll(() => fixture.sheetListReads).toBeGreaterThan(0);
        if (sample === 4) {
          const main = page.locator(".editor .main-view");
          await expect(main.getByText(copy.editorEmpty, { exact: true })).toBeVisible();
          await expect(main.getByRole("alert")).toHaveCount(0);
          await expect(main.getByRole("button", { name: copy.retry, exact: true })).toHaveCount(0);
        } else {
          await expect(page.getByText("Synthetic unchanged", { exact: true }).first()).toBeVisible();
          const ready = Date.now();
          expect(fixture.lastRowReadAt).toBeGreaterThan(0);
          results.push({ sample, navigationToReadyMs: ready - started, listToReadyMs: ready - fixture.lastSheetListAt,
            rowToReadyMs: ready - fixture.lastRowReadAt });
        }
        expect(fixture.createRequests).toBe(0);
        expect(fixture.editRequests).toBe(0);
      } finally { await context.close(); }
    }
    expect(results).toHaveLength(3);
    const observation = { scenario: "editor", language, width: 360, timingKind: "synthetic ordinary SDK read to visible", samples: results };
    console.log("PAGE_READ_TIMING " + JSON.stringify(observation));
    await info.attach("editor-"+language+"-timing", { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
  });

  test(`dashboard ordinary first read failure recovers through its visible retry (${language}, 360px)`, async ({ page, context, baseURL }) => {
    const origin = baseURL!;
    const probe = { failed: true, empty: false, reads: 0, lastRead: 0 };
    await page.setViewportSize({ width: 360, height: 800 });
    await preparePageReadObservation(page, context, origin, language, { businessRead: statement => ordinaryDashboardProbe(probe, statement) });
    await enterSessionTab(page);
    await page.goto(dashboardUrl(origin), { waitUntil: "commit" });
    const panel = page.locator(".dashboard-page");
    await expect.poll(() => probe.reads).toBeGreaterThan(0);
    await expect(panel.getByRole("alert")).toContainText(copy.dashboardError);
    await expect(panel.getByText(copy.dashboardEmpty, { exact: true })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
    const before = probe.reads;
    expect(before).toBeLessThanOrEqual(2);
    probe.failed = false;
    await clickReadRetry(panel);
    await expect(panel.getByRole("button", { name: "Example dashboard", exact: true })).toBeVisible();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    expect(probe.reads).toBe(before + 1);
  });

  test(`dashboard ordinary successful and confirmed empty reads (${language}, 360px)`, async ({ browser, baseURL }, info) => {
    test.setTimeout(90_000);
    const origin = baseURL!;
    const results: Array<{sample: number; navigationToReadyMs: number; readToReadyMs: number}> = [];
    for (const sample of [1, 2, 3, 4]) {
      const context = await browser.newContext({ viewport: { width: 360, height: 800 } });
      try {
        const page = await context.newPage();
        const probe = { failed: false, empty: sample === 4, reads: 0, lastRead: 0 };
        await preparePageReadObservation(page, context, origin, language, { businessRead: statement => ordinaryDashboardProbe(probe, statement) });
        await enterSessionTab(page);
        const start = Date.now();
        await page.goto(dashboardUrl(origin), { waitUntil: "commit" });
        await expect.poll(() => probe.reads).toBeGreaterThan(0);
        const panel = page.locator(".dashboard-page");
        if (sample === 4) {
          await expect(panel.getByText(copy.dashboardEmpty, { exact: true })).toBeVisible();
          await expect(panel.getByRole("alert")).toHaveCount(0);
          await expect(panel.getByRole("button", { name: copy.retry, exact: true })).toHaveCount(0);
        } else {
          await expect(panel.getByRole("button", { name: "Example dashboard", exact: true })).toBeVisible();
          const ready = Date.now();
          results.push({ sample, navigationToReadyMs: ready - start, readToReadyMs: ready - probe.lastRead });
        }
      } finally { await context.close(); }
    }
    expect(results).toHaveLength(3);
    const observation = { scenario: "dashboard", language, width: 360, timingKind: "synthetic ordinary SDK read to visible", samples: results };
    console.log("PAGE_READ_TIMING " + JSON.stringify(observation));
    await info.attach("dashboard-"+language+"-timing", { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
  });

  for (const surface of ["dynamic", "dynamic-overview", "risk-inbox"] as const) {
    test(`ordinary ${surface} read failure is explicit and can recover (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
      const origin = baseURL!;
      const failures = new Set<OrdinaryActivityRead>(["feed", "overview", "trend", "riskCount", "riskList", "settings"]);
      const probe = ordinaryActivityProbe(true, failures);
      await page.setViewportSize({ width: 360, height: 800 });
      const peer = await preparePageReadObservation(page, context, origin, language, { businessRead: probe.read });
      await enterSessionTab(page);
      const panel = await enterMobileActivity(page);
      // Workspace registration is intentionally staggered, and activity/inbox
      // each re-read once when their normal LIVE is acknowledged. An enabled
      // retry button alone is not a barrier for those initial registrations.
      // Record the original precondition and require all expected normal
      // subscriptions AND their ordinary initial re-reads before measuring a
      // Retry. Any extra registration, release or connection still fails.
      function witness(phase: string) {
        const observation = { surface, language, phase, time: Date.now(),
          live: peer.liveSnapshot(), events: peer.liveEvents(), reads: { ...probe.count } };
        console.log("PAGE_READ_LIVE_WITNESS " + JSON.stringify(observation));
      }
      async function awaitInitialLive() {
        witness("before-initial-registration-barrier");
        try {
          const expected = { workspace_write_state: 1, workspace_member_recheck: 1,
            activity_event: 1, user_notification: surface === "risk-inbox" ? 2 : 1, other: 0 };
          await expect.poll(() => ({ registered: peer.liveSnapshot().registered, active: peer.liveSnapshot().active }))
            .toEqual({ registered: expected, active: expected });
          await expect.poll(() => probe.count.feed).toBeGreaterThanOrEqual(2);
          await expect.poll(() => probe.count.riskCount).toBeGreaterThanOrEqual(2);
          if (surface === "risk-inbox") await expect.poll(() => probe.count.riskList).toBeGreaterThanOrEqual(2);
          const initial = peer.liveSnapshot();
          expect(initial.released).toEqual(liveTableCounts());
          expect(initial.opened).toBe(1);
          expect(initial.closed).toBe(0);
        } finally {
          witness("after-initial-registration-barrier");
        }
      }
      function recordRetry(phase: string) {
        witness(phase);
        const observation = { surface, language, phase, snapshot: peer.liveSnapshot(), events: peer.liveEvents(), reads: { ...probe.count } };
        return info.attach(phase, { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
      }
      if (surface === "dynamic") {
        await expect.poll(() => probe.count.feed).toBeGreaterThan(0);
        const body = panel.locator(".panel-body");
        await expect(body.getByRole("alert")).toContainText(copy.feedError);
        await expect(body.getByText(copy.feedEmpty, { exact: true })).toHaveCount(0);
        await expect(body.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
        await awaitInitialLive();
        await expect(body.getByRole("alert")).toContainText(copy.feedError);
        await expect(body.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
        const reads = probe.count.feed;
        const registrations = peer.liveRegistrations();
        const before = peer.liveSnapshot();
        await recordRetry("before-retry");
        expect(reads).toBeLessThanOrEqual(4);
        failures.delete("feed");
        await clickReadRetry(body);
        await expect(body.getByText(/Example activity/u).first()).toBeVisible();
        await expect(body.getByRole("alert")).toHaveCount(0);
        await recordRetry("after-retry");
        expect(probe.count.feed).toBe(reads + 1);
        expect(peer.liveRegistrations()).toBe(registrations);
        expect(peer.liveSnapshot()).toEqual(before);
        return;
      }
      if (surface === "dynamic-overview") {
        await panel.getByRole("tab", { name: copy.overviewTab, exact: true }).click();
        await expect.poll(() => probe.count.overview).toBeGreaterThan(0);
        await expect.poll(() => probe.count.trend).toBeGreaterThan(0);
        await expect(panel.locator(".insight-stat")).toHaveText(copy.unverified);
        await expect(panel.locator(".insight-mini-chart .mini-bar")).toHaveCount(0);
        const body = panel.locator(".panel-body");
        await expect(body.getByRole("alert")).toContainText(copy.feedError);
        await expect(body.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
        await awaitInitialLive();
        await expect(body.getByRole("alert")).toContainText(copy.feedError);
        await expect(body.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
        const reads = { overview: probe.count.overview, trend: probe.count.trend };
        const registrations = peer.liveRegistrations();
        const before = peer.liveSnapshot();
        await recordRetry("before-retry");
        expect(reads.overview).toBeLessThanOrEqual(2);
        expect(reads.trend).toBeLessThanOrEqual(2);
        failures.delete("overview"); failures.delete("trend");
        await clickReadRetry(body);
        await expect(panel.locator(".insight-stat")).toHaveText("4");
        await expect(panel.locator(".insight-mini-chart .mini-bar")).toHaveCount(7);
        await expect(body.getByRole("alert")).toHaveCount(0);
        await recordRetry("after-retry");
        expect(probe.count.overview).toBe(reads.overview + 1);
        expect(probe.count.trend).toBe(reads.trend + 1);
        expect(peer.liveRegistrations()).toBe(registrations);
        expect(peer.liveSnapshot()).toEqual(before);
        return;
      }

      const riskTab = panel.getByRole("tab", { name: new RegExp("^" + copy.risksTab, "u") });
      await expect.poll(() => probe.count.riskCount).toBeGreaterThan(0);
      const unknownBadge = riskTab.locator(".notification-unknown");
      await expect(unknownBadge).toBeVisible();
      await expect(unknownBadge).toHaveAttribute("aria-label", copy.badgeUnknown);
      await expect(riskTab.locator(".notification-dot")).toHaveCount(0);
      await riskTab.click();
      const inbox = panel.locator(".inbox");
      await expect.poll(() => probe.count.riskList).toBeGreaterThan(0);
      await expect.poll(() => probe.count.settings).toBeGreaterThan(0);
      await expect(inbox.getByRole("alert")).toContainText(copy.inboxError);
      await expect(inbox.getByRole("alert")).toContainText(copy.settingsError);
      await expect(inbox.getByText(copy.inboxEmpty, { exact: true })).toHaveCount(0);
      await expect(panel.locator(".panel-body > .feed-state").getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
      await expect(inbox.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
      await awaitInitialLive();
      await expect(unknownBadge).toBeVisible();
      await expect(inbox.getByRole("alert")).toContainText(copy.inboxError);
      await expect(inbox.getByRole("alert")).toContainText(copy.settingsError);
      await expect(panel.locator(".panel-body > .feed-state").getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
      await expect(inbox.getByRole("button", { name: copy.retry, exact: true })).toBeEnabled();
      const reads = { count: probe.count.riskCount, list: probe.count.riskList, settings: probe.count.settings };
      const registrations = peer.liveRegistrations();
      const before = peer.liveSnapshot();
      await recordRetry("before-retry");
      expect(reads.count).toBeLessThanOrEqual(4);
      expect(reads.list).toBeLessThanOrEqual(4);
      expect(reads.settings).toBeLessThanOrEqual(2);
      failures.delete("riskCount");
      await clickReadRetry(panel.locator(".panel-body > .feed-state"));
      await expect(riskTab.locator(".notification-dot")).toBeVisible();
      await expect(unknownBadge).toHaveCount(0);
      failures.delete("riskList"); failures.delete("settings");
      await clickReadRetry(inbox);
      await expect(inbox.getByText("Example risk", { exact: true })).toBeVisible();
      await expect(inbox.getByText("Example reminder settings", { exact: true })).toBeVisible();
      await expect(inbox.getByRole("alert")).toHaveCount(0);
      await recordRetry("after-retry");
      expect(probe.count.riskCount).toBe(reads.count + 1);
      expect(probe.count.riskList).toBe(reads.list + 1);
      expect(probe.count.settings).toBe(reads.settings + 1);
      expect(peer.liveRegistrations()).toBe(registrations);
      expect(peer.liveSnapshot()).toEqual(before);
    });
  }

  test(`ordinary dynamic overview and risk successful and confirmed empty reads (${language}, 360px)`, async ({ browser, baseURL }, info) => {
    test.setTimeout(90_000);
    const origin = baseURL!;
    const results: Array<Record<string, number>> = [];
    for (const sample of [1, 2, 3, 4]) {
      const context = await browser.newContext({ viewport: { width: 360, height: 800 } });
      try {
        const page = await context.newPage();
        const probe = ordinaryActivityProbe(sample !== 4, new Set());
        await preparePageReadObservation(page, context, origin, language, { businessRead: probe.read });
        await enterSessionTab(page);
        const panel = await enterMobileActivity(page);
        await expect.poll(() => probe.count.feed).toBeGreaterThan(0);
        if (sample === 4) await expect(panel.getByText(copy.feedEmpty, { exact: true })).toBeVisible();
        else await expect(panel.getByText(/Example activity/u).first()).toBeVisible();
        await expect(panel.getByRole("alert")).toHaveCount(0);
        const feedMs = Date.now() - probe.last.feed!;
        await panel.getByRole("tab", { name: copy.overviewTab, exact: true }).click();
        await expect(panel.locator(".insight-stat")).toHaveText(sample === 4 ? "0" : "4");
        await expect(panel.locator(".insight-mini-chart .mini-bar")).toHaveCount(7);
        await expect(panel.getByRole("alert")).toHaveCount(0);
        const overviewMs = Date.now() - probe.last.overview!;
        const trendMs = Date.now() - probe.last.trend!;
        await panel.getByRole("tab", { name: new RegExp("^" + copy.risksTab, "u") }).click();
        const inbox = panel.locator(".inbox");
        if (sample === 4) {
          await expect(inbox.getByText(copy.inboxEmpty, { exact: true })).toBeVisible();
          await expect(panel.locator(".notification-dot")).toHaveCount(0);
        } else {
          await expect(inbox.getByText("Example risk", { exact: true })).toBeVisible();
          await expect(inbox.getByText("Example reminder settings", { exact: true })).toBeVisible();
          await expect(panel.locator(".notification-dot")).toBeVisible();
          results.push({ sample, feedToObservedMs: feedMs, overviewToVisibleMs: overviewMs, trendToVisibleMs: trendMs,
            riskListToVisibleMs: Date.now() - probe.last.riskList!, settingsToVisibleMs: Date.now() - probe.last.settings! });
        }
        await expect(panel.getByRole("alert")).toHaveCount(0);
      } finally { await context.close(); }
    }
    expect(results).toHaveLength(3);
    const observation = { scenario: "dynamic-risk", language, width: 360, timingKind: "synthetic ordinary SDK read to visible; feed includes opening the mobile panel", samples: results };
    console.log("PAGE_READ_TIMING " + JSON.stringify(observation));
    await info.attach("dynamic-risk-"+language+"-timing", { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
  });
}


// Ordinary read recovery for case assets and reconciliation; the existing
// approved synthetic case fixture and all preceding regressions stay intact.
const caseReadRecoveryCopy = {
  zh: {
    assetTitle: "债务人财产与担保物台账", expenseFailure: "暂时无法读取财产与费用台账",
    expenseTotal: "合计", expenseEmpty: "尚未登记费用。", assetEmpty: "尚未登记财产。",
    assetReadUnconfirmed: "读取失败，台账金额暂未确认。",
    reconcileTitle: "债权对账 · 并排差异", reconcileUnconfirmed: "读取失败，债权核查数据暂未确认。",
    reconcileEmpty: "还没有可对账的债权人。请先在首页「案件办理」导入债权人名册，并签发填报链接收集申报。",
    refresh: "刷新", lastRead: "以下为上次成功读取的数据，可能不是最新。",
  },
  en: {
    assetTitle: "Debtor assets and collateral ledger", expenseFailure: "Could not load the asset and expense ledgers.",
    expenseTotal: "Total", expenseEmpty: "No expenses have been recorded.", assetEmpty: "No assets have been recorded.",
    assetReadUnconfirmed: "Could not load the ledger. Its amounts are not confirmed.",
    reconcileTitle: "Claims reconciliation · Side-by-side differences", reconcileUnconfirmed: "Could not load the reconciliation data. It is not confirmed.",
    reconcileEmpty: "No creditors to reconcile. Import the creditor roster under Casework, then issue filing links to collect submissions.",
    refresh: "Refresh", lastRead: "Showing the last successfully loaded data; it may not be up to date.",
  },
} as const;

function caseRecoveryRead(statement: string): OrdinaryObservationReply | undefined {
  if (/^\s*SELECT \* FROM bankruptcy_case:current\b/iu.test(statement)) return { rows: [{
    id: new RecordId("bankruptcy_case", "current"), case_name: "Example case",
    case_number: "EXAMPLE", procedure_type: "liquidation", currency_code: "CNY",
    acceptance_date: "2026-01-01", court_approved_remuneration: 20,
    updated_at: "2026-01-01T00:00:00Z",
  }] };
  if (/^\s*RETURN \[\{\s*employees:/iu.test(statement)) return { rows: [{
    employees: 0, publicized: 0, openObjections: 0, assets: 1,
    resolvedAssets: 1, pendingPayouts: 0, batchItems: 0,
  }] };
  if (/^\s*SELECT require_partner_approval, currency_code FROM bankruptcy_case:current\b/iu.test(statement)) {
    return { rows: [{ require_partner_approval: false, currency_code: "CNY" }] };
  }
  if (/^\s*SELECT \* FROM estate_asset ORDER BY created_at, id\s*$/iu.test(statement)) return { rows: [{
    id: new RecordId("estate_asset", "example"), asset_name: "Example asset", category: "other",
    status: "realized", appraisal_value: 200, realized_net_value: 180, updated_at: "2026-01-01T00:00:00Z",
  }] };
  return undefined;
}


for (const language of ["zh", "en"] as const) {
  const copy = caseReadRecoveryCopy[language];

  test(`asset-expenses: unavailable, previous and confirmed empty reads (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    type ReadMode = "failed" | "populated" | "empty";
    let mode: ReadMode = "failed";
    let reads = 0;
    let ledgerWrites = 0;
    await preparePageReadObservation(page, context, origin, language, {
      caseTemplate: true,
      businessRead(statement) {
        if (/^\s*(?:CREATE|UPDATE|UPSERT|INSERT|DELETE)\b[\s\S]*\bestate_(?:asset|expense)\b/iu.test(statement)) ledgerWrites++;
        if (/^\s*SELECT \* FROM estate_expense ORDER BY created_at, id\s*$/iu.test(statement)) {
          reads++;
          if (mode === "failed") return { reject: true };
          return { rows: mode === "empty" ? [] : [{ id: new RecordId("estate_expense", "example"), title: "Example expense",
            kind: "bankruptcy_cost", amount: 125, paid: false, updated_at: "2026-01-01T00:00:00Z" }] };
        }
        return caseRecoveryRead(statement);
      },
    });
    const panel = page.locator("section.case-workbench section.ledger").filter({ hasText: copy.assetTitle });
    const total = panel.locator(".section > header.toolbar span");
    const feeFacts = panel.locator(".fee-facts");
    const refresh = panel.locator("header.toolbar").first().getByRole("button", { name: copy.refresh, exact: true });
    await requirePageReadFixture(page, info, "asset-expenses", language, async () => {
      await enterSessionTab(page);
      await page.goto(origin + "/w/" + alpha.slug + "/case?step=assets", { waitUntil: "commit" });
      await expect(panel).toBeVisible();
      await expect.poll(() => reads).toBeGreaterThan(0);
      await expect(panel.getByRole("alert").filter({ hasText: copy.expenseFailure })).toBeVisible();
      await expect(refresh).toBeVisible();
      await expect(refresh).toBeEnabled();
    });
    await expect(panel.getByText(copy.assetReadUnconfirmed, { exact: true })).toBeVisible();
    await expect(total).toHaveCount(0);
    await expect(feeFacts).toHaveCount(0);
    await expect(panel.getByText(copy.expenseEmpty, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.assetEmpty, { exact: true })).toHaveCount(0);
    await snapshotPageReadObservation(page, info, "asset-expenses-unconfirmed", language);
    const initialReads = reads;
    // Before the first stream frame, the locked SDK may fall back to a buffered
    // query on ServerError. A rejected read sends two RPCs; a successful read sends one.
    expect(initialReads).toBe(2);

    async function refreshTo(next: ReadMode, count: number) {
      await expect(refresh).toBeVisible();
      await expect(refresh).toBeEnabled();
      mode = next;
      await refresh.click();
      await expect.poll(() => reads).toBe(count);
      await expect(refresh).toBeEnabled();
    }
    await refreshTo("populated", 3);
    await expect(panel.getByText("Example expense", { exact: true })).toBeVisible();
    await expect(total).toContainText(copy.expenseTotal);
    await expect(total).toContainText(/\b125[.,]00\b/u);
    await expect(feeFacts).toBeVisible();
    await expect(panel.getByText(copy.assetReadUnconfirmed, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.lastRead, { exact: true })).toHaveCount(0);
    const previousTotal = await total.innerText();
    const previousFee = await feeFacts.innerText();
    expect(reads).toBe(3);

    await refreshTo("failed", 5);
    await expect(panel.getByText(copy.lastRead, { exact: true })).toBeVisible();
    await expect(panel.getByText("Example expense", { exact: true })).toBeVisible();
    await expect.poll(() => total.innerText()).toBe(previousTotal);
    await expect.poll(() => feeFacts.innerText()).toBe(previousFee);
    await expect(panel.getByText(copy.expenseEmpty, { exact: true })).toHaveCount(0);
    await snapshotPageReadObservation(page, info, "asset-expenses-last-read", language);
    expect(reads).toBe(5);

    await refreshTo("empty", 6);
    await expect(panel.getByText(copy.lastRead, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.assetReadUnconfirmed, { exact: true })).toHaveCount(0);
    await expect(panel.getByText("Example expense", { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.expenseEmpty, { exact: true })).toBeVisible();
    await expect(total).toContainText(copy.expenseTotal);
    await expect(total).toContainText(/\b0[.,]00\b/u);
    await expect(feeFacts).toBeVisible();
    expect(reads).toBe(6);
    expect(ledgerWrites).toBe(0);
    await recordPageReadObservation(page, info, "asset-expenses", language, "PASS", {
      unconfirmed: copy.assetReadUnconfirmed, lastRead: copy.lastRead, previousTotal,
      confirmedEmpty: await total.innerText(), initialReads, reads, ledgerWrites,
    });
  });

  test(`creditor-reconciliation: unavailable, previous and confirmed empty reads (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const origin = baseURL!;
    type ReadMode = "failed" | "populated" | "empty";
    let mode: ReadMode = "failed";
    let reads = 0;
    let reconciliationWrites = 0;
    await preparePageReadObservation(page, context, origin, language, {
      caseTemplate: true,
      businessRead(statement) {
        if (/^\s*(?:CREATE|UPDATE|UPSERT|INSERT|DELETE)\b[\s\S]*\bcreditor_roster\b/iu.test(statement)) reconciliationWrites++;
        if (/^\s*SELECT id, identity_code, name, subject_type, contact_name, contact_channel, transfer_identity_pending\s+FROM creditor_roster\b/iu.test(statement)) {
          reads++;
          if (mode === "failed") return { reject: true };
          return { rows: mode === "empty" ? [] : [{ id: new RecordId("creditor_roster", "example"), name: "Example creditor",
            identity_code: "EXAMPLE-ONLY", subject_type: "企业" }] };
        }
        return caseRecoveryRead(statement);
      },
    });
    const panel = page.locator("section[aria-labelledby='claims-reconcile-title']");
    const chips = panel.locator(".filters .chip");
    const refresh = panel.locator(".header-actions").getByRole("button", { name: copy.refresh, exact: true });
    await requirePageReadFixture(page, info, "creditor-reconciliation", language, async () => {
      await enterSessionTab(page);
      await page.goto(origin + "/w/" + alpha.slug + "/case?step=review", { waitUntil: "commit" });
      await expect(panel.getByRole("heading", { name: copy.reconcileTitle, exact: true })).toBeVisible();
      await expect.poll(() => reads).toBeGreaterThan(0);
      await expect(panel.getByRole("alert").first()).toBeVisible();
      await expect(refresh).toBeVisible();
      await expect(refresh).toBeEnabled();
    });
    await expect(panel.getByText(copy.reconcileUnconfirmed, { exact: true })).toBeVisible();
    await expect(chips).toHaveCount(0);
    await expect(panel.getByText(copy.reconcileEmpty, { exact: true })).toHaveCount(0);
    await snapshotPageReadObservation(page, info, "creditor-reconciliation-unconfirmed", language);
    const initialReads = reads;
    // Before the first stream frame, the locked SDK may fall back to a buffered
    // query on ServerError. A rejected read sends two RPCs; a successful read sends one.
    expect(initialReads).toBe(2);

    async function refreshTo(next: ReadMode, count: number) {
      await expect(refresh).toBeVisible();
      await expect(refresh).toBeEnabled();
      mode = next;
      await refresh.click();
      await expect.poll(() => reads).toBe(count);
      await expect(refresh).toBeEnabled();
    }
    await refreshTo("populated", 3);
    await expect(panel.getByText("Example creditor", { exact: true })).toBeVisible();
    await expect(chips).toHaveCount(5);
    await expect(chips.first()).toHaveText(/\b1$/u);
    await expect(panel.getByText(copy.reconcileUnconfirmed, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.reconcileEmpty, { exact: true })).toHaveCount(0);
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect.poll(() => panel.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
    }
    const oldChips = await chips.allInnerTexts();
    expect(reads).toBe(3);

    await refreshTo("failed", 5);
    await expect(panel.getByText(copy.lastRead, { exact: true })).toBeVisible();
    await expect(panel.getByText("Example creditor", { exact: true })).toBeVisible();
    await expect.poll(() => chips.allInnerTexts()).toEqual(oldChips);
    await expect(panel.getByText(copy.reconcileEmpty, { exact: true })).toHaveCount(0);
    await snapshotPageReadObservation(page, info, "creditor-reconciliation-last-read", language);
    expect(reads).toBe(5);

    await refreshTo("empty", 6);
    await expect(panel.getByText(copy.lastRead, { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.reconcileUnconfirmed, { exact: true })).toHaveCount(0);
    await expect(panel.getByText("Example creditor", { exact: true })).toHaveCount(0);
    await expect(panel.getByText(copy.reconcileEmpty, { exact: true })).toBeVisible();
    await expect(chips).toHaveCount(5);
    for (const chip of await chips.all()) await expect(chip).toHaveText(/\b0$/u);
    expect(reads).toBe(6);
    expect(reconciliationWrites).toBe(0);
    await recordPageReadObservation(page, info, "creditor-reconciliation", language, "PASS", {
      unconfirmed: copy.reconcileUnconfirmed, lastRead: copy.lastRead, previousCounts: oldChips,
      confirmedEmptyCounts: await chips.allInnerTexts(), initialReads, reads, reconciliationWrites,
    });
  });
}


// Secondary read regressions need the existing, private normal full-app
// session/SDK fixture above. Append only; do not copy or alter auth helpers.
async function verifySecondaryRead(info: TestInfo, scenario: string, language: "zh" | "en",
  run: () => Promise<Record<string, unknown>>) {
  const detail = await run();
  const observation = { scenario, language, result: "PASS", ...detail };
  console.log("SECONDARY_READ_REGRESSION " + JSON.stringify(observation));
  await info.attach(scenario + "-" + language, { body: Buffer.from(JSON.stringify(observation)), contentType: "application/json" });
}

for (const language of ["zh", "en"] as const) {
  const copy = language === "zh" ? {
    notFound: "无法定位当前用户", readFailed: "暂时无法读取账户资料", notesPrior: "以下为上次读取的会议记录，可能不是最新。", notesError: "无法读取会议记录，请稍后重试。", notesEmpty: "还没有会议记录。在私有大会或债权人会议中由主持人开启实时转写即可开始记录。",
    refresh: "刷新", retry: /^(?:刷新|重试)$/u,
  } : {
    notFound: "Can’t find your account", readFailed: "Could not load your account details", notesPrior: "Showing the last loaded meeting records; they may not be up to date.", notesError: "Could not load meeting records. Try again later.", notesEmpty: "No meeting records yet. The host can start a record by enabling live transcription in a private meeting or creditors’ meeting.",
    refresh: "Refresh", retry: /^(?:Refresh|Retry)$/u,
  };

  test(`ordinary profile read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await verifySecondaryRead(info, "profile-read", language, async () => {
      const origin = baseURL!;
      let mode: "failed" | "positive" | "empty" = "failed";
      const counts = { failed: 0, positive: 0, empty: 0 };
      await preparePageReadObservation(page, context, origin, language, {
        businessRead(statement) {
          if (/^\s*SELECT \* FROM user WHERE id = fn::current_user\(\) LIMIT 1\s*$/iu.test(statement)) {
            counts[mode]++;
            if (mode === "failed") return { reject: true };
            return { rows: mode === "empty" ? [] : [{ id: new RecordId("user", "example_profile"),
              email: "profile-read@example.test", display_name: "Example profile", is_admin: true }] };
          }
          return undefined;
        },
      });
      await enterSessionTab(page);
      await page.goto(origin + "/w/" + alpha.slug + "/settings", { waitUntil: "commit" });
      const profile = page.locator(".profile");
      const missing = profile.locator(".empty-state");
      await expect(profile).toBeVisible();
      await expect.poll(() => counts.failed).toBeGreaterThan(0);
      await expect(missing.getByText(copy.readFailed, { exact: true })).toBeVisible();
      await expect(missing.getByText(copy.notFound, { exact: true })).toHaveCount(0);
      const failedText = await missing.innerText();
      const retry = missing.getByRole("button", { name: copy.retry });
      await expect(retry).toBeVisible();
      await expect(retry).toBeEnabled();
      await snapshotPageReadObservation(page, info, "secondary-profile-failed", language);

      mode = "positive";
      await retry.click();
      await expect(profile.locator("input[type=text]")).toHaveValue("Example profile");
      await expect(profile.getByText("profile-read@example.test", { exact: true })).toBeVisible();
      await expect(missing).toHaveCount(0);
      expect(counts.positive).toBeGreaterThan(0);
      mode = "empty";
      await page.reload();
      await expect(missing.getByText(copy.notFound, { exact: true })).toBeVisible();
      expect(counts.empty).toBeGreaterThan(0);
      const confirmedMissingText = await missing.innerText();
      expect(failedText).not.toBe(confirmedMissingText);
      await expect(missing.getByText(copy.readFailed, { exact: true })).toHaveCount(0);
      return { failedText, confirmedMissingText, counts, recovered: "Example profile" };
    });
  });

  test(`ordinary meeting records read failure (${language}, 360px)`, async ({ page, context, baseURL }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await verifySecondaryRead(info, "meeting-records", language, async () => {
      const origin = baseURL!;
      let mode: "failed" | "positive" | "empty" = "failed";
      const counts = { failed: 0, positive: 0, empty: 0 };
      await preparePageReadObservation(page, context, origin, language, {
        businessRead(statement) {
          if (/^\s*SELECT id, title, kind, started_at, ended_at, minutes_status, host = fn::current_user\(\) AS mine\s+FROM meeting_note ORDER BY started_at DESC LIMIT \$limit\s*$/iu.test(statement)) {
            counts[mode]++;
            if (mode === "failed") return { reject: true };
            return { rows: mode === "empty" ? [] : [{ id: new RecordId("meeting_note", "example"),
              title: "Example meeting record", kind: "private", started_at: "2026-01-01T01:00:00Z", ended_at: "2026-01-01T01:30:00Z",
              minutes_status: "none", mine: true }] };
          }
          return undefined;
        },
      });
      await enterSessionTab(page);
      await page.goto(origin + "/w/" + alpha.slug + "/meeting", { waitUntil: "commit" });
      const notes = page.getByTestId("meeting-notes");
      const refresh = notes.getByRole("button", { name: copy.refresh, exact: true });
      await expect(notes).toBeVisible();
      await expect.poll(() => counts.failed).toBeGreaterThan(0);
      await expect(notes.getByRole("alert")).toHaveText(copy.notesError);
      await expect(notes.getByText(copy.notesEmpty, { exact: true })).toHaveCount(0);
      await expect(refresh).toBeVisible();
      await expect(refresh).toBeEnabled();
      await snapshotPageReadObservation(page, info, "secondary-meeting-notes-failed", language);

      mode = "positive";
      await refresh.click();
      await expect(notes.getByText("Example meeting record", { exact: true })).toBeVisible();
      await expect(notes.getByRole("alert")).toHaveCount(0);
      expect(counts.positive).toBeGreaterThan(0);
      mode = "failed";
      await refresh.click();
      await expect(notes.getByRole("alert")).toHaveText(copy.notesError);
      await expect(notes.getByText("Example meeting record", { exact: true })).toBeVisible();
      await expect(notes.getByText(copy.notesPrior, { exact: true })).toBeVisible();
      await expect(notes.getByText(copy.notesEmpty, { exact: true })).toHaveCount(0);
      await snapshotPageReadObservation(page, info, "secondary-meeting-notes-prior-failure", language);
      mode = "empty";
      await refresh.click();
      await expect(notes.getByText(copy.notesEmpty, { exact: true })).toBeVisible();
      await expect(notes.getByText("Example meeting record", { exact: true })).toHaveCount(0);
      await expect(notes.getByRole("alert")).toHaveCount(0);
      expect(counts.empty).toBeGreaterThan(0);
      await expect(notes.getByText(copy.notesPrior, { exact: true })).toHaveCount(0);
      return { pageText: copy.notesError, previousData: copy.notesPrior,
        recovered: "Example meeting record", confirmedEmpty: copy.notesEmpty, counts };
    });
  });
}
