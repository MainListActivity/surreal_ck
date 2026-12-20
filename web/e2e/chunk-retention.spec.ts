import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
type RetainModule = {
  seedCurrentBuild: (target: string, now?: number) => Map<string, number>;
  writeArchive: (target: string, archiveDir: string, timestamps: Map<string, number>, now?: number) => number;
  mergeAssets: (directory: string, target: string, options?: { now?: number; timestamps?: Map<string, number> }) => { added: number; expired: number; evictedByCap: number; hasManifest: boolean };
};

const webDir = resolve(fileURLToPath(new URL("../", import.meta.url)));
const SHA_V1 = "1".repeat(40);
const SHA_V2 = "2".repeat(40);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function buildRelease(outDir: string, sha: string, deploymentId: string, marker: string, scratch: string) {
  const cfgPath = join(scratch, `vite-${deploymentId}.mjs`);
  const baseCfgUrl = pathToFileURL(join(webDir, "vite.config.ts")).href;
  writeFileSync(cfgPath, `
import base from ${JSON.stringify(baseCfgUrl)};
const origRollup = base.build?.rollupOptions ?? {};
const origOutput = Array.isArray(origRollup.output) ? origRollup.output[0] : (origRollup.output ?? {});
export default {
  ...base,
  build: {
    ...base.build,
    outDir: ${JSON.stringify(outDir)},
    emptyOutDir: true,
    rollupOptions: {
      ...origRollup,
      output: {
        ...origOutput,
        banner: ${JSON.stringify(`/* ${marker} */`)},
      },
    },
  },
};
`);
  execFileSync(join(webDir, "node_modules/.bin/vite"), ["build", "--config", cfgPath], {
    cwd: webDir,
    env: {
      ...process.env,
      SCK_RELEASE_SHA: sha,
      SCK_DEPLOYMENT_ID: deploymentId,
      VITE_CONFIG_NATIVE_IGNORE_WARNING: "true",
    },
    stdio: "pipe",
  });
}

function findChunk(assetsDir: string, prefix: string): string {
  const match = readdirSync(assetsDir).find(name => name.startsWith(prefix) && name.endsWith(".js"));
  if (!match) throw new Error(`Missing chunk with prefix ${prefix} in ${assetsDir}`);
  return match;
}

