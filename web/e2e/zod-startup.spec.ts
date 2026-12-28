// The two prebuilt trees use identical public loopback runtime settings, as in startup-workspace.
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { CborCodec, RecordId, Uuid } from "surrealdb";

const origin = "http://127.0.0.1:18817";
const workspace = { slug: "fixture", name: "Fixture workspace", dbName: "ws_fixture", role: "admin", lastSelectedAt: null };
const contentTypes: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff": "font/woff", ".woff2": "font/woff2",
};
const now = new Date().toISOString();
const expiry = Math.floor(Date.now() / 1000) + 3600;
const meetingId = "fixture-meeting";
const orderId = "txn_" + "a".repeat(26);
const upgradeId = "00000000-0000-4000-8000-000000000002";
const baseClaims = { exp: expiry, sub: "fixture-user", iss: origin + "/idp", aud: "isolated-startup", name: "Fixture administrator", email_verified: true };
function token(scoped: boolean) {
  const payload = scoped ? { ...baseClaims, ns: "main", db: workspace.dbName, ac: "admin", RL: ["Owner"] } : baseClaims;
  return [{ alg: "RS256", typ: "JWT" }, payload, "local-fake-signature"]
    .map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
}
const ticket = { accessToken: token(true), expiresIn: 3600 };
const roster = { meetingId, state: "waiting", title: "Fixture roster", name: "Fixture participant", polls: [] };
const checkedAssets: Record<"baseline" | "candidate", string> = {
  baseline: resolve(process.env.ZOD_BASELINE_DIST ?? "missing-baseline"),
  candidate: resolve(process.env.ZOD_CANDIDATE_DIST ?? "missing-candidate"),
};
type Variant = keyof typeof checkedAssets;
type FixtureSession = "guest" | "empty" | "workspace";
type BrowserTrace = { rejects: string[]; guard: boolean[]; };
type Readiness = { path: string; selector: string; session: FixtureSession; usesSchema?: boolean; asset?: string; };

function readCookie(req: IncomingMessage, name: string) {
  return req.headers.cookie?.split("; ").find(pair => pair.startsWith(name + "="))?.slice(name.length + 1);
}
function json(res: ServerResponse, payload: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(payload));
}

function api(req: IncomingMessage, res: ServerResponse, path: string) {
  const empty = req.headers.authorization === "Bearer " + token(false);
  if (path.startsWith("/api/rum")) { res.writeHead(204).end(); return; }
  if (path === "/api/health" || path === "/health") return json(res, { status: "ok", surrealdb: "up" });
  if (path === "/api/session/workspaces") return json(res, { workspaces: empty ? [] : [workspace], canCreate: false });
  if (path === "/api/session/startup-workspace") return json(res, empty ? { kind: "empty", canCreate: false } : { kind: "selected", target: workspace, ticket });
  if (path === "/api/session/switch-workspace") return json(res, ticket);
  if (path === "/api/session/workspace-membership") return json(res, { state: "admin" });
  if (path.includes("/workspace-selection-receipts/")) return json(res, { error: "unsupported-in-fixture" }, 404);
  if (path === "/api/discover/overview") return json(res, { version: 1, collections: [], featured: [], samples: [] });
  if (path === "/api/meeting/roster/session") return json(res, roster);
  if (path === "/api/meeting/roster/pass-status") return json(res, { status: "open", title: roster.title });
  if (path.includes("/meeting/guest/")) return json(res, { state: "waiting", title: "Fixture guest", polls: [] });
  if (path.includes("/announcement")) return json(res, { announcements: [], items: [], workspace: workspace.name });
  if (path.includes("/observer-portal/") && path.endsWith("/session")) return json(res, { session: "local-observer-session", expires_at: Date.now() + 300_000 });
  if (path.includes("/observer-portal/") && path.endsWith("/snapshot")) return json(res, {
    generated_at: now, metric_version: "observer/v1", submitted_count: 3, reviewed_count: null, stage_counts: null,
    declared_total: null, confirmed_total: null, claim_type_distribution: null, weekly_progress: null,
  });
  if (path.includes("/template")) return json(res, { templates: [], configured: false });
  if (path.includes("/profile")) return json(res, { email: "fixture@example.test", displayName: "Fixture administrator", role: "admin" });
  // The fixture acknowledges no mutations; any optional data is forbidden/absent explicitly.
  return json(res, { error: { code: "fixture_no_optional_data" } }, 404);
}

