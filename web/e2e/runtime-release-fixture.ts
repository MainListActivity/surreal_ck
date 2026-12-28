/** Real Vite releases served from the same isolated browser fixture origin.
 * Only release documents/static files are selected here; business API calls
 * keep the enclosing fixture's ordinary implementation. No deployment I/O.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Page, expect } from "@playwright/test";
import { testSitekey } from "./turnstile-fixture";

export const OLD_RELEASE = "1".repeat(40);
export const NEW_RELEASE = "2".repeat(40);
const webDir = resolve(fileURLToPath(new URL("../", import.meta.url)));
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

function buildRelease(scratch: string, directory: string, sha: string, marker: string, origin: string, kind: "workspace" | "claims") {
  const config = join(scratch, `vite-${marker}.mjs`);
  const base = pathToFileURL(join(webDir, kind === "claims" ? "e2e/claims-portal.vite.config.ts" : "vite.config.ts")).href;
  writeFileSync(config, `
import base from ${JSON.stringify(base)};
const rollup = base.build?.rollupOptions ?? {};
const output = Array.isArray(rollup.output) ? rollup.output[0] : rollup.output ?? {};
export default {...base, build: {...base.build, outDir: ${JSON.stringify(directory)}, emptyOutDir: true, rollupOptions: {
  ...rollup, output: {...output, banner: ${JSON.stringify("/* " + marker + " */")}},
}}};
`);
  const env = {
    ...process.env,
    SCK_RELEASE_SHA: sha,
    SCK_DEPLOYMENT_ID: sha === OLD_RELEASE ? "1-1" : "2-1",
    VITE_CONFIG_NATIVE_IGNORE_WARNING: "true",
    VITE_OIDC_ISSUER: origin + "/idp",
    VITE_OIDC_AUDIENCE: kind === "workspace" ? "isolated-startup" : "claims-browser-fixture",
    VITE_OIDC_CLIENT_ID: kind === "workspace" ? "isolated-startup" : "claims-browser-fixture",
    VITE_OIDC_REDIRECT_URI: origin + "/auth/callback",
    VITE_SURREAL_URL: kind === "workspace" ? "ws://127.0.0.1:18818/rpc" : "ws://127.0.0.1:18763/rpc",
    VITE_API_BASE_URL: "",
    ...(kind === "claims" ? { VITE_TURNSTILE_SITEKEY: testSitekey } : {}),
  };
  execFileSync(join(webDir, "node_modules/.bin/vite"), ["build", "--config", config], { cwd: webDir, env, stdio: "pipe", timeout: 120_000 });
  expect(JSON.parse(readFileSync(join(directory, "runtime-version.json"), "utf8")).sha).toBe(sha);
}

type RetainModule = {
  seedCurrentBuild: (target: string, now?: number) => Map<string, number>;
  writeArchive: (target: string, archiveDir: string, timestamps: Map<string, number>, now?: number) => number;
  mergeAssets: (directory: string, target: string, options?: { now?: number; timestamps?: Map<string, number> }) => { added: number; expired: number; evictedByCap: number; hasManifest: boolean };
};

export async function buildRuntimeReleases(origin: string, kind: "workspace" | "claims") {
  expect(new URL(origin).hostname).toBe("127.0.0.1");
  const scratch = mkdtempSync(join(tmpdir(), "sck-release-witness-"));
  const old = join(scratch, "old"), next = join(scratch, "next"), retained = join(scratch, "retained");
  try {
    buildRelease(scratch, old, OLD_RELEASE, "fixture-release-one", origin, kind);
    buildRelease(scratch, next, NEW_RELEASE, "fixture-release-two", origin, kind);
    cpSync(next, retained, { recursive: true });
    const archive = join(scratch, "archive");
    const retain = (await import(pathToFileURL(resolve(webDir, "../scripts/ci/retain-pages-assets.mjs")).href)) as RetainModule;
    const now = Date.now();
    const oldAssets = join(old, "assets"), nextAssets = join(next, "assets"), retainedAssets = join(retained, "assets");
    retain.writeArchive(oldAssets, archive, retain.seedCurrentBuild(oldAssets, now - 60000), now - 60000);
    const merged = retain.mergeAssets(archive, retainedAssets, { now, timestamps: retain.seedCurrentBuild(retainedAssets, now) });
    expect(merged.added).toBeGreaterThan(0);
    expect(merged.hasManifest).toBe(true);
    const uniqueOld = readdirSync(oldAssets).find(name => name.endsWith(".js") && !existsSync(join(nextAssets, name)));
    expect(uniqueOld).toBeTruthy();
    expect(existsSync(join(retainedAssets, uniqueOld!))).toBe(true);

    return {
      async install(page: Page) {
        let active = old;
        let offline = false;
        const runtimeReads: Array<{ sha: string | null; at: string }> = [];
        const documents: Array<{ sha: string; at: string }> = [];
        const assetFailures: Array<{ at: string; status: number; file: string; phase: "old" | "retained" | "expired"; oldOnly: boolean }> = [];
        const assetRequests: Array<{ at: string; file: string; phase: "old" | "retained" | "expired"; status: number }> = [];
        const phase = () => active === old ? "old" as const : active === retained ? "retained" as const : "expired" as const;
        const releaseSha = () => active === old ? OLD_RELEASE : NEW_RELEASE;
        await page.route(origin + "/**", async route => {
          if (route.request().method() !== "GET") return route.fallback();
          const pathname = new URL(route.request().url()).pathname;
          const document = route.request().isNavigationRequest() && (pathname === "/" || pathname.startsWith("/w/") || pathname.startsWith("/auth/") || pathname.startsWith("/claims/"));
          const runtime = pathname === "/runtime-version.json";
          const asset = pathname.startsWith("/assets/") || pathname.startsWith("/ops/assets/");
          const relative = document ? (pathname.startsWith("/claims/") ? "claims-start.html" : "index.html") : pathname.slice(1);
          const path = resolve(active, relative);
          // Never route application API/IdP requests into the static server.
          if (!path.startsWith(active + "/")) return route.fallback();
          if (!document && !runtime && !asset && (!extname(path) || !existsSync(path) || !statSync(path).isFile())) return route.fallback();
          if (offline) {
            if (runtime) runtimeReads.push({ sha: null, at: new Date().toISOString() });
            return route.abort("internetdisconnected");
          }
          if (runtime) runtimeReads.push({ sha: releaseSha(), at: new Date().toISOString() });
          if (document) documents.push({ sha: releaseSha(), at: new Date().toISOString() });
          if (!existsSync(path) || !statSync(path).isFile()) {
            if (asset) {
              const file = relative.split("/").at(-1)!;
              const oldOnly = existsSync(join(old, relative)) && !existsSync(join(next, relative));
              assetFailures.push({ at: new Date().toISOString(), status: 404, file, phase: phase(), oldOnly });
              assetRequests.push({ at: new Date().toISOString(), status: 404, file, phase: phase() });
            }
            return route.fulfill({ status: 404, headers: { "cache-control": "no-store" }, contentType: "text/plain", body: "Not found" });
          }
          if (asset) assetRequests.push({ at: new Date().toISOString(), status: 200, file: relative.split("/").at(-1)!, phase: phase() });
          return route.fulfill({ status: 200, contentType: mime[extname(path)] ?? "application/octet-stream", headers: {
            "cache-control": asset ? "public, max-age=31536000, immutable" : "no-store",
          }, body: readFileSync(path) });
        });
        return {
          publish(options: { keepOldAssets?: boolean } = {}) { active = options.keepOldAssets === false ? next : retained; },
          setOffline(value: boolean) { offline = value; },
          runtimeReads, documents, assetFailures, assetRequests,
          oldOnlyAssets: readdirSync(oldAssets).filter(name => !existsSync(join(nextAssets, name))),
        };
      },
      cleanup() { rmSync(scratch, { recursive: true, force: true }); },
    };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

export type RuntimeReleases = Awaited<ReturnType<typeof buildRuntimeReleases>>;
export type RuntimeReleasePage = Awaited<ReturnType<RuntimeReleases["install"]>>;

export async function detectPublishedRelease(page: Page, release: RuntimeReleasePage, advanceMs = 301_000) {
  // Advance the already installed Chromium clock by the normal five-minute
  // polling interval. The actual app performs the check, if it has one.
  // No notification event or dirty marker is injected.
  await page.clock.fastForward(advanceMs);
  let naturalCheck = false;
  try {
    await expect.poll(() => release.runtimeReads.some(read => read.sha === NEW_RELEASE), { timeout: 5000 }).toBe(true);
    naturalCheck = true;
  } catch {
    // Absence of a version check in a genuine mounted screen is an observation,
    // not setup success. Prove the switched manifest is reachable separately.
  }
  const banner = page.locator(".runtime-update");
  if (naturalCheck) {
    try { await banner.waitFor({ state: "visible", timeout: 10000 }); } catch { /* record missing prompt */ }
  }
  const notice = await banner.isVisible() ? (await banner.innerText()).trim() : null;
  const naturalReads = [...release.runtimeReads];
  // This explicit read occurs only after the natural-detection observation.
  // It verifies release serving, never counts as automatic detection.
  const manifest = await page.evaluate(async () => {
    const result = await fetch("/runtime-version.json", { cache: "no-store" });
    return { status: result.status, sha: (await result.json()).sha };
  });
  expect(manifest).toEqual({ status: 200, sha: NEW_RELEASE });
  return { notice, naturalCheck, naturalReads };
}

export async function chooseReleaseRefresh(page: Page, accept: boolean) {
  const dialogs: Array<{ type: string; text: string }> = [];
  const onDialog = async (dialog: import("@playwright/test").Dialog) => {
    dialogs.push({ type: dialog.type(), text: dialog.message() });
    if (accept && dialog.type() !== "alert") await dialog.accept();
    else await dialog.dismiss();
  };
  page.on("dialog", onDialog);
  try {
    await page.locator(".runtime-update button").click({ timeout: 5000 });
    if (accept && dialogs.some(d => d.type === "confirm" || d.type === "beforeunload")) {
      // Keep the ordinary beforeunload handler attached until the new
      // document actually arrives (or the browser deliberately stays put).
      try {
        await expect(page.locator("html")).toHaveAttribute("data-build-sha", NEW_RELEASE, { timeout: 15000 });
      } catch { /* observed refusal or failed reload, assessed by the caller */ }
    }
  } finally { page.off("dialog", onDialog); }
  return dialogs;
}
