import { Hono } from "hono";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { injectWebRuntimeConfig, WEB_RUNTIME_CONFIG_PLACEHOLDER, WEB_RUNTIME_CONFIG_TAG } from "@surreal-ck/shared/web-runtime-config";
import { serveStatic } from "hono/bun";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { DateTime, RecordId, StringRecordId, Surreal, Table } from "surrealdb";
import { assembleCaseClaims, buildRosterMeetingVoting, type CaseClaimDecisionRow, type CaseClaimSubmissionRow, type RosterVotingRow } from "@surreal-ck/shared/roster-meeting-voting";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { SESSION_TTL_MS } from "../src/claims-portal/constants";
import { ClaimsPortalService } from "../src/claims-portal/service";
import type { ClaimsAttachmentStorage, GetObjectResult } from "../src/claims-portal/storage";
import type { AppBindings } from "../src/hono-types";
import { RosterMeetingGateway } from "../src/meeting/roster-gateway";
import { RosterMeetingService } from "../src/meeting/roster";
import { publishPoll } from "../src/meeting/roster-votes";
import { handleError } from "../src/middleware/error";
import { env } from "../src/env";
import { createPublicProtection, createSiteverify } from "../src/public-entry/protection";
import { createClaimsPortalRoutes } from "../src/routes/claims-portal";
import { createMeetingRosterRoutes } from "../src/routes/meeting-roster";
import { pickForkPort } from "./memory-surreal-fork";

const binary = process.env.SURREAL_BINARY;
const [port, webDir] = Bun.argv.slice(2);
if (!binary || !port || !webDir) throw new Error("需要公司 fork 的 SURREAL_BINARY、测试端口和 Web 测试构建目录");
const version = Bun.spawnSync([binary, "version"]);
if (!version.success || !version.stdout.toString().includes("-native-quota.")) throw new Error("SURREAL_BINARY 必须指向公司 fork");
const claimsHtml = Bun.file(`${webDir}/claims-start.html`);
const appHtml = Bun.file(`${webDir}/index.html`);
if (!await claimsHtml.exists() || !await appHtml.exists()) throw new Error("缺少门户测试构建产物");

const hostname = "127.0.0.1";
const fixtureOrigin = `http://${hostname}:${port}`;
const privateClaimsDocument = injectWebRuntimeConfig(
  (await claimsHtml.text()).replace(new RegExp(WEB_RUNTIME_CONFIG_TAG + "[^<]*</script>", "u"), WEB_RUNTIME_CONFIG_PLACEHOLDER),
  { schemaVersion: 1, mode: "self-hosted", apiBaseUrl: "", surrealUrl: `ws://${hostname}:${port}/rpc`,
    oidc: { issuer: fixtureOrigin + "/idp", clientId: "private-testing", audience: "private-testing",
      redirectUri: fixtureOrigin + "/auth/callback" },
    // Simulate stale cached hosted configuration. The private page must ignore this.
    turnstileSiteKey: "1x00000000000000000000AA" },
  { pageOrigin: fixtureOrigin },
);
const dbPort = pickForkPort();
const password = crypto.randomUUID();
const { privateKey, publicKey } = await generateKeyPair("ES256");
const publicJwk = await exportJWK(publicKey);
const jwks = Bun.serve({
  hostname,
  port: 0,
  fetch: () => Response.json({ keys: [{ ...publicJwk, kid: "fixture", use: "sig", alg: "ES256" }] }),
});
const issuer = `http://${hostname}:${jwks.port}`;

