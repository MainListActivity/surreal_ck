import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from "jose";
import { createWorkspaceSelectionReceiptRoutes } from "../routes/workspace-selection-receipts";
import { createW5IdpReceiptAdapter } from "./w5-idp-receipt-adapter";
import { createWorkspaceSelectionReceipts } from "./workspace-selection-receipts";
import { fixture, getDbSession, local, namespace, systemName, workspaceName } from "./w5-selection-receipt-prototype.fixture";
import { startLocalW5Fixture, stopLocalW5Fixture } from "./w5-selection-receipt-prototype.fixture";

beforeAll(startLocalW5Fixture, 30_000);
afterAll(stopLocalW5Fixture);

const runnerDir = process.env.W5_MA_HONO_DIR;
const live = test.skipIf(!local || !runnerDir || process.env.RUN_LOCAL_W5_PRODUCT_WIRE !== "1");
const issuer = "https://o.scope.example.test/t/ck";
const audience = "https://l.scope.example.test";
type Mode = "blocked" | "headers" | "body" | "unknown" | "missing";

async function scenario(mode: Mode) {
  const seed = await fixture(`wire-${mode}`);
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const original = await new SignJWT({ scope: "openid", client_id: "synthetic-wire-client", email_verified: true, jti: randomUUID() })
    .setProtectedHeader({ alg: "RS256", kid: "wire-local-source" })
    .setSubject(seed.actor).setAudience(audience).setIssuer(issuer).setIssuedAt().setExpirationTime("2m").sign(privateKey);
  let idpPort = 0;
  let ticketKey: Awaited<ReturnType<typeof importJWK>> | undefined;
  let simulateUnknown = mode === "unknown";
  let simulateMissing = mode === "missing";
  let firstSignedDigest: string | null = null;
  const idp = createW5IdpReceiptAdapter({
    issuer, legacyScope: `${issuer}/scope`, clientId: "synthetic-wire-client", clientSecret: "synthetic-wire-client-only",
    timeoutMs: 6_000,
  }, (async (input: RequestInfo | URL, init?: RequestInit) => {
    const candidate = new URL(input.toString());
    if (candidate.origin !== "https://o.scope.example.test" || idpPort <= 0) throw new Error("loopback only");
    if (simulateMissing && candidate.pathname.endsWith("/scope-receipt")) {
      simulateMissing = false;
      throw new Error("test: initial signing request never reached IdP");
    }
    const response = await fetch(`http://127.0.0.1:${idpPort}${candidate.pathname}`, {
      ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Host: "o.scope.example.test",
        "MF-Original-URL": candidate.href },
    });
    // Simulate ambiguous lost IdP reply only after its durable signature.
    if (simulateUnknown && candidate.pathname.endsWith("/scope-receipt") && response.ok) {
      simulateUnknown = false;
      const dropped = await response.json() as { access_token: string };
      firstSignedDigest = createHash("sha256").update(dropped.access_token).digest("base64url");
      throw new Error("test: IdP COMMIT reply inaccessible");
    }
    return response;
  }) as typeof fetch);
  const app = createWorkspaceSelectionReceiptRoutes({
    driver: createWorkspaceSelectionReceipts({ namespace, getDatabase: getDbSession }), idp, hosted: true,
    requireHook: () => async (c, next) => c.req.header("authorization") === "Bearer local-wire-proof-only"
      ? next() : c.json({ error: "forbidden" }, 403),
    requireUser: () => async (c, next) => {
      const token = c.req.header("authorization")?.match(/^Bearer (.+)$/u)?.[1] ?? "";
      const verified = await jwtVerify(token, publicKey, { issuer, audience }).catch(() => null);
      if (!verified || verified.payload.sub !== seed.actor) return c.json({ error: "session" }, 401);
      c.set("user", { subject: seed.actor, email: seed.email, raw: verified.payload, rawToken: token });
      await next();
    },
    verify: async token => {
      if (!ticketKey) throw new Error("fixture signing key unavailable");
      const { payload } = await jwtVerify(token, ticketKey, { issuer, audience });
      return { raw: payload, subject: payload.sub ?? "", rawToken: token };
    },
  });
  const origin = Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/internal/idp/default-scope") {
        return req.headers.get("authorization") === "Bearer local-wire-proof-only"
          ? Response.json({ ac: "participant" }) : new Response(null, { status: 403 });
      }
      return app.fetch(req);
    },
  });
  const runner = new URL("../../test-fixtures/workspace-selection-receipt/run-workerd.mjs", import.meta.url).pathname;
  const subprocess = Bun.spawn(["node", runner], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, TMPDIR: "/tmp" },
  });
  const report = new Response(subprocess.stderr).text();
  const lines = subprocess.stdout.getReader();
  const decoder = new TextDecoder();
  let stdout = "";
  async function command<T>(message: Record<string, unknown>) {
    subprocess.stdin.write(JSON.stringify(message) + "\n");
    subprocess.stdin.flush();
    while (!stdout.includes("\n")) {
      const read = await Promise.race([lines.read(), Bun.sleep(14_000).then(() => null)]);
      if (read === null || read.done) {
        subprocess.kill();
        const safe = (await report).split("\n")
          .filter(line => /(?:Could not resolve|Error:|TypeError:|SyntaxError:)/u.test(line))
          .slice(0, 3).join(" ").slice(0, 300);
        throw new Error(`isolated IdP expected a control receipt: ${safe}`);
      }
      stdout += decoder.decode(read.value, { stream: true });
    }
    const i = stdout.indexOf("\n");
    const previous = stdout.slice(0, i);
    stdout = stdout.slice(i + 1);
    return JSON.parse(previous) as T;
  }
  try {
    const started = await command<{ port: number; ticketJwk: Parameters<typeof importJWK>[0] }>({
      action: "init", origin: `http://127.0.0.1:${origin.port}`, actor: seed.actor, email: seed.email,
      namespace, sourceJwk: await exportJWK(publicKey),
    });
    idpPort = started.port;
    ticketKey = await importJWK(started.ticketJwk, "RS256");
    const boot = await idp.ready();
    expect(boot).toBeTrue();

    const js = await Bun.build({
      entrypoints: [new URL("../../../web/src/lib/workspace-selection-receipt.ts", import.meta.url).pathname],
      format: "esm", target: "browser",
    });
    if (!js.success) throw new Error("isolated browser bundle failed");
    const transport = await js.outputs[0]!.text();
    const state = async () => {
      const s = await getDbSession(systemName);
      const w = await getDbSession(workspaceName);
      const [index, receipts] = await s.query(
        "SELECT subject,last_selected_at FROM user_workspace_index WHERE email=$email; SELECT VALUE operation_id FROM workspace_selection_receipt WHERE subject=$subject;",
        { email: seed.email, subject: seed.actor },
      ).collect();
      const [people] = await w.query("SELECT VALUE subject FROM user WHERE email=$email;", { email: seed.email }).collect();
      return { index, receipts, people };
    };
    const requestLog: { digest: string | null; observed: Awaited<ReturnType<typeof state>> }[] = [];
    let post = 0;
    let originalWire: Request | null = null;
    const browserEdge = Bun.serve({
      hostname: "127.0.0.1", port: 0, development: false,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/") return new Response(
          `<!doctype html><output></output><script>globalThis.syntheticOriginal = ${JSON.stringify(original)};</script>`,
          { headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } },
        );
        if (path === "/transport.js") return new Response(transport, { headers: { "Content-Type": "text/javascript" } });
        if (path === "/api/session/workspace-selection-receipts/v1/status" && req.method === "GET") return app.fetch(req);
        if (req.method !== "POST" || !/^\/api\/session\/workspace-selection-receipts\/v1\/(startup|switch)$/u.test(path)) {
          return new Response(null, { status: 404 });
        }
        const n = ++post;
        if (n === 1 && (mode === "unknown" || mode === "missing")) originalWire = req.clone();
        const response = await app.fetch(req);
        const body = await response.clone().json() as { accessToken?: string; ticket?: { accessToken?: string } };
        const token = body.accessToken ?? body.ticket?.accessToken ?? null;
        requestLog.push({ digest: token ? createHash("sha256").update(token).digest("base64url") : null, observed: await state() });
        if (n === 1 && mode === "headers") await Bun.sleep(6_300);
        if (n === 1 && mode === "body" && response.ok) {
          await Bun.sleep(830);
          const whole = new Uint8Array(await response.arrayBuffer());
          let lease: ReturnType<typeof setTimeout>;
          return new Response(new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(whole.slice(0, 8));
              lease = setTimeout(() => { c.enqueue(whole.slice(8)); c.close(); }, 6_300);
            },
            cancel() { clearTimeout(lease); },
          }), { headers: response.headers });
        }
        return response;
      },
    });
    try {
      const browserScript = new URL("../../../web/e2e/perf/workspace-selection-receipt-v1.local.mjs", import.meta.url).pathname;
      const browser = Bun.spawn(["node", browserScript, `http://127.0.0.1:${browserEdge.port}/`, mode], {
        stdout: "pipe", stderr: "pipe",
      });
      const browserOutput = new Response(browser.stdout).text(), errors = new Response(browser.stderr).text();
      if (await browser.exited !== 0) {
        const why = (await errors).split("\n").filter(s => /(?:AssertionError|TypeError|Error:)/u.test(s))[0]?.slice(0, 180);
        throw new Error(`isolated browser failed: ${why ?? "unclassified"}`);
      }
      const recorded = JSON.parse(await browserOutput) as { ms: number; attempts: number };
      expect(post).toBe(mode === "headers" || mode === "body" ? 2 : 1);
      const winner = requestLog[0]!;
      expect(winner.observed).toMatchObject({ index: [{ subject: seed.actor }], people: [seed.actor] });
      expect(winner.observed.receipts as unknown[]).toHaveLength(1);
      if (requestLog.length === 2) expect(requestLog[1]).toEqual(winner);
      if (mode !== "unknown" && mode !== "missing") expect(winner.digest).toMatch(/^[0-9a-zA-Z_-]{43}$/);
      else {
        expect(winner.digest).toBeNull();
        if (originalWire === null) throw new Error("missing isolated original request");
        // An explicit external retry with the exact same envelope is not a
        // browser fallback. The known 409 got one attempt; separately prove
        // both sides of the published-vs-absent recovery boundary.
        const replay = await app.fetch(originalWire);
        if (mode === "missing") {
          expect(replay.status).toBe(409);
        } else {
          expect(replay.status).toBe(200);
          const value = await replay.json() as { accessToken: string };
          const digest = createHash("sha256").update(value.accessToken).digest("base64url");
          expect(digest).toEqual(firstSignedDigest);
        }
        expect(await state()).toEqual(winner.observed);
      }
      const counts = await fetch(`http://127.0.0.1:${idpPort}/fixture-counts`).then(r => r.json());
      expect(counts).toEqual({ mints: mode === "missing" ? 0 : 1,
        replays: mode === "unknown" ? 1 : post - 1 });
      expect(await command({ action: "finish" })).toEqual(mode === "missing"
        ? { total: 0, finished: 0 } : { total: 1, finished: 1 });
      console.info(JSON.stringify({ mode, ...recorded, edgeEntries: post, bindingTransactions: 1, ...counts as object }));
    } finally { browserEdge.stop(true); }
  } finally {
    try {
      subprocess.stdin.write('{"action":"stop"}\n');
      subprocess.stdin.end();
    } catch { /* prior fixture failure */ }
    await lines.cancel().catch(() => undefined);
    await Promise.race([subprocess.exited, Bun.sleep(3_000)]);
    if (subprocess.exitCode === null) subprocess.kill();
    await subprocess.exited;
    origin.stop(true);
  }
}

for (const mode of ["blocked", "headers", "body", "unknown", "missing"] as const) {
  live(`W5 actual browser + Origin HTTP + IdP HTTP + 2 databases: ${mode}`, () => scenario(mode), 35_000);
}