function createPagesLikeServer(initialDir: string) {
  let activeDir = initialDir;
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const isAssetPath = pathname.startsWith("/assets/") || pathname.startsWith("/ops/assets/");
    const candidate = join(activeDir, pathname === "/" ? "index.html" : pathname);

    if (existsSync(candidate) && !candidate.endsWith("/")) {
      const ext = extname(candidate);
      const cacheControl = pathname === "/runtime-version.json"
        ? "no-store"
        : isAssetPath && !pathname.endsWith("/404.html")
          ? "public, max-age=31536000, immutable"
          : "no-store";
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": cacheControl });
      res.end(readFileSync(candidate));
      return;
    }

    // Cloudflare Pages subdirectory 404 rule: missing /assets/* returns 404 + no-store, never SPA index.html.
    if (isAssetPath) {
      const notFound = join(activeDir, "assets/404.html");
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(existsSync(notFound) ? readFileSync(notFound) : "Not found");
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(readFileSync(join(activeDir, "index.html")));
  });

  return {
    server,
    setDir(next: string) { activeDir = next; },
    async listen(): Promise<string> {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Server failed to bind");
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

let scratch = "";
let distV1 = "";
let distV2Retained = "";
let distV2Expired = "";
let discoverChunkV1 = "";
let discoverChunkV2 = "";
let baseURL = "";
let srv: ReturnType<typeof createPagesLikeServer>;

test.describe.serial("真实双构建：旧页面 72 小时分包保留、404 防缓存与未保存安全刷新", () => {
  test.beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "sck-two-build-"));
    distV1 = join(scratch, "dist-v1");
    distV2Expired = join(scratch, "dist-v2-expired");
    distV2Retained = join(scratch, "dist-v2-retained");
    const archiveV1 = join(scratch, "archive-v1");

    buildRelease(distV1, SHA_V1, "1001-1", "release-v1", scratch);
    buildRelease(distV2Expired, SHA_V2, "1002-1", "release-v2", scratch);
    cpSync(distV2Expired, distV2Retained, { recursive: true });

    discoverChunkV1 = findChunk(join(distV1, "assets"), "DiscoverScreen-");
    discoverChunkV2 = findChunk(join(distV2Expired, "assets"), "DiscoverScreen-");
    expect(discoverChunkV1).not.toBe(discoverChunkV2);

    const now = Date.now();
    const retainMod = (await import(pathToFileURL(resolve(webDir, "../scripts/ci/retain-pages-assets.mjs")).href)) as RetainModule;
    const { mergeAssets, seedCurrentBuild, writeArchive } = retainMod;
    const tsV1 = seedCurrentBuild(join(distV1, "assets"), now - 60_000);
    writeArchive(join(distV1, "assets"), archiveV1, tsV1, now - 60_000);
    const merged = mergeAssets(archiveV1, join(distV2Retained, "assets"), { now, timestamps: seedCurrentBuild(join(distV2Retained, "assets"), now) });
    expect(merged.added).toBeGreaterThan(0);
    expect(merged.hasManifest).toBe(true);
    expect(existsSync(join(distV2Retained, "assets", discoverChunkV1))).toBe(true);
    expect(existsSync(join(distV2Retained, "assets", discoverChunkV2))).toBe(true);

    srv = createPagesLikeServer(distV1);
    baseURL = await srv.listen();
  });

  test.afterAll(async () => {
    await srv?.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  test("打开旧版页面 -> 发布新版 -> 点击尚未加载的功能，应正常打开且不刷新", async ({ page }) => {
    srv.setDir(distV1);
    let documentLoads = 0;
    const discoverRequests: { url: string; status: number }[] = [];
    page.on("load", () => { documentLoads++; });
    page.on("response", res => {
      if (res.url().includes("DiscoverScreen-")) discoverRequests.push({ url: res.url(), status: res.status() });
    });

    await page.addInitScript(() => {
      sessionStorage.setItem("oidc.access_token", "fixture");
      sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 3600));
    });
    await page.route("**/api/rum/error", route => route.fulfill({ status: 204 }));
    await page.route("**/api/session/workspaces", route => route.fulfill({ json: { workspaces: [], canCreate: false } }));
    await page.route("**/api/discover/**", route => route.fulfill({
      json: { overview: { total: 0, items: [] }, categories: [], items: [] },
    }));

    await page.goto(`${baseURL}/w/alpha`);
    await expect(page.locator("main.no-workspace")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.buildSha)).toBe(SHA_V1);
    expect(discoverRequests).toHaveLength(0);

    // 切换到新版构建（已通过 retain-pages-assets.mjs 保留旧版分包）
    srv.setDir(distV2Retained);

    // 在仍开着的旧版页面里切到尚未加载的 /discover 功能
    await page.evaluate(() => {
      window.history.pushState(null, "", "/discover");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await expect(page.locator("main.discover h1")).toBeVisible();
    expect(discoverRequests.some(r => r.url.endsWith(`/assets/${discoverChunkV1}`) && r.status === 200)).toBe(true);
    expect(documentLoads).toBe(1);
    await expect(page.locator(".runtime-update")).toHaveCount(0);
  });

  test("缺失分包必须返回 404，不返回 SPA 网页内容，也不得长期缓存", async ({ request }) => {
    srv.setDir(distV2Retained);
    const res = await request.get(`${baseURL}/assets/nonexistent-chunk-00000000.js`);
    expect(res.status()).toBe(404);
    const body = await res.text();
    expect(body).not.toContain('id="app"');
    const cc = (res.headers()["cache-control"] ?? "").toLowerCase();
    expect(cc).toContain("no-store");
    expect(cc).not.toContain("immutable");
    expect(cc).not.toContain("31536000");
  });

  test("旧分包确实过期取不到时提示刷新；有未保存内容先提醒且绝不直接刷新", async ({ page }) => {
    srv.setDir(distV1);
    let documentLoads = 0;
    const chunkStatuses: number[] = [];
    page.on("load", () => { documentLoads++; });
    page.on("response", res => {
      if (res.url().endsWith(`/assets/${discoverChunkV1}`)) chunkStatuses.push(res.status());
    });

    await page.addInitScript(() => {
      sessionStorage.setItem("oidc.access_token", "fixture");
      sessionStorage.setItem("oidc.exp", String(Math.floor(Date.now() / 1000) + 3600));
    });
    await page.route("**/api/rum/error", route => route.fulfill({ status: 204 }));
    await page.route("**/api/session/workspaces", route => route.fulfill({ json: { workspaces: [], canCreate: false } }));
    await page.route("**/api/discover/**", route => route.fulfill({
      json: { overview: { total: 0, items: [] }, categories: [], items: [] },
    }));

    await page.goto(`${baseURL}/w/alpha`);
    await expect(page.locator("main.no-workspace")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.buildSha)).toBe(SHA_V1);

    // 模拟当前页面存在未保存草稿
    await page.evaluate(() => {
      const marker = document.createElement("div");
      marker.dataset.unsaved = "true";
      document.body.append(marker);
    });

    // 切换到不含旧分包的新版（模拟超过 72 小时已过期）
    srv.setDir(distV2Expired);

    await page.evaluate(() => {
      window.history.pushState(null, "", "/discover");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await expect(page.locator(".runtime-update")).toBeVisible();
    await expect(page.locator(".runtime-update")).toContainText(/请刷新重试|Refresh to retry/iu);
    expect(chunkStatuses).toContain(404);
    expect(documentLoads).toBe(1);

    // 点击刷新但取消确认：不得刷新，仍停留在旧页面
    const dialogMessages: string[] = [];
    page.once("dialog", dialog => {
      dialogMessages.push(dialog.message());
      void dialog.dismiss();
    });
    await page.locator(".runtime-update button").click();
    expect(dialogMessages[0]).toMatch(/未保存|unsaved/iu);
    expect(documentLoads).toBe(1);
    expect(await page.evaluate(() => document.documentElement.dataset.buildSha)).toBe(SHA_V1);

    // 用户确认后才刷新到新版，功能正常打开
    page.once("dialog", dialog => void dialog.accept());
    await page.locator(".runtime-update button").click();
    await expect(page.locator("main.discover h1")).toBeVisible();
    expect(documentLoads).toBe(2);
    expect(await page.evaluate(() => document.documentElement.dataset.buildSha)).toBe(SHA_V2);
  });
});
