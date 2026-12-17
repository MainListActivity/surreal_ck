import { expect, test } from "@playwright/test";

const entry = /\/assets\/main-[\w-]+\.js$/u;
const path = "/auth/login?signedOut=1";

for (const [name, pattern] of [
  ["入口 404", entry],
  ["入口连接中断", entry],
  ["静态依赖", "preload"],
  ["动态分包", /\/assets\/login-(?!loop-)[\w-]+\.js$/u],
  ["持续失败", entry],
] as const) {
  test(name, async ({ page, request }) => {
    let navigations = 0;
    let refreshes = 0;
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) navigations++;
    });
    // Vite may rename the static dependency when the module graph changes.
    const match = pattern === "preload"
      ? (await (await request.get(path)).text()).match(/<link rel="modulepreload"[^>]*href="(\/assets\/[\w-]+\.js)"/u)?.[1]
      : pattern;
    if (!match) throw new Error("Missing static module preload");
    await page.route(match, route => {
      if (route.request().resourceType() === "fetch") {
        refreshes++;
        return route.continue();
      }
      if (navigations > (name === "持续失败" ? 2 : 1)) return route.continue();
      return name === "入口 404" ? route.fulfill({ status: 404 }) : route.abort("connectionclosed");
    });
    await page.goto(path, { waitUntil: "commit" });
    if (name === "持续失败") {
      await expect(page.getByRole("alert")).toContainText("Page failed to load");
      await expect(page.getByRole("link", { name: /Service status/ })).toHaveAttribute("href", "https://status.maplayer.top/");
      expect(navigations).toBe(2);
      await page.getByRole("button", { name: "重新加载 / Reload" }).click();
    }
    await expect(page.locator("#app h1")).toBeVisible();
    expect(navigations).toBe(name === "持续失败" ? 3 : 2);
    expect(refreshes).toBe(1);
    await expect(page.locator("#boot")).toHaveCount(0);
  });
}

test("慢网显示等待提示，最终正常挂载且不刷新", async ({ page }) => {
  let navigations = 0;
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) navigations++;
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(entry, async route => {
    await gate;
    await route.continue();
  });
  await page.goto(path, { waitUntil: "commit" });
  await expect(page.locator("#boot .slow")).toBeVisible({ timeout: 12_000 });
  release();
  await expect(page.locator("#app h1")).toBeVisible();
  expect(navigations).toBe(1);
  await expect(page.locator("#boot")).toHaveCount(0);
});

for (const asset of ["js", "css"]) {
  test(`挂载后路由 ${asset === "js" ? "JS 返回 Pages 的 200 HTML" : "CSS 预加载中断"}，仅确认后重载`, async ({ page }) => {
    let navigations = 0;
    let refreshes = 0;
    let preloads = 0;
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) navigations++;
    });
    await page.exposeFunction("reportPreloadFailure", () => { preloads++; });
    await page.addInitScript(() => {
      window.addEventListener("vite:preloadError", () => {
        void (window as Window & { reportPreloadFailure?: () => Promise<void> }).reportPreloadFailure?.();
      });
    });
    await page.route("**/api/rum/error", route => route.fulfill({ status: 204 }));
    await page.route("**/api/discover/**", route => route.fulfill({ status: 503, json: {} }));
    await page.route(`**/assets/DiscoverScreen-*.${asset}`, route => {
      if (route.request().resourceType() === "fetch") {
        refreshes++;
      }
      if (navigations > 1) return route.continue();
      if (asset === "css") return route.abort("connectionclosed");
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>SPA</title>" });
    });
    await page.goto("/discover?qa=1#section", { waitUntil: "commit" });
    await expect(page.locator(".runtime-update")).toBeVisible();
    await expect(page.locator("#app [role=alert]")).toContainText(/页面资源加载失败|This page couldn’t load/);
    await expect(page.locator("#boot")).toHaveCount(0);
    expect(refreshes).toBe(0);
    expect(preloads).toBeGreaterThanOrEqual(1);
    expect(navigations).toBe(1);
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: /重新加载|Reload/ }).click();
    await expect(page.locator("main.discover h1")).toBeVisible();
    await expect(page).toHaveURL(/\/discover\?qa=1#section$/u);
    expect(navigations).toBe(2);
  });
}

