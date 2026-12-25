import { expect, test, type Browser } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CborCodec, Uuid } from "surrealdb";
import { WEB_RUNTIME_CONFIG_PLACEHOLDER } from "@surreal-ck/shared/web-runtime-config";

const sides = ["a", "b"] as const;
type Side = (typeof sides)[number];
const fixture = (side: Side) => ({
  app: `https://app-${side}.sck.test`, signal: `https://signal-${side}.sck.test`,
  issuer: `https://idp-${side}.sck.test/t/fixture`, client: `public-${side}`, audience: `fixture-${side}`,
});
const local = fileURLToPath(new URL("../", import.meta.url));
const deployer = fileURLToPath(new URL("../../deployer/", import.meta.url));
const types: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2",
};
const claimPath = "/claims/fixture/" + "a".repeat(48);
const workspace = { slug: "fixture", name: "Fixture workspace", dbName: "ws_fixture", role: "admin", lastSelectedAt: null };
const expiry = Math.floor(Date.now() / 1000) + 3600;
let root: string;
let archive: string;
let digest: string;
type VerifiedFixture = { version: 1 | 2; webDigest: string; variables: Record<string, string> };
const stages = new Map<Side, VerifiedFixture>();
const sha256 = (input: Buffer) => "sha256:" + createHash("sha256").update(input).digest("hex");
const stageRoot = (side: Side) => join(root, "stage-" + side);
const scriptHash = (text: string) => "'sha256-" + createHash("sha256").update(text).digest("base64") + "'";

// The controller is a Bun program. Keep it in its own process so the browser tests
// neither depend on Bun globals nor change Web TypeScript's runtime boundary.
function fixtureRelease(side: Side, version: 1 | 2, webDigest: string): VerifiedFixture {
  const program = `
    import { createHash, generateKeyPairSync, sign } from "node:crypto";
    import { imageNames, verifyRelease } from "./src/bundle";
    import { privateWebRuntimeVariables } from "./src/web-runtime-config";
    const { target, version, webDigest } = JSON.parse(process.env.SCK_PRIVATE_FIXTURE);
    const sha256 = input => "sha256:" + createHash("sha256").update(input).digest("hex");
    const dbRepo = "ghcr.io/mainlistactivity/surrealdb-native-quota"; // synthetic metadata; never fetched
    const images = Object.fromEntries(imageNames.map(name => {
      const config = { digest: sha256("synthetic image " + name) };
      const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, config, layers: [] }));
      return [name, { repository: name === "surrealdb" ? dbRepo : "registry.invalid/fixtures/" + name,
        manifest: manifest.toString("base64url"), manifestDigest: sha256(manifest), configDigest: config.digest }];
    }));
    const index = Buffer.from(JSON.stringify({ manifests: [{
      digest: images.surrealdb.manifestDigest, platform: { os: "linux", architecture: "amd64" },
    }] }));
    const payload = Buffer.from(JSON.stringify({
      version, architecture: "amd64", appDomain: new URL(target.app).hostname, signalDomain: new URL(target.signal).hostname,
      oidc: { issuer: target.issuer, audience: target.audience, clientId: target.client, caPem: "fixture not for browsers" },
      licensePublicKey: "synthetic verification key fixture", webDigest, images,
      surrealdb: { index: index.toString("base64url"), receipt: { stage: "production", candidate: {
        release: "synthetic", digest: sha256(index), reference: dbRepo + "@" + sha256(index),
      } } },
    }));
    const key = generateKeyPairSync("ed25519");
    const envelope = { payload: payload.toString("base64url"), signature: sign(null, payload, key.privateKey).toString("base64url") };
    const release = verifyRelease(envelope, key.publicKey.export({ type: "spki", format: "pem" }).toString());
    console.log(JSON.stringify({ version: release.version, webDigest: release.webDigest, variables: privateWebRuntimeVariables(release) }));
  `;
  return JSON.parse(execFileSync("bun", ["--no-env-file", "-e", program], {
    cwd: deployer, encoding: "utf8",
    env: { ...process.env, SCK_PRIVATE_FIXTURE: JSON.stringify({ target: fixture(side), version, webDigest }) },
  })) as VerifiedFixture;
}

