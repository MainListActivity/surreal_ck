import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { DateTime, RecordId, StringRecordId, Surreal, Table } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { SESSION_TTL_MS } from "../src/claims-portal/constants";
import { ClaimsPortalService } from "../src/claims-portal/service";
import type { ClaimsAttachmentStorage, GetObjectResult } from "../src/claims-portal/storage";
import type { AppBindings } from "../src/hono-types";
import { handleError } from "../src/middleware/error";
import { createPublicProtection, createSiteverify } from "../src/public-entry/protection";
import { createClaimsPortalRoutes } from "../src/routes/claims-portal";

const binary = process.env.SURREAL_BINARY;
const [port, webDir] = Bun.argv.slice(2);
if (!binary || !port || !webDir) throw new Error("需要公司 fork 的 SURREAL_BINARY、测试端口和 Web 测试构建目录");
const version = Bun.spawnSync([binary, "version"]);
if (!version.success || !version.stdout.toString().includes("-native-quota.")) throw new Error("SURREAL_BINARY 必须指向公司 fork");
const claimsHtml = Bun.file(`${webDir}/claims-start.html`);
const appHtml = Bun.file(`${webDir}/index.html`);
if (!await claimsHtml.exists() || !await appHtml.exists()) throw new Error("缺少门户测试构建产物");

const hostname = "127.0.0.1";
const reserve = Bun.listen({ hostname, port: 0, socket: { data() {} } });
const dbPort = reserve.port;
reserve.stop(true);
const password = crypto.randomUUID();
const fork = Bun.spawn([binary, "start", "--log", "none", "--bind", `${hostname}:${dbPort}`,
  "--user", "fixture", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
process.once("exit", () => fork.kill());
process.once("SIGINT", () => process.exit(0));
process.once("SIGTERM", () => process.exit(0));

const dbOrigin = `http://${hostname}:${dbPort}`;
let ready = false;
for (let attempt = 0; attempt < 100 && fork.exitCode === null; attempt++) {
  if (await fetch(`${dbOrigin}/health`).then((response) => response.ok, () => false)) {
    ready = true;
    break;
  }
  await Bun.sleep(50);
}
if (!ready) throw new Error("公司 fork 测试实例未启动");

const workspaceDb = "ws_claims_browser_fixture";
const slug = "claims-browser-fixture";
const db = new Surreal();
await db.connect(`ws://${hostname}:${dbPort}/rpc`, { namespace: "main", database: workspaceDb, authentication: { username: "fixture", password } });
for (const { sql } of await loadTemplateScripts({ oidcJwksUrl: `http://${hostname}:1/fixture-jwks` })) await db.query(sql).collect();
await db.query('CREATE bankruptcy_case:current SET case_name = "浏览器回归案件";').collect();

// 官方公开测试值。官方 dummy 回执省略 action，且 hostname 固定为 example.com。
const testSecret = "1x0000000000000000000000000000000AA";
const fixtureSiteverify: typeof fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const form = init?.body;
  if (url !== "https://challenges.cloudflare.com/turnstile/v0/siteverify" || init?.method !== "POST" ||
      !(form instanceof URLSearchParams) || form.get("secret") !== testSecret) {
    return Response.json({ success: false }, { status: 400 });
  }
  const token = form.get("response") ?? "";
  const action = /^XXXX\.DUMMY\.TOKEN\.(claims_portal|claims_write)\.[\da-f-]{36}$/u.exec(token)?.[1];
  return Response.json(action ? { success: true, action, hostname } : { success: false, "error-codes": ["invalid-input-response"] });
}, { preconnect: fetch.preconnect });

function memoryAttachments(): ClaimsAttachmentStorage {
  const objects = new Map<string, GetObjectResult>();
  return {
    async putObject({ key, bytes, contentType }) { objects.set(key, { body: bytes, contentType, contentLength: bytes.byteLength }); },
    async getObject(key) {
      const object = objects.get(key);
      if (!object) throw new Error("测试附件不存在");
      return object;
    },
  };
}

