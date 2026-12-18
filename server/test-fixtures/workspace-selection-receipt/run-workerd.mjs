// Private loopback fixture. No provider account or production keys; fixed request boundaries.
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { exportJWK, generateKeyPair } from "jose";

const dir = process.env.W5_MA_HONO_DIR;
if (!dir || !/^\/[^\r\n]+$/u.test(dir)) throw new Error("require an explicitly pinned disposable ma_hono checkout");
const require = createRequire(resolve(dir, "package.json"));
const requireWrangler = createRequire(require.resolve("wrangler/package.json"));
const { build } = requireWrangler("esbuild");
const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
const result = await build({
  stdin: { contents: await readFile(new URL("./worker.ts.fixture", import.meta.url), "utf8"),
    sourcefile: "synthetic-w5-product-worker.ts", resolveDir: dir, loader: "ts" },
  alias: { "@w5-idp": resolve(dir, "src") },
  bundle: true, write: false, target: "es2022", platform: "browser", format: "esm",
});
const cache = await mkdtemp(join(tmpdir(), "w5-live-loopback-"));
let mf;
const send = value => process.stdout.write(JSON.stringify(value) + "\n");

try {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const raw of input) {
    const data = JSON.parse(raw);
    if (data.action === "init" && mf === undefined) {
      if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(data.origin)) throw new Error("Origin must be a local-only fixture");
      const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
      const tenantId = "workspace-receipt-local-wire";
      const type = (kid, status, publicJwk) => ({ id: kid, tenantId, kid, alg: "RS256", kty: "RSA", status,
        publicJwk: { ...publicJwk, kid, alg: "RS256", use: "sig" } });
      const ticketJwk = await exportJWK(publicKey);
      mf = new Miniflare(convertV4MiniflareOptions({
        script: result.outputFiles[0].text, modules: true, compatibilityDate: "2026-03-21", host: "127.0.0.1", port: 0,
        d1Databases: { IDENTITY_DUMMY: "wire-identity-disjoint", WORKSPACE_SCOPE_RECEIPT_DB: "wire-receipts-only" },
        secretsStoreSecrets: { WORKSPACE_SCOPE_RECEIPT_KEK: { store_id: "isolated-wire-store", secret_name: "wire-kek" } },
        resourcePersistencePath: cache,
        bindings: { FIXTURE: JSON.stringify({
          actor: data.actor, email: data.email, namespace: data.namespace,
          source: { key: type("wire-local-source", "overlap", data.sourceJwk) },
          current: { key: type("wire-local-ticket", "active", ticketJwk), privateJwk: await exportJWK(privateKey) },
        }) },
        serviceBindings: { ORIGIN: async request => {
          const expected = new URL(request.url);
          if (expected.origin !== "https://l.scope.example.test" ||
            !["/api/internal/idp/workspace-receipt-authority", "/api/internal/idp/default-scope"].includes(expected.pathname)) {
            return new Response(null, { status: 403 });
          }
          return fetch(new URL(expected.pathname + expected.search, data.origin), {
            method: request.method, headers: request.headers, body: request.method === "GET" ? undefined : await request.text(),
            redirect: "error",
          });
        } },
      }));
      const url = await mf.ready;
      const db = await mf.getD1Database("WORKSPACE_SCOPE_RECEIPT_DB");
      const schema = await readFile(resolve(dir, "workers/w5-scope-receipts/migrations/0001_init.sql"), "utf8");
      await db.batch(schema.replace(/^--.*$/gmu, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
      const store = (await mf.getSecretsStoreSecretAPI("WORKSPACE_SCOPE_RECEIPT_KEK"))();
      await store.create(randomBytes(32).toString("hex"));
      send({ port: Number(url.port), ticketJwk });
    } else if (data.action === "finish" && mf) {
      const db = await mf.getD1Database("WORKSPACE_SCOPE_RECEIPT_DB");
      send(await db.prepare("SELECT count(*) AS total, count(capsule) AS finished FROM workspace_scope_receipt").first());
    } else if (data.action === "stop") break;
    else throw new Error("unexpected fixture ingress");
  }
} finally {
  await mf?.dispose();
  await rm(cache, { recursive: true, force: true });
}