test("已登录冷启动在 App 分包返回前读取工作区，挂载后不重复请求", async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("oidc.access_token", "fixture");
    sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 3600));
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let lists = 0;
  await page.route("**/assets/App-*.js", async (route) => {
    await gate;
    await route.continue();
  });
  await page.route("**/api/session/workspaces", (route) => {
    lists++;
    return route.fulfill({ json: { workspaces: [], canCreate: false } });
  });
  try {
    await page.goto("/w/alpha", { waitUntil: "commit" });
    await expect.poll(() => lists).toBe(1);
  } finally {
    release();
  }
  await expect(page.locator("main.no-workspace")).toBeVisible();
  expect(lists).toBe(1);
});

test("在入口和样式前预载，登录页只预载认证客户端、不预载工作区客户端", async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 3600));
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/assets\/main-[\w-]+\.(?:js|css)$/u, async (route) => {
    await gate;
    await route.continue().catch(() => undefined);
  });
  const hints = page.locator('link[rel="modulepreload"]');
  try {
    await page.goto("/w/alpha/wb/test", { waitUntil: "commit" });
    for (const chunk of ["auth", "route", "api", "App"]) {
      // "api-url" may become a separate dependency; count only the requested hashed file.
      const file = new RegExp(`^/assets/${chunk}-[\\w-]{8}\\.js$`, "u");
      await expect.poll(() => hints.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")))
        .then(hrefs => hrefs.filter(value => value && file.test(value)).length)).toBe(1);
    }
    await expect(hints.and(page.locator('[href*="EditorScreen-"], [href*="WorkspaceScreen-"]'))).toHaveCount(0);
    await page.goto(path, { waitUntil: "commit" });
    await expect(page.locator("#boot")).toHaveCount(1);
    await expect(hints.and(page.locator('[href^="/assets/api-"], [href^="/assets/App-"]'))).toHaveCount(0);
    await expect(hints.and(page.locator('[href^="/assets/auth-"]'))).toHaveCount(1);
  } finally {
    release();
  }
});

test("匿名入口只预载本次构建的登录视图，不执行、不改变回调与会话判定", async ({ page }) => {
  // 阻塞应用入口。此时可见的提示只来自 document；不可能是挂载后动态导入的副作用。
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(entry, async route => {
    await gate;
    await route.continue().catch(() => undefined);
  });
  const runtimeCalls: string[] = [];
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.hostname !== "127.0.0.1" || url.pathname.startsWith("/api/")) runtimeCalls.push(url.pathname);
  });
  try {
    for (const [url, expectedView] of [
      ["/", true], ["/auth/login", true], ["/auth/callback", false],
      ["/auth/login?signedOut=1", false], ["/auth/login?switchAccount=1", false],
    ] as const) {
      await page.goto(url, { waitUntil: "commit" });
      await expect.poll(() => page.locator('link[rel="modulepreload"][href^="/assets/auth-"]').count()).toBe(1);
      await expect(page.locator('link[rel="modulepreload"][href^="/assets/login-"]:not([href^="/assets/login-loop-"])')).toHaveCount(expectedView ? 1 : 0);
      await expect(page.locator('link[rel="preload"][as="style"][href^="/assets/login-"]')).toHaveCount(expectedView ? 1 : 0);
      await expect(page.locator('link[rel="modulepreload"][href*="WorkspaceScreen-"],link[rel="modulepreload"][href*="EditorScreen-"]')).toHaveCount(0);
    }
    // 已登录的根路由仍按原工作区逻辑，不为它下载登录表单。
    await page.evaluate(() => sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 60)));
    await page.goto("/", { waitUntil: "commit" });
    await expect.poll(() => page.locator('link[rel="modulepreload"][href^="/assets/App-"]').count()).toBe(1);
    await expect(page.locator('link[rel="modulepreload"][href^="/assets/login-"]:not([href^="/assets/login-loop-"])')).toHaveCount(0);
    expect(runtimeCalls).toEqual([]);
  } finally { release(); }
});