function csp(html: string): string {
  const hash = (body: string) => "'sha256-" + createHash("sha256").update(body).digest("base64") + "'";
  const attributes = [...html.matchAll(/\bon[a-z]+=("|')([^]*?)\1/giu)].map(([, , body]) => hash(body ?? ""));
  const hashes = [...html.matchAll(/<script\b([^>]*)>([^]*?)<\/script>/giu)]
    .filter(([, tags]) => !/\bsrc\s*=|\btype\s*=\s*["']application\/json/iu.test(tags ?? ""))
    .map(([, , body]) => hash(body ?? ""));
  return `default-src 'self'; script-src 'self' ${hashes.join(" ")}; script-src-attr ${attributes.length ? "'unsafe-hashes' " + attributes.join(" ") : "'none'"}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:18817; object-src 'none'; base-uri 'none'`;
}

function fixtureServer() {
  return createServer((req, res) => {
    void (async () => {
      const pathname = new URL(req.url ?? "/", origin).pathname;
      if (pathname.startsWith("/api/") || pathname === "/health") return api(req, res, pathname);
      if (pathname === "/idp/authorize") {
        res.writeHead(200, { "content-type": "text/html" }).end("<h1>Synthetic sign-in</h1>");
        return;
      }
      const variant: Variant = readCookie(req, "fixture-variant") === "baseline" ? "baseline" : "candidate";
      const base = checkedAssets[variant];
      const file = /^\/claims\/[^/]+\/[^/]+\/?$/u.test(pathname) ? "claims-start.html"
        : pathname === "/auth/embed" ? "auth/embed.html" : extname(pathname) ? pathname.slice(1) : "index.html";
      if (file.split("/").some(piece => piece === "..") || !/^[a-z0-9_.\/-]+$/iu.test(file)) { res.writeHead(404).end(); return; }
      let body: Buffer;
      try { body = await readFile(join(base, file)); } catch { res.writeHead(404).end(); return; }
      const type = contentTypes[extname(file)] ?? "application/octet-stream";
      const headers: Record<string, string> = { "content-type": type, "cache-control": "no-store" };
      if (type === "text/html") headers["content-security-policy"] = csp(body.toString());
      if (file.startsWith("assets/")) await new Promise(resolveDelay => setTimeout(resolveDelay, 40));
      res.writeHead(200, headers); res.end(body);
    })().catch(() => { res.writeHead(500).end(); });
  });
}
let server: ReturnType<typeof fixtureServer>;
test.beforeAll(async () => {
  await Promise.all(Object.values(checkedAssets).map(dir => stat(join(dir, "index.html"))));
  server = fixtureServer();
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(18817, "127.0.0.1", ready);
  });
});
test.afterAll(async () => {
  if (server?.listening) await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
});

async function open(browser: Browser, variant: Variant, kind: FixtureSession) {
  const context = await browser.newContext({ serviceWorkers: "block", locale: "en-US" });
  await context.addCookies([
    { name: "fixture-session", value: kind, url: origin },
    { name: "fixture-variant", value: variant, url: origin },
  ]);
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(({ signed, expires }) => {
    if (signed) {
      sessionStorage.setItem("oidc.access_token", signed);
      sessionStorage.setItem("oidc.exp", String(expires));
    }
    const trace: BrowserTrace = { rejects: [], guard: [] };
    Object.assign(window, { __zodStartTrace: trace });
    window.addEventListener("securitypolicyviolation", event => {
      trace.rejects.push(event.effectiveDirective + ":" + event.blockedURI);
    });
    // Observe construction in the pinned Zod version without assigning jitless ourselves.
    let globals: Record<string, unknown> | undefined;
    Object.defineProperty(window, "__zod_globalConfig", {
      configurable: true, get: () => globals,
      set(value: Record<string, unknown>) {
        globals = value;
        let current = value.memoizer;
        Object.defineProperty(value, "memoizer", {
          configurable: true, enumerable: true,
          get() { trace.guard.push(value.jitless === true); return current; },
          set(next: unknown) { current = next; },
        });
      },
    });
  }, { signed: kind === "guest" ? "" : token(kind === "workspace"), expires: expiry });
  await attachSurrealFixture(context);
  return context;
}

async function attachSurrealFixture(context: BrowserContext) {
  const codec = new CborCodec({});
  await context.routeWebSocket(/.*/u, socket => {
    const url = new URL(socket.url());
    if (url.hostname !== "127.0.0.1") { void socket.close(); return; }
    if (url.pathname === "/api/meeting/roster/stream") {
      socket.send(JSON.stringify({ type: "snapshot", session: roster, polls: [] }));
      return;
    }
    if (url.pathname !== "/rpc") { void socket.close(); return; }
    socket.onMessage(raw => {
      if (typeof raw === "string") return;
      const rpc = codec.decode(new Uint8Array(raw)) as { id: string; method: string; params?: readonly unknown[] };
      const parameters = String(rpc.params?.[0] ?? "");
      let result: unknown = null;
      if (rpc.method === "version") result = "surrealdb-4.0.1";
      if (rpc.method === "live" || rpc.method === "attach") result = new Uuid("00000000-0000-4000-8000-000000000010");
      if (rpc.method === "query") {
        const rows = /^\s*LIVE SELECT/iu.test(parameters) ? new Uuid(randomUUID())
          : /SELECT id, lifecycle FROM \$wb/iu.test(parameters) ? [{ id: (rpc.params?.[1] as Record<string, unknown>)?.wb, lifecycle: "active" }]
          : /workspace_write_state/i.test(parameters) ? [{ key: "current", hosted: false }]
          : /FROM sheet WHERE workbook/i.test(parameters)
            ? [{ id: new RecordId("sheet", "fixture"), label: "Fixture sheet", table_name: "fixture_rows", column_defs: [] }]
          : /SELECT name, template FROM/i.test(parameters) ? [{ name: "Fixture workbook" }]
          : /workspace_member/i.test(parameters) ? [{ role: "admin", active: true, subject: "fixture-user" }]
          : [];
        result = parameters.split(";").filter(statement => statement.trim()).map(() => ({ status: "OK", time: "0ns", result: rows }));
      }
      socket.send(Buffer.from(codec.encode({ id: rpc.id, result })));
    });
  });
}

async function trace(page: Page): Promise<BrowserTrace> {
  return page.evaluate(() => {
    const result = (window as Window & { __zodStartTrace?: BrowserTrace }).__zodStartTrace;
    if (!result) throw new Error("Chromium fixture trace was not installed");
    return result;
  });
}

async function branchFanout(page: Page, asset: string) {
  const chain = await page.evaluate((feature) => {
    const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const file = (url: string) => new URL(url).pathname.split("/").at(-1) ?? "";
    const owner = resources.find(entry => file(entry.name).startsWith(feature + "-"));
    const zod = resources.find(entry => /zod-with-jitless/.test(file(entry.name)));
    return owner && zod ? { zodStart: zod.startTime, ownerResponseStart: owner.responseStart, ownerStart: owner.startTime } : null;
  }, asset);
  expect(chain, `missing first-wave recording for ${asset}`).not.toBeNull();
  // With 40ms fixed network response delay, a request discovered only after parsing
  // the feature response necessarily starts later than the feature's first byte.
  expect(chain!.zodStart, `Zod waits for ${asset} to return`).toBeLessThan(chain!.ownerResponseStart);
  return chain;
}

const basics: Readiness[] = [
  { path: "/auth/login?signedOut=1", selector: "main.auth-page h1", session: "guest" },
  { path: "/discover", selector: "#discover-question", session: "guest" },
  { path: "/meeting/roster", selector: "main.roster-page h1", session: "guest", usesSchema: true, asset: "RosterMeetingScreen" },
  { path: "/", selector: "main.no-workspace", session: "empty" },
];
const workspacePages = {
  home: ".home", docs: ".home", content: ".workspace-content", templates: ".templates", dashboard: ".dashboard-page",
  office: ".office-screen", meeting: '[data-testid="meeting-screen"]', case: ".case-workbench", admin: ".workspace-settings",
  "admin-console": ".console", billing: ".billing-screen", settings: ".profile", trash: ".workspace-content",
};
const workspaceSchemaAssets: Record<string, string> = {
  dashboard: "WorkbookDashboardScreen", office: "OfficeScreen", meeting: "MeetingScreen", case: "CaseWorkbenchScreen",
};
const businessRoutes: Readiness[] = [
  { path: "/meeting/guest#fixture-guest", selector: ".meeting-page", session: "guest", usesSchema: true, asset: "GuestMeetingScreen" },
  { path: "/claims/fixture/" + "a".repeat(48), selector: "#app main", session: "guest" },
  { path: "/announcements/fixture", selector: "#app main h1", session: "guest", usesSchema: true, asset: "PublicAnnouncementsScreen" },
  { path: "/observer/fixture#" + "a".repeat(43), selector: "main.observer h1", session: "guest", usesSchema: true, asset: "ObserverDashboardScreen" },
  { path: "/maintenance/verify/" + upgradeId, selector: "main.probe", session: "guest", usesSchema: true, asset: "UpgradeProbeScreen" },
  { path: "/delivery/" + orderId, selector: ".delivery-page", session: "workspace", usesSchema: true, asset: "DeliveryWizardScreen" },
  { path: "/billing/claim", selector: "#app main", session: "workspace" },
  { path: "/billing/fixture/quota", selector: ".billing-page", session: "workspace" },
  ...Object.entries(workspacePages).map(([page, selector]) => ({
    path: "/w/fixture/" + page, selector, session: "workspace" as const,
    usesSchema: Boolean(workspaceSchemaAssets[page]), asset: workspaceSchemaAssets[page],
  })),
  { path: "/w/fixture/content/fixture-document", selector: "main.reader", session: "workspace", usesSchema: true, asset: "ContentReaderScreen" },
  { path: "/w/fixture/wb/workbook%3Afixture", selector: "section.editor", session: "workspace", usesSchema: true, asset: "EditorScreen" },
  { path: "/w/fixture/wb/workbook%3Afixture/sheet/sheet%3Afixture", selector: "section.editor", session: "workspace", usesSchema: true, asset: "EditorScreen" },
];

for (const route of [...basics, ...businessRoutes]) {
  test(`strict CSP on direct URL ${route.path}`, async ({ browser }) => {
    const context = await open(browser, "candidate", route.session);
    try {
      const page = await context.newPage();
      await page.goto(origin + route.path, { waitUntil: "commit" });
      await expect(page.locator(route.selector).first()).toBeVisible({ timeout: 8_000 });
      expect(new URL(page.url()).pathname).toBe(new URL(route.path, origin).pathname);
      if (route.path.startsWith("/observer/")) {
        await page.locator("form.access input").fill("fixture-code");
        await page.locator("form.access button").click();
        await expect(page.locator("main.observer .metadata")).toContainText("observer/v1");
      }
      if (route.usesSchema) await expect.poll(async () => (await trace(page)).guard.length).toBeGreaterThan(0);
      const observed = await trace(page);
      expect(observed.rejects.filter(violation => violation.startsWith("script-src"))).toEqual([]);
      expect(observed.guard).not.toContain(false);
      if (route.asset) await branchFanout(page, route.asset);
      if (basics.includes(route) && !route.usesSchema) expect(observed.guard).toEqual([]);
    } finally { await context.close(); }
  });
}

test("strict CSP when the AI drawer is opened on an authorized deep link", async ({ browser }) => {
  const context = await open(browser, "candidate", "workspace");
  try {
    const page = await context.newPage();
    await page.goto(origin + "/w/fixture/home", { waitUntil: "commit" });
    await page.locator(".ai-launcher").click();
    await expect(page.locator("aside.ai-drawer")).toBeVisible();
    const observed = await trace(page);
    expect(observed.rejects.filter(violation => violation.startsWith("script-src"))).toEqual([]);
    expect(observed.guard.length).toBeGreaterThan(0);
    expect(observed.guard).not.toContain(false);
    await branchFanout(page, "AiDrawer");
  } finally { await context.close(); }
});

for (const route of basics) {
  test(`same-route cold timing and request fanout ${route.path}`, async ({ browser }, info) => {
    const results: Record<Variant, { readyMs: number; resources: PerformanceResourceTiming[] }[]> = { baseline: [], candidate: [] };
    for (let i = 0; i < 8; i++) {
      const variants: Variant[] = i % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
      for (const variant of variants) {
        const context = await open(browser, variant, route.session);
        try {
          const page = await context.newPage();
          const begun = performance.now();
          await page.goto(origin + route.path, { waitUntil: "commit" });
          await expect(page.locator(route.selector).first()).toBeVisible({ timeout: 8_000 });
          const readyMs = Math.round(performance.now() - begun);
          const resources = await page.evaluate(() => performance.getEntriesByType("resource").map(item => item.toJSON() as PerformanceResourceTiming));
          results[variant].push({ readyMs, resources });
        } finally { await context.close(); }
      }
    }
    await info.attach("isolated-same-route-timings", { body: JSON.stringify(results), contentType: "application/json" });
    const med = (variant: Variant) => results[variant].map(row => row.readyMs).sort((a, b) => a - b)[4]!;
    console.log(route.path, JSON.stringify({ baseline: med("baseline"), candidate: med("candidate") }));
  });
}