function token(side: Side) {
  const f = fixture(side);
  return [{ alg: "RS256", typ: "JWT" }, {
    exp: expiry, sub: "fixture-subject", iss: f.issuer, aud: f.audience,
    name: "Fixture administrator", email_verified: true, ns: "main", db: workspace.dbName, ac: "admin", RL: ["Owner"],
  }, "offline-fixture-signature"].map(p => Buffer.from(JSON.stringify(p)).toString("base64url")).join(".");
}

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sck-self-host-web-browser-"));
  const dist = join(root, "neutral");
  execFileSync("pnpm", ["exec", "vite", "build", "--outDir", dist], {
    cwd: local, env: { ...process.env, SCK_WEB_DELIVERY_TEMPLATE: "1", SCK_DEPLOYMENT_ID: "" }, stdio: "pipe",
    timeout: 90_000,
  });
  archive = join(root, "web.tar.gz");
  execFileSync("tar", ["-C", dist, "-czf", archive, "."]);
  digest = sha256(await readFile(archive));
  const program = await readFile(new URL("../../deployer/scripts/stack-common.sh", import.meta.url), "utf8");
  for (const side of sides) {
    const release = fixtureRelease(side, 2, digest);
    stages.set(side, release);
    await mkdir(stageRoot(side));
    execFileSync("bash", ["-euo", "pipefail", "-s"], {
      env: { ...process.env, ...release.variables, tls_mode: "public", artifact_dir: root,
        web_digest: release.webDigest, stage: stageRoot(side) },
      input: [program, 'check_file "$artifact_dir/web.tar.gz" "$web_digest" && unpack_web "$stage" && prepare_web_documents "$stage"'].join("\n"),
    });
  }
});

test.afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