test("冷启动不能用预期工作区路由或本地会话绕过名单结果", async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("oidc.access_token", "fixture");
    sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 3600));
  });
  let resolveList!: () => void;
  const pending = new Promise<void>(resolve => { resolveList = resolve; });
  let dataSockets = 0;
  let scopeExchanges = 0;
  page.on("websocket", () => { dataSockets++; });
  await page.route("**/api/session/workspaces", async route => {
    await pending;
    return route.fulfill({ json: {
      workspaces: [{ slug: "available", dbName: "ws_available", name: "Available", role: "admin" }],
      canCreate: false,
    } });
  });
  await page.route("**/api/session/switch-workspace", route => {
    scopeExchanges++;
    return route.fulfill({ status: 403, json: {} });
  });
  try {
    await page.goto("/w/not-authorized/wb/test", { waitUntil: "commit" });
    await expect(page.locator("main.loading")).toBeVisible();
    await expect(page.locator(".editor-shell,.workspace-shell,revo-grid")).toHaveCount(0);
  } finally { resolveList(); }
  await expect(page.locator("main.loading")).toContainText(/无权访问|access to this workspace/iu);
  await expect(page.locator(".editor-shell,.workspace-shell,revo-grid")).toHaveCount(0);
  expect(scopeExchanges).toBe(0);
  expect(dataSockets).toBe(0);
});

for (const [status, language] of [[502, "zh"], [503, "en"]] as const) {
  test(`API ${status} for 20s: stay signed in, recover bootstrap and preserve edits`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "mp_lang", value: language, url: baseURL! }]);
    await page.clock.install();
    await page.addInitScript(() => {
      sessionStorage.setItem("oidc.access_token", "fixture");
      sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 3600));
    });
    let offline = true;
    let writes = 0;
    let probes = 0;
    let loads = 0;
    page.on("framenavigated", frame => { if (frame === page.mainFrame()) loads++; });
    await page.route("**/api/**", route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === "/api/health") probes++;
      if (req.method() === "POST" && path === "/api/example") writes++;
      if (offline) return route.fulfill({ status, body: "Bad Gateway" });
      return route.fulfill({ json: path === "/api/health" ? { status: "ok", surrealdb: "up" } :
        path === "/api/session/workspaces" ? { workspaces: [], canCreate: true } : path === "/api/pro-trial/accounts" ? [{ key: "example", name: "Example" }] :
        path === "/api/pro-trial/preview" ? {
          revision: "1", researchRate: 1, startedAt: "2026-12-14T00:00:00Z", endsAt: "2026-12-21T00:00:00Z",
          allowance: 100, collections: [], capacity: [], reminderHours: [], excludes: [], expiry: "", fixture: true,
        } : {} });
    });
    const path = "/w/alpha/wb/test?view=grid#row";
    await page.goto(path);
    const banner = page.locator(".service-outage");
    const text = language === "zh" ? "服务暂时不可用，正在重试…" : "Service temporarily unavailable. Retrying…";
    async function recover() {
      await expect(banner).toHaveText(text);
      await expect(banner).toBeVisible();
      await page.clock.fastForward(19_999);
      await expect(banner).toBeVisible();
      await expect(page).toHaveURL(path);
      await page.clock.fastForward(1);
      offline = false;
      await page.clock.fastForward(15_000);
      await expect(banner).toHaveCount(0);
      expect(await page.evaluate(() => sessionStorage.getItem("oidc.access_token"))).toBe("fixture");
    }
    await recover();
    await page.locator("main.no-workspace button").first().click();
    const draft = page.getByPlaceholder("litigation");
    await draft.fill("draft-not-submitted");
    offline = true;
    const codes = await page.evaluate(() => Promise.all(["GET", "POST"].map(async method =>
      (await fetch("/api/example", { method })).status)));
    expect(codes).toEqual([status, status]);
    await expect(draft).toHaveValue("draft-not-submitted");
    await recover();
    await expect(draft).toHaveValue("draft-not-submitted");
    expect(writes).toBe(1);
    expect(loads).toBe(1);
    expect(probes).toBeGreaterThanOrEqual(2);
  });
}