const fork = Bun.spawn([binary, "start", "--allow-all", "--log", "none", "--bind", `${hostname}:${dbPort}`,
  "--user", "fixture", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
process.once("exit", () => {
  fork.kill();
  jwks.stop(true);
});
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
const dbUrl = `ws://${hostname}:${dbPort}/rpc`;
const db = new Surreal();
await db.connect(dbUrl, { namespace: "main", database: workspaceDb, authentication: { username: "fixture", password } });
for (const { sql } of await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` })) await db.query(sql).collect();
await db.query(`
  CREATE bankruptcy_case:current SET case_name = "浏览器回归案件";
  CREATE user:admin SET kind = "human", subject = "admin", email = "admin@fixture.test", display_name = "PrivateWorkspaceName", is_admin = true;
`).collect();

const adminToken = await new SignJWT({
  ns: "main",
  db: workspaceDb,
  ac: "admin",
  RL: ["Owner"],
  email: "admin@fixture.test",
})
  .setSubject("admin")
  .setIssuer(issuer)
  .setIssuedAt()
  .setExpirationTime("1h")
  .setProtectedHeader({ alg: "ES256", kid: "fixture" })
  .sign(privateKey);
const adminDb = new Surreal();
await adminDb.connect(dbUrl);
await adminDb.authenticate(adminToken);
await adminDb.use({ namespace: "main", database: workspaceDb });

const sysWorkbookProof = crypto.randomUUID();
await db.query("UPSERT system_workbook:origin SET verifier = crypto::sha256($proof) RETURN NONE;", { proof: sysWorkbookProof }).collect();
const sysWorkbookDb = new Surreal();
await sysWorkbookDb.connect(dbUrl, { namespace: "main", database: workspaceDb });
await sysWorkbookDb.signin({ namespace: "main", database: workspaceDb, access: "system_workbook", variables: { proof: sysWorkbookProof } });
const provisionalWorkbookId = new RecordId("workbook", "claims_reconciliation");
const provisionalSheetId = new RecordId("sheet", "provisional_roster");
await sysWorkbookDb.query(`
  CREATE $workbook SET name = "债权对账";
  CREATE $sheet SET workbook = $workbook, label = "债权人名册", table_name = "creditor_roster",
    column_defs = [{ key: "name" }, { key: "identity_code" }];
`, { workbook: provisionalWorkbookId, sheet: provisionalSheetId }).collect();

const rosterOrigin = "https://roster-fixture.invalid";
const rosterPepper = crypto.randomUUID() + "-" + crypto.randomUUID();
const rosterGateway = new RosterMeetingGateway(() => rosterPepper, {
  url: dbUrl,
  namespace: "main",
  credentialSession: async () => db,
});
process.once("exit", () => {
  rosterGateway.close();
  void adminDb.close();
  void sysWorkbookDb.close();
});

// 官方公开测试值。官方 dummy 回执省略 action，且 hostname 固定为 example.com。
const testSecret = "1x0000000000000000000000000000000AA";
const fixtureSiteverify: typeof fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const form = init?.body;
  if (url !== "https://challenges.cloudflare.com/turnstile/v0/siteverify" || init?.method !== "POST" ||
      !(form instanceof URLSearchParams) || form.get("secret") !== testSecret) {
    return Response.json({ success: false }, { status: 400 });
  }
  const token = form.get("response") ?? "";
  const action = /^XXXX\.DUMMY\.TOKEN\.(claims_portal|claims_write|roster_verify)\.[\da-f-]{36}$/u.exec(token)?.[1];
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

const privateHostname = "app.customer.example";
const privateFixtureSitekey = "private-widget".repeat(2);
type TurnstileMode = "private-on" | "private-off" | "hosted";

async function seedCase(mode: TurnstileMode) {
  let time = Date.now();
  const now = () => time;
  await db.query(`
    DELETE bankruptcy_case:current;
    CREATE bankruptcy_case:current SET case_name = "浏览器回归案件", procedure_type = "liquidation";
  `).collect();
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
  let privateRequests = 0;
  let wrongHostname = false;
  const privateSecret = "private-backend-fixture".repeat(2);
  const protection = await (async () => {
    if (mode === "hosted") return createPublicProtection({ enabled: true, now, source: () => hostname,
      verify: createSiteverify(testSecret, [hostname], fixtureSiteverify, now) });
    const dir = await mkdtemp(join(tmpdir(), "private-turnstile-fixture-"));
    try {
      if (mode === "private-on") {
        await writeFile(join(dir, "sitekey"), privateFixtureSitekey, { mode: 0o600 });
        await writeFile(join(dir, "secret"), privateSecret, { mode: 0o600 });
      }
      return createPublicProtection({
        now, source: () => hostname, claimsTurnstileDirectory: dir,
        environment: { ...env, DEPLOYMENT_MODE: "self-host", NODE_ENV: "production",
          SELF_HOST_CLAIMS_TURNSTILE: mode === "private-on" ? "on" : undefined,
          SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME: privateHostname,
          TURNSTILE_SECRET: undefined, TURNSTILE_HOSTNAMES: undefined },
        siteverifyRequest: Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
          privateRequests++;
          const form = init?.body;
          if (url !== "https://challenges.cloudflare.com/turnstile/v0/siteverify" || init?.method !== "POST"
            || init.redirect !== "error" || !(form instanceof URLSearchParams)
            || form.size !== 2 || form.get("secret") !== privateSecret) return Response.json({ success: false });
          const action = /^XXXX\.DUMMY\.TOKEN\.(claims_portal|claims_write)\.[\da-f-]{36}$/u.exec(form.get("response") ?? "")?.[1];
          return Response.json({ success: !!action, action, hostname: wrongHostname ? "other.customer.example" : privateHostname });
        }, { preconnect: fetch.preconnect }),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  })();
  const rosterService = new RosterMeetingService({
    getSession: (database) => rosterGateway.session(database),
    getSystemWorkbookSession: () => ({ query: (sql: string, bindings?: Record<string, unknown>) => db.query(sql, bindings).collect() }),
    resolveWorkspace: async (value) => value === slug ? { dbName: workspaceDb } : null,
    getPepper: () => rosterPepper,
    readQuota: async () => null as never,
    now,
  });
  const api = new Hono<AppBindings>().onError(handleError).use("*", protection.traffic)
    .get("/api/public/announcements/:slug", (c) => c.json({ announcement: null }))
    .route("/", createClaimsPortalRoutes({ service, protection }))
    .route("/", createMeetingRosterRoutes({
      origin: rosterOrigin,
      service: rosterService,
      protection,
      workspaceScope: { async hasCurrentAdminScope() { return false; } },
      requireUser: () => async (_c, next) => next(),
      sourceIp: () => hostname,
    }));
  const link = await service.mintToken({ workspaceDb, slug, rosterId: String(roster), createdBy: "fixture-administrator" });
  return { api, service, rosterService, roster, name, identityCode, link, mode,
    expireSession() { time += SESSION_TTL_MS; },
    rejectPrivateHostname(value: boolean) { wrongHostname = value; },
    get privateRequests() { return privateRequests; },
  };
}

let current: Awaited<ReturnType<typeof seedCase>> | undefined;
const app = new Hono<AppBindings>();
app.get("/__claims_fixture/health", (c) => c.text("ok"));
app.post("/__claims_fixture/reset", async (c) => {
  const mode = c.req.query("mode");
  current = await seedCase(mode === "private-on" || mode === "private-off" ? mode : "hosted");
  const { portalPath, tokenPlaintext } = current.link;
  return c.json({ portalPath, apiPath: `/api/claims-portal/${slug}/${tokenPlaintext}`, name: current.name, identityCode: current.identityCode });
});
app.get("/__claims_fixture/siteverify", c => c.json({ requests: current?.privateRequests ?? 0 }));
app.post("/__claims_fixture/siteverify/:host", c => {
  current?.rejectPrivateHostname(c.req.param("host") === "unregistered");
  return c.body(null, 204);
});
app.post("/__claims_fixture/paper/:stage", async c => {
  if (!current) return c.notFound();
  const { service, roster, identityCode, name } = current;
  const rosterId = String(roster);
  const actor = c.req.param("stage") === "returned" ? "admin" : "fixture-admin";
  const paper = (body: Record<string, unknown>) => service.paper(workspaceDb, actor, "PrivatePaperOperator", { ...body, rosterId });
  await paper({ action: "begin", received: "2024-02-01", zone: "Asia/Shanghai", source: "邮寄",
    creditor: name, identity: identityCode, items: [{ title: "Paper", nature: "ordinary", principal: 33 }] });
  if (["submitted", "returned"].includes(c.req.param("stage"))) {
    const info = await paper({ action: "read" });
    if (!("draft" in info) || !info.draft) throw Error("paper fixture draft missing");
    const id = info.draft.id;
    const bytes = new TextEncoder().encode("synthetic");
    const file = await service.uploadBytes({ workspaceDb, rosterId, paper: { actor, submission: id },
      fileName:"paper.txt", contentType:"text/plain", attachmentType:"other", bytes, byteSize:bytes.length });
    await paper({ action:"submit", id, files:[file.id] });
    if (c.req.param("stage") === "returned") {
      const caller = new ClaimsPortalService({
        getSession: async () => ({ query: (sql, vars) => adminDb.query(sql, vars).collect() }),
      });
      const submission = new StringRecordId(id);
      await caller.paper(workspaceDb, actor, "PrivatePaperOperator", {
        rosterId, id, action: "verify", outcome: "exception", confirm: true, reason: "PrivateExceptionReason",
      });
      await adminDb.query(`
        UPDATE $submission SET portal_stage="accepted", portal_stage_by="admin";
        UPDATE $submission SET portal_stage="under_review", portal_stage_by="admin";
        CREATE claim_decision SET submission_id=$submission, version=1, confirmed_principal=33,
          confirmed_interest=0, confirmed_penalty=0, unconfirmed_amount=0, reason="Confirmed";
      `, { submission }).collect();
      await caller.paper(workspaceDb, actor, "PrivatePaperOperator", { rosterId, action: "add", id, received: "2024-02-02", note: "InternalPaperNote", version: 1, decision: 1, files: [] });
      const result = await paper({ action: "history" });
      if (!("history" in result) || !result.history?.items[0]) throw Error("Missing supplement");
      if (result.history.members?.find(member => member.subject === actor)?.label !== "PrivateWorkspaceName") {
        throw Error("Missing workspace name in admin history");
      }
      await caller.paper(workspaceDb, actor, "PrivateReviewer", {
        action: "dispose", rosterId, id, addition: result.history.items[0].id, decision: 1,
        outcome: "return", reason: "InternalReviewReason", request: "请补交收据",
      });
    }
  }
  return c.body(null, 204);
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
app.post("/__claims_fixture/late-fee", async (c) => {
  if (!current) return c.notFound();
  await db.query(`
    UPSERT bankruptcy_case:current SET
      case_name = "逾期审查费测试案件",
      acceptance_date = "2025-04-01",
      filing_deadline = "2025-07-01",
      supplement_fee_standard = "按补充申报金额分段计收，最低 500 元";
  `).collect();
  return c.json({ feeStandard: "按补充申报金额分段计收，最低 500 元" });
});
app.post("/__claims_fixture/fee-paid", async (c) => {
  if (!current) return c.notFound();
  const [updated] = await db.query<[Array<{ id: unknown }>]>(`
    UPDATE claim_submission SET supplement_fee_status = "paid", supplement_fee_note = "已核对银行缴费回单"
    WHERE roster_id = $roster RETURN id;
  `, { roster: current.roster }).collect();
  if (!updated?.length) return c.body(null, 409);
  return c.body(null, 204);
});
app.post("/__claims_fixture/transfer", async (c) => {
  if (!current) return c.notFound();
  const [submission] = await db.query<[Array<{ id: RecordId; principal?: number }>]>(`
    SELECT id, principal FROM claim_submission WHERE roster_id = $roster LIMIT 1;
  `, { roster: current.roster }).collect();
  const row = submission?.[0];
  if (!row) return c.body(null, 409);
  const transferAmount = typeof row.principal === "number" ? row.principal : 0;
  const transfereeName = "受让方测试有限公司";
  const newCode = `TRANSFER-${crypto.randomUUID().slice(0, 8)}`;
  await adminDb.query(`
    CREATE claim_transfer_record SET
      roster_id = $roster,
      submission_id = $submission,
      original_creditor_name = $origName,
      transferee_name = $transfereeName,
      transferee_identity_code = $newCode,
      transfer_amount = $amount,
      notice_date = "2026-08-01",
      note = "全部债权转让";
  `, { roster: current.roster, submission: row.id, origName: current.name, transfereeName, newCode, amount: transferAmount }).collect();
  const renewed = await current.service.mintToken({ workspaceDb, slug, rosterId: String(current.roster), createdBy: "fixture-administrator" });
  return c.json({
    portalPath: renewed.portalPath,
    apiPath: `/api/claims-portal/${slug}/${renewed.tokenPlaintext}`,
    name: transfereeName,
    identityCode: newCode,
    originalCreditorName: current.name,
    transferAmount,
  });
});
app.post("/__claims_fixture/provisional-voting", async (c) => {
  if (!current) return c.notFound();
  const proof = new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey("raw", new TextEncoder().encode(rosterPepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    new TextEncoder().encode(JSON.stringify(["roster_meeting_gateway", "main", workspaceDb])),
  ));
  const proofHex = Array.from(proof, (b) => b.toString(16).padStart(2, "0")).join("");
  const submissionId = new RecordId("claim_submission", `prov_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`);
  const decisionId = new RecordId("claim_decision", `prov_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`);
  await db.query(`
    UPSERT roster_meeting_gateway:origin SET verifier = crypto::sha256($proof) RETURN NONE;
    UPSERT bankruptcy_case:current SET case_name = "临时表决权测试案件", procedure_type = "liquidation";
    CREATE $submission SET roster_id = $roster, identity_code = $identityCode, status = "submitted",
      portal_stage = "decision_published", principal = 500000,
      claim_items = [{ title: "争议货款", nature: "ordinary", principal: 500000 }];
    CREATE $decision SET submission_id = $submission, version = 1,
      confirmed_principal = 0, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 500000,
      reason = "待确权诉讼，法院临时核定表决权额", temporary_voting_weight = 200000,
      temporary_voting_note = "法院裁定临时确定";
  `, {
    proof: proofHex,
    submission: submissionId,
    decision: decisionId,
    roster: current.roster,
    identityCode: current.identityCode,
  }).collect();
  const rootQuery = { query: (sql: string, bindings?: Record<string, unknown>) => db.query(sql, bindings).collect() };
  const created = await current.rosterService.create(rootQuery, "fixture-admin", {
    title: "临时表决权测试会议",
    scheduled_at: new Date(Date.now() - 60_000).toISOString(),
    ends_at: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    sheet_id: String(provisionalSheetId),
    display_field: "name",
    admission: "direct",
  });
  const [invitation] = await current.rosterService.issue(
    workspaceDb, slug, created.id, [String(current.roster)], "fixture-admin",
  );
  if (!invitation) return c.body(null, 500);
  const poll = await publishPoll(rootQuery, { id: new StringRecordId(created.id) as unknown as RecordId }, {
    title: "审议财产管理方案",
    deadline: new Date(Date.now() + 3_600_000).toISOString(),
    allowChange: true,
    options: [
      { key: "approve", label: "同意" },
      { key: "reject", label: "反对" },
    ],
    matterType: "other",
  });
  const [rows, submissions, decisions] = await db.query<[RosterVotingRow[], CaseClaimSubmissionRow[], CaseClaimDecisionRow[]]>(`
    SELECT id, name, identity_code FROM creditor_roster WHERE id = $roster;
    SELECT id, roster_id, identity_code, claim_items FROM claim_submission WHERE status != 'draft' AND roster_id = $roster;
    SELECT submission_id, version, confirmed_principal, confirmed_interest, confirmed_penalty,
      unconfirmed_amount, temporary_voting_weight, item_decisions FROM claim_decision WHERE submission_id = $submission;
  `, { roster: current.roster, submission: submissionId }).collect();
  const votingSummary = buildRosterMeetingVoting({
    rows,
    hasWeightField: false,
    caseClaims: assembleCaseClaims(submissions, decisions),
  }, [], "ordinary");
  return c.json({
    meetingPath: `/meeting/roster#pass=${encodeURIComponent(invitation.pass)}`,
    code: invitation.code,
    name: current.name,
    meetingId: created.id,
    pollId: poll.id,
    weightBasis: votingSummary.weightBasis,
    temporaryWeightCount: votingSummary.temporaryWeightCount,
  });
});
app.all("/api/*", (c) => {
  if (!current) return c.notFound();
  const url = new URL(c.req.url);
  if (url.pathname === "/api/meeting/roster/stream") return c.body(null, 426);
  if (url.pathname.startsWith("/api/meeting/roster/") && c.req.header("origin") === `http://${hostname}:${port}`) {
    const headers = new Headers(c.req.raw.headers);
    headers.set("origin", rosterOrigin);
    return current.api.fetch(new Request(c.req.raw, { headers }));
  }
  return current.api.fetch(c.req.raw);
});
app.use("/assets/*", serveStatic({ root: webDir }));
app.get("/claims/:slug/:token", () => new Response(current?.mode === "hosted" ? claimsHtml : privateClaimsDocument, {
  headers: { "Referrer-Policy": "no-referrer", "Content-Type": "text/html; charset=utf-8" },
}));
app.get("/meeting/roster", () => new Response(appHtml));
Bun.serve({ hostname, port: Number(port), fetch: app.fetch });
