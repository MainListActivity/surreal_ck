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
  test(`挂载后路由 ${asset === "js" ? "JS 返回 Pages 的 200 HTML" : "CSS 预加载中断"}，重载一次后可手动恢复`, async ({ page }) => {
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
      if (navigations > 2) return route.continue();
      if (asset === "css") return route.abort("connectionclosed");
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>SPA</title>" });
    });
    await page.goto("/discover?qa=1#section", { waitUntil: "commit" });
    await expect.poll(() => navigations).toBe(2);
    await expect(page.locator("#app [role=alert]")).toContainText(/页面资源加载失败|This page couldn’t load/);
    await expect(page.locator("#boot")).toHaveCount(0);
    expect(refreshes).toBe(1);
    expect(preloads).toBeGreaterThanOrEqual(2);
    await page.getByRole("button", { name: /重新加载|Reload/ }).click();
    await expect(page.locator("main.discover h1")).toBeVisible();
    await expect(page).toHaveURL(/\/discover\?qa=1#section$/u);
    expect(navigations).toBe(3);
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
  const screens: string[] = [];
  page.on("request", (request) => {
    const match = /\/assets\/(WorkspaceScreen|EditorScreen)-[\w-]+\.js$/.exec(request.url());
    if (match) screens.push(match[1]!);
  });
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
    await expect.poll(() => screens).toEqual(["WorkspaceScreen"]);
  } finally {
    release();
  }
  await expect(page.locator("main.no-workspace")).toBeVisible();
  expect(lists).toBe(1);
});

test("工作区依赖在入口执行和样式表返回前预载，登录页不预载工作区客户端", async ({ page }) => {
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
    for (const chunk of ["auth", "route", "api", "App", "EditorScreen"]) {
      await expect(hints.and(page.locator(`[href^="/assets/${chunk}-"]`))).toHaveCount(1);
    }
    await expect(hints.and(page.locator('[href*="WorkspaceScreen-"]'))).toHaveCount(0);
    await page.goto(path, { waitUntil: "commit" });
    await expect(page.locator("#boot")).toHaveCount(1);
    await expect(hints.and(page.locator('[href^="/assets/api-"]'))).toHaveCount(0);
  } finally {
    release();
  }
});