function csp(html: string, side: Side) {
  const f = fixture(side);
  const executable = [...html.matchAll(/<script\b([^>]*)>([^]*?)<\/script>/giu)]
    .filter(([, attr]) => !/\bsrc\s*=|\btype\s*=\s*["']application\/json/iu.test(attr ?? ""))
    .map(([, , body]) => scriptHash(body ?? ""));
  const attributes = [...html.matchAll(/\bon[a-z]+=(["'])([^]*?)\1/giu)].map(([, , body]) => scriptHash(body ?? ""));
  return [
    "default-src 'self'", `script-src 'self' ${executable.join(" ")}`,
    attributes.length ? `script-src-attr 'unsafe-hashes' ${attributes.join(" ")}` : "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    `connect-src 'self' ${f.app.replace(/^https:/u, "wss:")} ${new URL(f.issuer).origin} ${f.signal}`,
    "frame-ancestors 'self'", "object-src 'none'",
  ].join("; ");
}

async function open(browser: Browser, side: Side, { authenticated = false, invalid = false, javascript = true } = {}) {
  const f = fixture(side);
  const server = { legacy: false, blocked: [] as string[], requests: [] as string[], writes: [] as string[], sockets: [] as string[], pages: [] as string[] };
  const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block", javaScriptEnabled: javascript });
  await context.addInitScript(({ access, exp, app }) => {
    if (access && location.origin === app) {
      sessionStorage.setItem("oidc.access_token", access);
      sessionStorage.setItem("oidc.exp", String(exp));
    }
    const violations: string[] = [];
    Object.assign(window, { privateCspViolations: violations });
    window.addEventListener("securitypolicyviolation", e => violations.push(e.effectiveDirective + ":" + e.blockedURI));
  }, { access: authenticated ? token(side) : "", exp: expiry, app: f.app });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(f.issuer).origin && url.pathname === new URL(f.issuer + "/authorize").pathname) {
      server.requests.push(url.href);
      return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Fixture IdP</h1>" });
    }
    if (url.origin !== f.app) {
      server.blocked.push(url.href);
      return route.abort();
    }
    if (url.pathname.startsWith("/api/")) {
      server.requests.push(url.href);
      const path = url.pathname;
      if (route.request().method() === "POST") server.writes.push(path);
      const ticket = { accessToken: token(side), expiresIn: 3600 };
      if (path.startsWith("/api/rum")) return route.fulfill({ status: 204 });
      if (path === "/api/health") return route.fulfill({ json: { status: "ok", surrealdb: "up" } });
      if (path === "/api/session/workspaces") return route.fulfill({ json: { workspaces: [workspace], canCreate: false } });
      if (path === "/api/session/startup-workspace") return route.fulfill({ json: { kind: "selected", target: workspace, ticket } });
      if (path === "/api/session/switch-workspace") return route.fulfill({ json: ticket });
      if (path === "/api/session/workspace-membership") return route.fulfill({ json: { state: "admin" } });
      if (path === "/api/discover/overview") return route.fulfill({ json: { aggregates: { totalItems: 0, kinds: [], jurisdictions: [], collections: [], latestPublishedOn: null }, examples: [] } });
      if (path === "/api/discover/evaluate") return route.fulfill({ json: {
        scope: { kinds: ["legislation"], jurisdictions: ["CN"], collectionKeys: ["fixture"], matchedCount: 0, totalListed: 0 },
        matchedItems: [], examples: [], coverage: "locked", coveredCollections: [], gapCollections: ["fixture"],
        retainedNote: "Fixture", suggestion: { kind: "plan", planKey: "lawyer_pro", planName: "Fixture", purchaseAvailable: true },
      } });
      return route.fulfill({ status: 404, json: { code: "fixture_no_optional_data" } });
    }
    // Browser harness models the generated Caddy rewrites and cache policy; not a Caddy process.
    const name = /^\/claims\/[^/]+\/[^/]+\/?$/u.test(url.pathname) ? "claims-start.html"
      : /^\/auth\/embed\/?$/u.test(url.pathname) ? "auth/embed.html"
      : extname(url.pathname) ? url.pathname.slice(1) : "index.html";
    if (!/^[a-z0-9_.\/-]+$/iu.test(name) || name.split("/").some(field => field === "..")) return route.abort();
    let body: Buffer;
    try { body = await readFile(join(stageRoot(side), name)); } catch { return route.fulfill({ status: 404 }); }
    const headers: Record<string, string> = { "content-type": types[extname(name)] ?? "application/octet-stream" };
    if (!name.startsWith("assets/")) headers["cache-control"] = "no-store";
    if (name.endsWith(".html")) {
      server.pages.push(name);
      if (server.legacy) return route.fulfill({ headers, body: "<main>Restored legacy Web document</main>" });
      let html = body.toString();
      if (invalid) html = html.replace(/<script id="sck-runtime-config" type="application\/json">[^]*?<\/script>/u, WEB_RUNTIME_CONFIG_PLACEHOLDER);
      return route.fulfill({ headers: { ...headers, "content-security-policy": csp(html, side) }, body: html });
    }
    return route.fulfill({ headers, body });
  });
  const codec = new CborCodec({});
  await context.routeWebSocket(/.*/u, socket => {
    const url = new URL(socket.url());
    if (url.origin !== f.app.replace(/^https:/u, "wss:") || url.pathname !== "/rpc"
      || url.searchParams.get("live_event_ids") !== "1") {
      server.blocked.push(url.href);
      return void socket.close();
    }
    server.sockets.push(url.href);
    socket.onMessage(raw => {
      if (typeof raw === "string") return;
      const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
      const parameters = String(rpc.params?.[0] ?? "");
      const rows = /workspace_write_state/iu.test(parameters) ? [{ key: "current", hosted: false }]
        : /workspace_member/iu.test(parameters) ? [{ role: "admin", active: true, subject: "fixture-subject" }] : [];
      const result = rpc.method === "version" ? "surrealdb-4.0.1"
        : rpc.method === "live" || rpc.method === "attach" ? new Uuid("00000000-0000-4000-8000-000000000010")
        : rpc.method === "query"
          ? parameters.split(";").filter(statement => statement.trim()).map(() => ({ status: "OK", time: "0ns", result: rows }))
          : null;
      socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
    });
  });
  return { context, server, f };
}

for (const side of sides) {
  test(`signed neutral archive: isolated startup, OIDC and claim/embed deep links on tenant ${side}`, async ({ browser }) => {
    expect(stages.get(side)?.webDigest).toBe(digest);
    expect(sha256(await readFile(archive))).toBe(digest);
    const { context, server, f } = await open(browser, side);
    try {
      const page = await context.newPage();
      await page.goto(f.app + "/auth/login?signedOut=1");
      await expect(page.getByRole("button", { name: "Sign in again" })).toBeVisible();
      await expect(page.locator('a[href*="maplayer.top"]')).toHaveCount(0);
      await page.getByRole("button", { name: "Sign in again" }).click();
      await expect(page.getByRole("heading", { name: "Fixture IdP" })).toBeVisible();
      const auth = new URL(page.url());
      expect(auth.origin).toBe(new URL(f.issuer).origin);
      expect(auth.searchParams.get("client_id")).toBe(f.client);
      expect(auth.searchParams.get("redirect_uri")).toBe(f.app + "/auth/callback");
      for (const path of [claimPath, claimPath + "/"]) {
        const claim = await page.goto(f.app + path);
        expect((await claim?.allHeaders())?.["cache-control"]).toContain("no-store");
        await expect(page.locator("#app main").first()).toBeVisible();
        expect(await page.locator("#sck-runtime-config").count()).toBe(1);
        await expect(page.locator('a[href*="maplayer.top"]')).toHaveCount(0);
        expect(await page.evaluate(() => (window as Window & { privateCspViolations?: string[] }).privateCspViolations)).toEqual([]);
      }
      const authorized = () => server.requests.filter(url => url.startsWith(f.issuer + "/authorize")).length;
      const previousRequests = authorized();
      await page.goto(f.app + "/auth/embed?returnTo=%2Fdiscover", { waitUntil: "commit" });
      await expect.poll(() => server.pages.includes("auth/embed.html")).toBeTruthy();
      await expect.poll(authorized).toBeGreaterThan(previousRequests);
      await expect(page.getByRole("heading", { name: "Fixture IdP" })).toBeVisible();
      expect(server.blocked).toEqual([]);
    } finally { await context.close(); }
  });

  test(`private workspace uses only its same-origin database; contact and feedback are absent on tenant ${side}`, async ({ browser }) => {
    const { context, server, f } = await open(browser, side, { authenticated: true });
    try {
      const page = await context.newPage();
      await page.goto(f.app + "/w/fixture/home");
      await expect(page.locator(".home").first()).toBeVisible();
      await expect.poll(() => new Set(server.sockets)).toEqual(new Set([f.app.replace(/^https:/u, "wss:") + "/rpc?live_event_ids=1"]));
      await expect(page.getByRole("button", { name: /Jiji Support|吉吉客服/u })).toHaveCount(0);
      await expect(page.locator('a[href*="maplayer.top"]')).toHaveCount(0);
      await expect(page.locator('link[rel="preconnect"], link[rel="dns-prefetch"]')).toHaveCount(0);
      // Observe settled startup for one second in addition to real UI interactions below.
      await new Promise(resolve => setTimeout(resolve, 1000));
      expect(server.blocked).toEqual([]);

      await page.locator(".ai-launcher").click();
      const drawer = page.locator("aside.ai-drawer");
      await expect(drawer).toBeVisible();
      await expect(drawer.getByRole("button", { name: /^(Feedback|提意见)$/u })).toHaveCount(0);
      const feedback = drawer.locator("textarea");
      const writesBefore = [...server.writes];
      await feedback.fill("产品建议：这是隔离测试");
      await feedback.press("Enter");
      await expect(drawer.getByRole("alert")).toContainText(/Product feedback is unavailable in this deployment|此部署未开启产品反馈/u);
      expect(server.writes).toEqual(writesBefore);

      await page.goto(f.app + "/discover");
      const question = page.locator("form.ask textarea");
      await question.fill("Synthetic research question");
      await page.locator("form.ask button").click();
      await expect(page.locator(".coverage-card .suggestion")).toBeVisible();
      await expect(page.getByRole("button", { name: "Contact us", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Jiji Support" })).toHaveCount(0);
      expect(server.blocked).toEqual([]);
    } finally { await context.close(); }
  });
}

test("unknown configuration for index, claim and embed does not reach any API, database or IdP", async ({ browser }) => {
  const { context, server, f } = await open(browser, "a", { invalid: true });
  try {
    const page = await context.newPage();
    for (const path of ["/auth/login", claimPath, "/auth/embed"]) {
      await page.goto(f.app + path);
      await expect(page.locator(".sck-runtime-config-error")).toBeVisible();
    }
    expect(server.requests).toEqual([]);
    expect(server.sockets).toEqual([]);
    expect(server.blocked).toEqual([]);
  } finally { await context.close(); }
});

test("navigation with HTTP cache enabled observes a warm switch and rollback at the same URL", async ({ browser }) => {
  const current = await readFile(join(stageRoot("a"), "index.html"));
  const legacy = Buffer.from("<main>Restored legacy Web document</main>");
  let active = legacy;
  let probeRequests = 0;
  let documentRequests = 0;
  const http = createServer((request, response) => {
    if (request.url === "/cache-probe") {
      probeRequests++;
      return response.writeHead(200, { "content-type": "text/html", "cache-control": "public, max-age=600" })
        .end("<main>Cache is enabled</main>");
    }
    if (request.url === "/warm") {
      documentRequests++;
      return response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(active);
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => { http.once("error", reject); http.listen(0, "127.0.0.1", resolve); });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("fixture address missing");
  // No browser request interception here: Playwright routing would disable the HTTP cache.
  // This is a local HTTP cache fixture, not a running Caddy instance.
  const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    const origin = `http://127.0.0.1:${address.port}`;
    expect((await (await page.goto(origin + "/warm"))?.allHeaders())?.["cache-control"]).toBe("no-store");
    await expect(page.getByText("Restored legacy Web document")).toBeVisible();
    await page.goto(origin + "/cache-probe");
    active = current;
    await page.goto(origin + "/warm");
    await expect(page.locator("#sck-runtime-config")).toHaveCount(1);
    await page.goto(origin + "/cache-probe");
    active = legacy;
    await page.goto(origin + "/warm");
    await expect(page.getByText("Restored legacy Web document")).toBeVisible();
    expect(documentRequests).toBe(3);
    expect(probeRequests).toBe(1);
    expect(fixtureRelease("a", 1, digest).version).toBe(1);
  } finally {
    await context.close();
    await new Promise<void>((resolve, reject) => http.close(err => err ? reject(err) : resolve()));
  }
});

test("without JavaScript the private fallback HTML shows no supplier links", async ({ browser }) => {
  for (const side of sides) {
    const { context, server, f } = await open(browser, side, { javascript: false });
    try {
      const page = await context.newPage();
      for (const path of ["/", claimPath, claimPath + "/", "/auth/embed"]) {
        const response = await page.goto(f.app + path);
        expect(response?.status()).toBe(200);
        // A disabled/inoperable startup cannot reveal a default vendor link from HTML.
        await expect(page.locator('a[href*="maplayer.top"], [data-sck-provider-link]')).toHaveCount(0);
        expect(await page.locator("#sck-runtime-config").count()).toBe(1);
      }
      expect(server.pages).toEqual(["index.html", "claims-start.html", "claims-start.html", "auth/embed.html"]);
      expect(server.requests).toEqual([]);
      expect(server.blocked).toEqual([]);
    } finally { await context.close(); }
  }
});