test("connection refusal shares one recovery loop, ignoring aborts and non-API failures", async ({ page }) => {
  await page.clock.install();
  let checks = 0;
  await page.route("**/api/health", r => {
    checks++;
    if (checks === 1) return r.fulfill({ body: "<html>SPA</html>" });
    if (checks === 2) return r.fulfill({ json: { status: "degraded", surrealdb: "down" } });
    return r.fulfill({ json: { status: "ok", surrealdb: "up" } });
  });
  await page.route("**/api/unreachable", r => r.abort("connectionrefused"));
  await page.route("**/other", r => r.fulfill({ status: 502 }));
  await page.goto("/form");
  await expect(page.locator(".placeholder")).toBeVisible();
  const banner = page.locator(".service-outage");
  await page.evaluate(async () => {
    await fetch("/other");
    await fetch("/api/unreachable", { signal: AbortSignal.abort() }).catch(() => {});
  });
  await expect(banner).toHaveCount(0);
  await page.evaluate(() => Promise.allSettled([fetch("/api/unreachable"), fetch("/api/unreachable")]));
  await expect(banner).toBeVisible();
  await page.clock.fastForward(1000);
  await expect.poll(() => checks).toBe(1);
  await expect(banner).toBeVisible();
  await page.clock.fastForward(3000);
  await expect.poll(() => checks).toBe(2);
  await expect(banner).toBeVisible();
  await page.clock.fastForward(5000);
  await expect(banner).toHaveCount(0);
  expect(checks).toBe(3);
});

test("旧页五分钟检测新发布，保留编辑直到确认刷新", async ({ page }) => {
  await page.clock.install();
  let sha = "a".repeat(40);
  let requests = 0;
  let loads = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) loads++; });
  await page.route("**/runtime-version.json", route => {
    requests++;
    return route.fulfill({ json: { sha } });
  });
  await page.goto("/auth/login?signedOut=1&lang=zh");
  await expect(page.locator("#app h1")).toBeVisible();
  const banner = page.locator(".runtime-update");
  await expect(banner).toHaveCount(0);
  expect(requests).toBe(1);
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "draft";
    document.body.append(input);
    input.focus();
    input.value = "未保存";
  });
  sha = "b".repeat(40);
  await page.clock.fastForward(300_000);
  await expect(banner).toContainText("有新版本，刷新后生效");
  expect(requests).toBe(2);
  await expect(page.locator("#draft")).toBeFocused();
  page.once("dialog", dialog => dialog.dismiss());
  await banner.getByRole("button").click();
  await expect(page.locator("#draft")).toHaveValue("未保存");
  await page.clock.fastForward(300_000);
  expect(requests).toBe(2);
  expect(loads).toBe(1);
  page.once("dialog", dialog => dialog.accept());
  await banner.getByRole("button").click();
  await expect.poll(() => loads).toBe(2);
});

test("OAuth 短暂故障显示中文重试和状态页，不呈现上游详情、不换票", async ({ page }) => {
  let tokenRequests = 0;
  await page.route("**/api/auth/token", route => {
    tokenRequests++;
    return route.fulfill({ status: 503 });
  });
  await page.goto("/auth/callback?lang=zh&error=temporarily_unavailable&error_description=SYNTHETIC_PRIVATE_ERROR");
  await expect(page.getByText("暂时无法完成登录。请稍后点击重试，或查看服务状态。")).toBeVisible();
  const retry = page.getByRole("link", { name: "返回登录" });
  await expect(retry).toHaveAttribute("href", "/auth/login");
  await expect(retry).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(page.getByRole("link", { name: "查看服务状态" })).toHaveAttribute("rel", "noopener noreferrer");
  await expect(page.getByText("SYNTHETIC_PRIVATE_ERROR")).toHaveCount(0);
  expect(tokenRequests).toBe(0);
});

test("空错误描述不应卡在登录中；英文重试不自动重放回调", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/auth/token", route => {
    requests.push(route.request().method());
    return route.abort();
  });
  await page.goto("/auth/callback?lang=en&error=server_error&error_description=");
  await expect(page.getByText("Sign-in is temporarily unavailable. Try again in a moment or check service status.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Check service status" })).toHaveAttribute("href", "https://status.maplayer.top/");
  expect(requests).toEqual([]);
});