async function seedCase() {
  let time = Date.now();
  const now = () => time;
  const roster = new RecordId("creditor_roster", crypto.randomUUID());
  const name = "浏览器回归债权人";
  const identityCode = `FIXTURE-${roster.id}`;
  await db.create(roster).content({ name, identity_code: identityCode, subject_type: "enterprise" });
  const storage = memoryAttachments();
  const service = new ClaimsPortalService({
    getSession: async () => ({ query: (sql, bindings) => db.query(sql, bindings).collect() }),
    resolveWorkspace: async (value) => value === slug ? { dbName: workspaceDb } : null,
    getPepper: () => password,
    getAttachmentConfig: () => ({ accountId: "fixture", accessKeyId: "fixture", secretAccessKey: "fixture", bucket: "fixture", endpoint: "http://127.0.0.1:1" }),
    createStorage: () => storage,
    checkDiskSpace: async () => Number.MAX_SAFE_INTEGER,
    now,
  });
  const protection = createPublicProtection({ enabled: true, now, source: () => hostname,
    verify: createSiteverify(testSecret, [hostname], fixtureSiteverify, now) });
  const api = new Hono<AppBindings>().onError(handleError).use("*", protection.traffic)
    .get("/api/public/announcements/:slug", (c) => c.json({ announcement: null }))
    .route("/", createClaimsPortalRoutes({ service, protection }));
  const link = await service.mintToken({ workspaceDb, slug, rosterId: String(roster), createdBy: "fixture-administrator" });
  return { api, service, roster, name, identityCode, link, expireSession() { time += SESSION_TTL_MS; } };
}

let current: Awaited<ReturnType<typeof seedCase>> | undefined;
const app = new Hono<AppBindings>();
app.get("/__claims_fixture/health", (c) => c.text("ok"));
app.post("/__claims_fixture/reset", async (c) => {
  current = await seedCase();
  const { portalPath, tokenPlaintext } = current.link;
  return c.json({ portalPath, apiPath: `/api/claims-portal/${slug}/${tokenPlaintext}`, name: current.name, identityCode: current.identityCode });
});
app.post("/__claims_fixture/supplement", async (c) => {
  if (!current) return c.notFound();
  const [submission] = await db.query<[RecordId<"claim_submission"> | undefined]>(
    "SELECT VALUE id FROM ONLY claim_submission WHERE roster_id = $roster LIMIT 1;", { roster: current.roster },
  );
  if (!submission) return c.body(null, 409);
  await db.create(new Table("claim_supplement")).content({ submission_id: submission, direction: "manager_request",
    body: "请补充对账说明", actor: "fixture-administrator", created_at: new DateTime(new Date()) });
  return c.body(null, 204);
});
app.post("/__claims_fixture/expire-session", (c) => {
  if (!current) return c.notFound();
  current.expireSession();
  return c.body(null, 204);
});
app.post("/__claims_fixture/link/:status", async (c) => {
  if (!current) return c.notFound();
  const status = c.req.param("status");
  if (status === "revoked") {
    await current.service.revokeToken({ workspaceDb, tokenId: current.link.tokenId, actor: "fixture-administrator" });
  } else if (status === "exhausted") {
    await db.update(new StringRecordId(current.link.tokenId)).merge({ status });
  } else {
    return c.notFound();
  }
  return c.body(null, 204);
});
app.get("/__claims_fixture/records", async (c) => {
  if (!current) return c.notFound();
  const [submissions, progress, supplements, attachments] = await db.query<[unknown[], unknown[], unknown[], unknown[]]>(`
    SELECT id, status, portal_stage, principal, statement, submitted_at, updated_at FROM claim_submission WHERE roster_id = $roster;
    SELECT id, stage FROM claim_progress_event WHERE submission_id.roster_id = $roster ORDER BY id;
    SELECT id, direction, body, request_id FROM claim_supplement WHERE submission_id.roster_id = $roster ORDER BY id;
    SELECT id, file_name FROM claim_attachment WHERE submission_id.roster_id = $roster ORDER BY id;
  `, { roster: current.roster });
  return c.json({ submissions, progress, supplements, attachments });
});
app.all("/api/*", (c) => current ? current.api.fetch(c.req.raw) : c.notFound());
app.use("/assets/*", serveStatic({ root: webDir }));
app.get("/claims/:slug/:token", () => new Response(claimsHtml, { headers: { "Referrer-Policy": "no-referrer" } }));
app.get("/meeting/roster", () => new Response(appHtml));
Bun.serve({ hostname, port: Number(port), fetch: app.fetch });
