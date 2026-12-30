import { afterEach, expect, spyOn, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { claimObjectionReceiptNo, formatClaimPortalTime, type ClaimPortalAttachment, type ClaimPortalSubmission, type ClaimPortalSupplement } from "@surreal-ck/shared/claims-portal";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { RecordId, StringRecordId, Surreal } from "surrealdb";
import { Hono } from "hono";
import PDFDocument from "pdfkit";
import {
  defaultAnnouncementRevisionCategory,
  type CreditorAnnouncementChange,
  type CreditorAnnouncementInput,
  type ManagedCreditorAnnouncement,
} from "@surreal-ck/shared/creditor-announcements";
import { materializeWorkspaceMigrationSql } from "../db/workspace-migration-execution";
import { managePaperTasks, paperTasks, requirePaperTask } from "./paper-assignments";
import { paperToday } from "./paper";
import { ClaimsPortalService } from "./service";
import { createClaimsPortalRoutes } from "../routes/claims-portal";
import { createCreditorAnnouncementRoutes } from "../routes/creditor-announcements";
import { createCallerSession } from "../ai/caller-session";
import { createPublicAnnouncementReader } from "../creditor-announcements/public-reader";
import { createPublicProtection } from "../public-entry/protection";
import { handleError } from "../middleware/error";
import { HttpError } from "../http-error";
import type { AppBindings } from "../hono-types";
import type { GetObjectResult } from "./storage";
import {
  loadReconciliation,
  advanceClaimProgress,
  publishClaimDecision,
  reviewClaimDecisionDraft,
  sameRecordActor,
  submitClaimDecisionDraft,
} from "../../../web/src/lib/claims-reconcile";
import type { SurrealConn } from "../../../web/src/lib/surreal";

const binary = process.env.SURREAL_BINARY;
const forkTest = test.skipIf(!binary);
const openClients: Surreal[] = [];
const cleanup: Array<() => void> = [];

afterEach(async () => {
  await Promise.allSettled(openClients.splice(0).map((client) => client.close()));
  for (const stop of cleanup.splice(0)) stop();
});

async function fixture(maxVersion = Number.POSITIVE_INFINITY, runtimeMigrations = false, now?: () => number) {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const key = await exportJWK(publicKey);
  const jwks = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ keys: [{ ...key, kid: "fixture", use: "sig", alg: "ES256" }] }),
  });
  cleanup.push(() => jwks.stop(true));
  const issuer = `http://127.0.0.1:${jwks.port}`;
  const reserve = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = reserve.port;
  reserve.stop(true);
  const password = crypto.randomUUID();
  const processHandle = Bun.spawn(
    [binary!, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "fixture", "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  cleanup.push(() => processHandle.kill());
  const base = `127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    ready = await fetch(`http://${base}/health`).then((res) => res.ok, () => false);
    if (ready || processHandle.exitCode !== null) break;
    await Bun.sleep(50);
  }
  if (!ready) throw new Error("SurrealDB fork did not start");

  const namespace = "main";
  const database = "ws_claims_progress";
  const url = `ws://${base}/rpc`;
  const root = new Surreal();
  openClients.push(root);
  await root.connect(url, { authentication: { username: "fixture", password }, namespace, database });
  const scripts = await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` });
  const query = (sql: string, vars?: Record<string, unknown>) => root.query(sql, vars).collect();
  const apply = async (script: (typeof scripts)[number]) => {
    await query(runtimeMigrations ? await materializeWorkspaceMigrationSql({query}, script) : script.sql);
    if (runtimeMigrations && script.version >= 2) {
      await query("UPSERT schema_version:current CONTENT {version:$version, applied_at:time::now()}", {version:script.version});
    }
  };
  for (const script of scripts.filter((entry) => entry.version <= maxVersion)) await apply(script);
  function sign(access: "admin" | "participant", subject: string = access) {
    return new SignJWT({
      ns: namespace,
      db: database,
      ac: access,
      RL: access === "admin" ? ["Owner"] : ["Editor"],
      email: `${subject}@example.test`,
    })
      .setSubject(subject)
      .setIssuer(issuer)
      .setIssuedAt()
      .setExpirationTime("120s")
      .setProtectedHeader({ alg: "ES256", kid: "fixture" })
      .sign(privateKey);
  }
  async function login(access: "admin" | "participant", subject?: string) {
    const token = await sign(access, subject);
    const client = new Surreal();
    openClients.push(client);
    await client.connect(url);
    await client.authenticate(token);
    return client;
  }
  const objects = new Map<string, GetObjectResult>();
  const service = new ClaimsPortalService({
    now,
    getSession: async () => ({ query: (sql, params) => root.query(sql, params).collect() }),
    resolveWorkspace: async () => ({ dbName: database, name: "测试破产案件" }),
    getPepper: () => "test-claims-portal-pepper-32bytes-min!!",
    getAttachmentConfig: () => ({ accountId: "fixture", accessKeyId: "fixture", secretAccessKey: "fixture", bucket: "fixture", endpoint: "https://fixture.test" }),
    createStorage: () => ({
      async putObject({ key, bytes, contentType }) { objects.set(key, { body: bytes, contentType, contentLength: bytes.byteLength }); },
      async getObject(key) { return objects.get(key)!; },
    }),
    checkDiskSpace: async () => Number.MAX_SAFE_INTEGER,
  });
  const verify = (token: string) => jwtVerify(token, publicKey, { issuer });
  return { root, database, login, service, scripts, objects, sign, verify, url, namespace, apply };
}

forkTest("076：公告发布及更正隔离私有数据，申报门户返回置顶公告摘要", async () => {
  const { root, database, scripts, service, sign, verify, url, namespace } = await fixture(75);
  await root.query(`
    CREATE creditor_roster:own SET name = "测试债权人", identity_code = "PRIVATE-IDENTITY", subject_type = "enterprise";
    CREATE enterprise_ledger:own SET identity_code = "PRIVATE-IDENTITY", principal = 91234.56,
      book_interest = 0, note = "账面密注";
    CREATE claim_submission:own SET roster_id = creditor_roster:own, identity_code = "PRIVATE-IDENTITY",
      status = "draft", principal = 100;
  `).collect();
  const migration = scripts.find(({ version }) => version === 76)!;
  expect(migration.name).toBe("076-creditor-announcements.surql");
  await root.query(migration.sql).collect();
  const loadProof = async () => (await root.query<[string]>(
    "SELECT VALUE secret FROM ONLY creditor_announcement_reader:origin;",
  ))[0];
  const originalProof = await loadProof();
  await root.query(migration.sql).collect();
  expect(await loadProof()).toBe(originalProof);
  for (const script of scripts.filter(({ version }) => version > 76)) {
    await root.query(script.sql).collect();
  }
  expect(await service.getSubmission({ workspaceDb: database, rosterId: "creditor_roster:own" })).toMatchObject({
    submission: { status: "draft", principal: 100 },
  });

  const dbApi = new URL(url);
  dbApi.protocol = "http:";
  dbApi.pathname = `/api/${namespace}/${database}/internal/creditor-announcements`;
  const direct = (proof: string) => fetch(dbApi, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ proof }),
  });
  expect((await direct("invalid")).status).toBe(404);
  const internal = await direct(originalProof);
  expect(internal.status, await internal.text()).toBe(200);

  const slug = "case-a";
  const reader = createPublicAnnouncementReader({ url, namespace, loadProof });
  const app = new Hono<AppBindings>().onError(handleError)
    .use("*", createPublicProtection({ enabled: true, source: () => "127.0.0.1" }).traffic)
    .route("/", createCreditorAnnouncementRoutes({
      workspaceScope: { async resolveCollaborationScope(input) {
        return input.workspaceSlug === slug && input.dbName === database && input.subject === "participant"
          ? { kind: "participant", scope: { db: database, ac: "participant" } } : { kind: "forbidden" };
      } },
      resolveWorkspace: async (value) => value === slug ? { dbName: database } : null,
      publicReader: reader,
      openCallerSession: (token) => createCallerSession(token, { surrealUrl: url, logQueries: false }),
      requireUser: () => async (c, next) => {
        const token = c.req.header("authorization")?.slice("Bearer ".length);
        if (!token) throw new HttpError(401, "oidc-missing", "请登录");
        const { payload } = await verify(token);
        c.set("user", { raw: payload, rawToken: token, subject: payload.sub! });
        await next();
      },
    }))
    .route("/", createClaimsPortalRoutes({ service, getAnnouncementSummary: reader.summary }));
  const publicPath = `/api/public/announcements/${slug}`;
  const adminPath = `/api/workspaces/${slug}/creditor-announcements`;
  const headers = { authorization: `Bearer ${await sign("participant")}`, "content-type": "application/json" };
  const { tokenPlaintext } = await service.mintToken({
    workspaceDb: database, slug, rosterId: "creditor_roster:own", createdBy: "test-mint",
  });
  const portalPath = `/api/claims-portal/${slug}/${tokenPlaintext}`;
  const base: CreditorAnnouncementInput = {
    title: "受理公告", category: "acceptance", case_name: "测试破产案件", debtor_name: "测试债务人",
    body_markdown: "## 申报事项\n请按期报送材料。", filing_deadline: "2098-12-31",
    meeting_preview: "第一次债权人会议将另行通知", contact_info: "010-00000000",
  };
  async function create(input: typeof base) {
    const response = await app.request(adminPath, { method: "POST", headers, body: JSON.stringify(input) });
    expect(response.status).toBe(201);
    return (await response.json() as { announcement: ManagedCreditorAnnouncement }).announcement;
  }
  function change(row: ManagedCreditorAnnouncement, changeInput: CreditorAnnouncementChange) {
    return app.request(`${adminPath}/${encodeURIComponent(row.id)}/actions`, {
      method: "POST", headers, body: JSON.stringify({ expected_updated_at: row.updated_at, change: changeInput }),
    });
  }
  async function apply(row: ManagedCreditorAnnouncement, changeInput: CreditorAnnouncementChange) {
    const response = await change(row, changeInput);
    expect(response.status).toBe(200);
    return (await response.json() as { announcement: ManagedCreditorAnnouncement }).announcement;
  }
  const publicList = () => app.request(publicPath).then((response) => response.json());
  expect((await app.request(adminPath)).status).toBe(401);
  expect((await app.request(adminPath.replace(slug, "other-case"), { headers })).status).toBe(403);
  expect(await publicList()).toEqual({ announcements: [] });
  const emptyMeetings = await app.request(`${adminPath}/progress`, { headers });
  expect(emptyMeetings.status).toBe(200);
  expect(await emptyMeetings.json()).toMatchObject({ progress: {
    rosterMeetingCount: 0, openRosterMeetingCount: 0, latestOpenMeeting: null,
  } });

  const draft = await create(base);
  expect(draft).toMatchObject({ status: "draft", pinned: false, version: 1, published_at: null });
  await create({ ...base, title: "未发布草稿" });
  const edited = await apply(draft, {
    action: "edit", content: { ...base, title: "已编辑的受理公告", contact_info: null },
  });
  expect(edited.contact_info).toBeNull();
  expect(await publicList()).toEqual({ announcements: [] });
  const first = await apply(edited, { action: "publish" });
  const pinned = await apply(first, { action: "pin", pinned: true });
  expect((await change(first, { action: "archive" })).status).toBe(409);

  const accidentalLink = `https://example.test/claims/${slug}/${tokenPlaintext}`;
  const rejected = await app.request(adminPath, { method: "POST", headers, body: JSON.stringify({ ...base, contact_info: accidentalLink }) });
  expect(rejected.status).toBe(400);
  await root.query(`
    CREATE creditor_announcement:direct SET title = "后来公告", case_name = $caseName, debtor_name = $debtor,
      category = "general", status = "published", published_at = time::now(), body_markdown = $body;
  `, { caseName: base.case_name, debtor: base.debtor_name, body: `错误粘贴 [专属链接](${accidentalLink})` }).collect();

  const list = await publicList();
  expect(list).toEqual({ announcements: [
    {
      ...base, title: edited.title, contact_info: null, pinned: true, version: 1, published_at: expect.any(String),
    },
    {
      title: "后来公告", category: "general", case_name: base.case_name, debtor_name: base.debtor_name,
      body_markdown: "错误粘贴 [专属链接](［专属申报链接已隐藏］)", filing_deadline: null,
      meeting_preview: null, contact_info: null, pinned: false, version: 1, published_at: expect.any(String),
    },
  ] });
  for (const privateValue of ["未发布草稿", "PRIVATE-IDENTITY", "账面密注", "created_by", "token_hash", tokenPlaintext]) {
    expect(JSON.stringify(list)).not.toContain(privateValue);
  }

  const content = { ...base, category: "correction" as const, title: "受理更正公告", contact_info: "010-88888888" };
  const revisions = await Promise.all([change(pinned, { action: "revise", content }), change(pinned, { action: "revise", content })]);
  expect(revisions.map((response) => response.status).sort()).toEqual([200, 409]);
  const corrected = (await revisions.find((response) => response.ok)!.json() as { announcement: ManagedCreditorAnnouncement }).announcement;
  expect(corrected).toMatchObject({ status: "published", category: "correction", version: 2, pinned: true });
  expect((await app.request(adminPath, { headers }).then((response) => response.json())))
    .toMatchObject({ announcements: expect.arrayContaining([{ ...pinned, status: "archived", pinned: false, updated_at: expect.any(String) }]) });
  expect(await publicList()).toMatchObject({ announcements: [{ title: corrected.title, version: 2 }, { title: "后来公告" }] });

  const summary = {
    title: content.title, case_name: content.case_name, debtor_name: content.debtor_name, filing_deadline: content.filing_deadline,
    meeting_preview: content.meeting_preview, contact_info: content.contact_info, path: `/announcements/${slug}`,
  };
  expect(await app.request(`${publicPath}?summary=1`).then((response) => response.json())).toEqual({ announcement: summary });
  const open = await app.request(`${portalPath}/session`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "测试债权人", identityCode: "PRIVATE-IDENTITY" }),
  });
  expect(open.status).toBe(200);
  const session = await open.json() as { sessionToken: string };
  expect(session).toMatchObject({ announcement: summary });
  const authorization = `Bearer ${session.sessionToken}`;
  const readPortal = () => app.request(`${portalPath}/submission`, { headers: { authorization } }).then((response) => response.json());
  expect(await readPortal()).toMatchObject({ announcement: summary });
  const saved = await app.request(`${portalPath}/submission`, {
    method: "PUT", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ principal: 150 }),
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ announcement: summary });

  await root.query(`
    CREATE creditor_roster:waiting SET name = "待补正债权人", identity_code = "WAITING", subject_type = "enterprise";
    CREATE creditor_roster:reviewing SET name = "待定债权人", identity_code = "REVIEWING", subject_type = "enterprise";
    CREATE creditor_roster:decided SET name = "已有结论债权人", identity_code = "DECIDED", subject_type = "enterprise";
    CREATE claim_submission:waiting SET roster_id = creditor_roster:waiting, identity_code = "WAITING", status = "needs_info";
    CREATE claim_submission:reviewing SET roster_id = creditor_roster:reviewing, identity_code = "REVIEWING", status = "submitted";
    CREATE claim_submission:decided SET roster_id = creditor_roster:decided, identity_code = "DECIDED",
      status = "submitted", portal_stage = "under_review";
    CREATE user:fixture_admin SET subject = "admin", email = "admin@example.test", kind = "human", is_admin = true;
    CREATE roster_meeting:first SET title = "第一次会议", roster_sheet = sheet:fixture, display_field = "name",
      status = "closed", admission = "direct", created_by = "admin", scheduled_at = d"2026-10-20T09:00:00Z";
    CREATE roster_meeting:second SET title = "第二次会议", roster_sheet = sheet:fixture, display_field = "name",
      status = "open", admission = "direct", created_by = "admin", scheduled_at = d"2026-11-20T09:00:00Z";
    CREATE roster_meeting:expired SET title = "已到期会议", roster_sheet = sheet:fixture, display_field = "name",
      status = "open", admission = "direct", created_by = "admin", scheduled_at = time::now() - 2h, ends_at = time::now() - 1h;
  `).collect();
  const admin = await createCallerSession(await sign("admin"), { surrealUrl: url, logQueries: false });
  openClients.push(admin);
  for (const version of [1, 2]) {
    await admin.query(`CREATE claim_decision SET submission_id = claim_submission:decided, version = $version,
      confirmed_principal = 100, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 10, reason = "测试结论";`, { version }).collect();
  }
  const progress = await app.request(`${adminPath}/progress`, { headers });
  expect(progress.status).toBe(200);
  expect(await progress.json()).toEqual({ progress: {
    publishedAnnouncements: 2, latestFilingDeadline: base.filing_deadline, rosterSize: 4,
    externalSubmitted: 3, needsInfo: 1, pendingDecision: 1, publishedDecisions: 1, rosterMeetingCount: 3, openRosterMeetingCount: 1,
    latestOpenMeeting: { title: "第二次会议", scheduledAt: expect.stringMatching(/^2026-11-20T09:00:00/) },
  } });

  const unpinned = await apply(corrected, { action: "pin", pinned: false });
  expect(await publicList()).toMatchObject({ announcements: [{ title: corrected.title }, { title: "后来公告" }] });
  const unpublished = await apply(unpinned, { action: "unpublish" });
  expect(unpublished).toMatchObject({ status: "draft", pinned: false, published_at: null });
  await apply(unpublished, { action: "archive" });
  const latestSummary = { title: "后来公告", path: `/announcements/${slug}` };
  expect(await readPortal()).toMatchObject({ announcement: latestSummary });
  const form = new FormData();
  form.set("attachmentType", "contract");
  form.set("file", new File(["测试材料"], "合同.pdf", { type: "application/pdf" }));
  expect((await app.request(`${portalPath}/attachments`, { method: "POST", headers: { authorization }, body: form })).status).toBe(200);
  const submitted = await app.request(`${portalPath}/submission/submit`, {
    method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ principal: 150 }),
  });
  expect(submitted.status).toBe(200);
  expect(await submitted.json()).toMatchObject({ announcement: latestSummary });
  expect(await app.request("/api/public/announcements/nonexistent").then((response) => response.json())).toEqual({ announcements: [] });

  const resolution = await apply(await create({ ...base, category: "resolution", title: "会议决议公告" }), { action: "publish" });
  const amended = await apply(resolution, {
    action: "revise",
    content: { ...base, category: defaultAnnouncementRevisionCategory(resolution.category), title: "会议决议公告更正版" },
  });
  const publicResolution = await publicList() as { announcements: Array<Pick<ManagedCreditorAnnouncement, "title" | "category" | "version">> };
  expect(publicResolution.announcements.filter(({ category }) => category === "resolution")).toMatchObject([
    { title: amended.title, category: "resolution", version: 2 },
  ]);
  expect(defaultAnnouncementRevisionCategory("acceptance")).toBe("correction");
}, 30000);

forkTest("升级已有工作区：保留申报与补正历史，并处理 v1 重复有效链接", async () => {
  const { root, database, service, scripts } = await fixture(63);
  await root.query(`
    CREATE creditor_roster:legacy SET name = "旧名册", identity_code = "LEGACY", subject_type = "enterprise";
    CREATE claim_submission:legacy SET roster_id = creditor_roster:legacy, identity_code = "LEGACY",
      status = "needs_info", submitted_at = d"2025-03-01T00:00:00Z";
    CREATE claim_supplement:legacy SET submission_id = claim_submission:legacy, direction = "manager_request",
      body = "历史补正", actor = "历史管理人", created_at = d"2025-03-02T00:00:00Z";
    CREATE claim_supplement:legacy_reply SET submission_id = claim_submission:legacy, direction = "creditor_reply",
      body = "历史回复", actor = "旧名册", created_at = d"2025-03-03T00:00:00Z";
    CREATE claim_access_token:older SET roster_id = creditor_roster:legacy, token_hash = "older-fixture",
      status = "active", created_at = d"2025-03-01T00:00:00Z";
    CREATE claim_access_token:newer SET roster_id = creditor_roster:legacy, token_hash = "newer-fixture",
      status = "active", created_at = d"2025-03-02T00:00:00Z";
  `).collect();
  for (const script of scripts.filter((entry) => entry.version > 63)) {
    await root.query(script.sql).collect();
  }
  const result = await service.getSubmission({ workspaceDb: database, rosterId: "creditor_roster:legacy" });
  expect(result.progress).toEqual({
    stage: "needs_info",
    events: [
      { stage: "submitted", actor: "本人", createdAt: "2025-03-01T00:00:00.000Z" },
      { stage: "creditor_reply", actor: "本人", createdAt: "2025-03-03T00:00:00.000Z" },
    ],
  });
  expect(result.supplements).toMatchObject([
    { body: "历史补正", actor: "管理人", dueAt: null }, { body: "历史回复", actor: "旧名册" },
  ]);
  const tokens = await service.listTokens({ workspaceDb: database });
  expect(tokens.filter((entry) => entry.status === "active").map((entry) => entry.id))
    .toEqual(["claim_access_token:newer"]);
}, 30000);

forkTest("安装债权模板包后可编辑补正话术，重新播种保留自定义内容", async () => {
  const { root, login } = await fixture();
  const [pack] = await loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims"] });
  await root.query(pack!.sql).collect();
  const admin = await login("admin");
  await admin.query(`UPDATE claim_supplement_template SET body = "本案定制问法" WHERE key = "contract";`).collect();
  await root.query(pack!.sql).collect();
  const [rows] = await admin.query<[{ body: string }[]]>(
    `SELECT body FROM claim_supplement_template WHERE key = "contract";`,
  ).collect();
  expect(rows).toEqual([{ body: "本案定制问法" }]);
}, 30000);

forkTest("075 增量升级保留历史申报、附件与名册，可更新旧版待补正记录", async () => {
  const { root, database, service, scripts } = await fixture(74);
  await root.query(`
    CREATE creditor_roster:legacy SET name = "旧个人", identity_code = "LEGACY", subject_type = "person";
    CREATE claim_submission:legacy SET roster_id = creditor_roster:legacy, identity_code = "LEGACY", status = "needs_info",
      principal = 100, penalty = 5, statement = "旧申报说明", submitted_at = d"2025-03-01T00:00:00Z",
      interest_start = d"2025-01-01T00:00:00Z", interest_end = d"2025-03-01T00:00:00Z", interest_method = "simple",
      rate_segments = [{ start: "2025-01-01", end: "2025-03-01", annual_rate: 0.05 }];
    CREATE claim_attachment:legacy SET submission_id = claim_submission:legacy, attachment_type = "judgment",
      file_name = "裁判文书.pdf", content_type = "application/pdf", byte_size = 20,
      storage_key = "fixture/legacy.pdf", uploaded_at = time::now();
  `).collect();
  const input = { workspaceDb: database, rosterId: "creditor_roster:legacy" };
  const migration = scripts.find(({ version }) => version === 75)!;
  expect(migration.name).toBe("075-claims-portal-multiclaim.surql");
  await root.query(migration.sql).collect();
  await root.query(migration.sql).collect();
  for (const script of scripts.filter(({ version }) => version > 75)) {
    await root.query(script.sql).collect();
  }
  const before = await service.getSubmission(input);
  expect(before).toMatchObject({
    submission: { id: "claim_submission:legacy", status: "needs_info", principal: 100, penalty: 5, statement: "旧申报说明" },
    attachments: [{ id: "claim_attachment:legacy", attachmentType: "judgment" }],
  });

  const [legacy, individual] = await root.query<[string[], string[]]>(`
    SELECT VALUE subject_type FROM creditor_roster:legacy;
    CREATE creditor_roster:individual SET name = "新个人", identity_code = "IND", subject_type = "individual" RETURN VALUE subject_type;
  `).collect();
  expect(legacy).toEqual(["person"]);
  expect(individual).toEqual(["individual"]);
  await expect(root.query(`CREATE claim_submission SET roster_id = creditor_roster:legacy, identity_code = "LEGACY", status = "draft";`).collect())
    .rejects.toThrow();
  await expect(root.query("UPDATE claim_submission:legacy SET fixed_interest = -1;").collect()).rejects.toThrow();
  expect(await service.submit({ ...input, draft: {
    claim_items: [{ title: "补正后本金", nature: "other", principal: 110, fixed_interest: 8 }],
  } })).toMatchObject({ id: "claim_submission:legacy", status: "needs_info", principal: 110, fixedInterest: 8, submittedAt: before.submission?.submittedAt });
  expect((await service.getSubmission(input)).attachments).toEqual(before.attachments);
}, 30000);

forkTest("门户接口保存多笔草稿、上传多格式、重新提交并锁定已终结申报", async () => {
  const { root, database, login, service, objects, sign, verify } = await fixture();
  const rosterId = "creditor_roster:own";
  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "逐笔申报测试案", acceptance_date = "2025-04-01";
    CREATE creditor_roster:own SET name = "测试债权人", identity_code = "OWN", subject_type = "enterprise";
  `).collect();
  const mint = await service.mintToken({ workspaceDb: database, slug: "case-a", createdBy: "admin", rosterId });
  const app = createClaimsPortalRoutes({ service, workspaceScope: {
    async hasCurrentAdminScope({ subject, dbName }) {
      return dbName === database && subject === "admin";
    },
  }, requireUser: () => async (c, next) => {
    const token = c.req.header("authorization")?.slice("Bearer ".length);
    if (!token) throw new HttpError(401, "oidc-missing", "请登录");
    const { payload } = await verify(token);
    c.set("user", { raw: payload, rawToken: token, subject: payload.sub! });
    await next();
  } }).onError(handleError);
  const base = `/api/claims-portal/case-a/${mint.tokenPlaintext}`;
  const open = await app.request(`${base}/session`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "测试债权人", identityCode: "OWN" }),
  });
  expect(open.status).toBe(200);
  const authorization = `Bearer ${(await open.json()).sessionToken}`;
  const read = () => app.request(`${base}/submission`, { headers: { authorization } });
  const submit = (body: unknown, draft = false) => app.request(`${base}/submission${draft ? "" : "/submit"}`, {
    method: draft ? "PUT" : "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const upload = (fileName: string, mime: string, type: string, content: BlobPart = "测试材料") => {
    const form = new FormData();
    form.set("attachmentType", type);
    form.set("file", new File([content], fileName, { type: mime }));
    return app.request(`${base}/attachments`, { method: "POST", headers: { authorization }, body: form });
  };
  const claimItems = [
    { title: "设备货款", nature: "subordinated", principal: 100.05, fixed_interest: 10.25, penalty: 2.50,
      interest_start: "2025-01-01", interest_end: "2025-05-01", annual_rate: 0.04 },
    { title: "工程款", nature: "construction_priority", principal: 300.20, fixed_interest: 20, penalty: 5, priority_claim: "工程价款优先权", note: "截至受理日" },
  ];
  const cappedItems = [{ ...claimItems[0], interest_end: "2025-04-01" }, claimItems[1]];
  const payload = { claim_items: claimItems, principal: 9, fixed_interest: 8, penalty: 7, statement: "共两笔债权" };
  const saved = await submit(payload, true);
  expect(saved.status).toBe(200);
  const draft = (await saved.json() as { submission: ClaimPortalSubmission }).submission;
  expect(draft).toMatchObject({ status: "draft", principal: 400.25, fixedInterest: 30.25, penalty: 7.5, rateSegments: null, claimItems: cappedItems });
  expect(draft.updatedAt).toBeTruthy();
  const missing = await submit(payload);
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({ error: { code: "claims-submit-needs-attachment", message: "请至少上传一份申报附件后再提交" } });

  for (const [name, mime] of [["材料.xlsx.html", "application/octet-stream"], ["材料.XLSX", "text/html"]]) {
    const invalid = await upload(name, mime, "other");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "claims-attachment-mime-invalid" } });
  }
  const disguised = await upload("伪装.txt", "text/plain", "other", new Uint8Array([0x50, 0x4b, 3, 4]));
  expect(disguised.status).toBe(400);
  expect(await disguised.json()).toMatchObject({ error: { code: "claims-attachment-text-invalid" } });
  expect(objects.size).toBe(0);

  const accepted = [
    ["合同.pdf", "application/pdf", "contract", "application/pdf"],
    ["截图.png", "image/png", "other", "image/png"],
    ["裁判文书.jpeg", "image/jpeg", "judgment", "image/jpeg"],
    ["发票.JPG", "image/jpg", "invoice", "image/jpeg"],
    ["合同.DOCX", "", "contract", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["对账.XLSX", "application/octet-stream", "statement", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["回单.xls", "application/vnd.ms-excel", "invoice", "application/vnd.ms-excel"],
    ["名册.csv", "text/plain", "statement", "text/csv"],
    ["情况说明.txt", "text/plain", "other", "text/plain"],
  ] as const;
  for (const [name, mime, type, canonical] of accepted) {
    const response = await upload(name, mime, type);
    expect({ name, status: response.status }).toEqual({ name, status: 200 });
    expect(await response.json()).toMatchObject({ attachment: { fileName: name, contentType: canonical, attachmentType: type } });
  }
  expect([...objects.values()].map((object) => object.contentType)).toEqual(accepted.map((entry) => entry[3]));

  const incomplete = await submit({ ...payload, claim_items: [...claimItems, { nature: "secured" }] });
  expect(incomplete.status).toBe(400);
  expect(await incomplete.json()).toMatchObject({ error: { code: "claims-submit-incomplete" } });
  for (const amounts of [{}, { principal: 0, fixed_interest: 0, penalty: 0 }]) {
    const empty = await submit({ claim_items: [...claimItems, { title: "未填写金额", nature: "ordinary", ...amounts }] });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: {
      code: "claims-submit-incomplete", message: "第 3 笔债权请至少填写一项大于 0 的金额",
    } });
  }
  const first = await submit(payload);
  expect(first.status).toBe(200);
  const receipt = (await first.json() as { submission: ClaimPortalSubmission }).submission;
  expect(receipt).toMatchObject({ id: draft.id, status: "submitted", portalStage: "submitted", claimItems: cappedItems });
  const submission = new StringRecordId(receipt.id!);
  const admin = await login("admin");
  await admin.query(`CREATE claim_supplement SET submission_id = $submission, direction = "manager_request",
    body = "请补充工资款", actor = "管理人", created_at = time::now();`, { submission }).collect();
  const interestOnly = { title: "逾期利息", nature: "ordinary", fixed_interest: 12.5 };
  const penaltyOnly = { title: "违约金", nature: "ordinary", penalty: 5 };
  const amended = await submit({ claim_items: [...claimItems, interestOnly, penaltyOnly] });
  expect(amended.status).toBe(200);
  const amendedItems = [...cappedItems, { ...interestOnly, principal: 0 }, { ...penaltyOnly, principal: 0 }];
  expect(await amended.json()).toMatchObject({ submission: {
    id: receipt.id, status: "submitted", portalStage: "needs_info", submittedAt: receipt.submittedAt,
    principal: 400.25, fixedInterest: 42.75, penalty: 12.5, claimItems: amendedItems, rateSegments: null,
  } });
  const view = await read();
  const data = await view.json() as { submission: ClaimPortalSubmission; attachments: ClaimPortalAttachment[]; progress: { events: { stage: string }[] } };
  expect(data.attachments).toHaveLength(accepted.length);
  expect(data.submission.submittedAt).toBe(receipt.submittedAt);
  expect(Date.parse(data.submission.updatedAt!)).toBeGreaterThan(Date.parse(receipt.updatedAt!));
  expect(data.progress.events.map(({ stage }) => stage)).toEqual(["submitted", "accepted", "needs_info"]);
  expect(JSON.stringify(data)).not.toContain("storageKey");

  const adminHeaders = { authorization: `Bearer ${await sign("admin")}` };
  for (const attachment of data.attachments) {
    const response = await app.request(
      `/api/workspaces/case-a/claims-portal/attachments/${encodeURIComponent(attachment.id!)}/download`,
      { headers: adminHeaders },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(attachment.contentType);
    expect(response.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent(attachment.fileName!)}`);
    expect(await response.text()).toBe("测试材料");
  }

  await admin.query(`
    UPDATE $submission SET portal_stage = "under_review", portal_stage_by = "管理人";
    CREATE claim_decision SET submission_id = $submission, version = 1, confirmed_principal = 400.25,
      confirmed_interest = 42.75, confirmed_penalty = 12.5, unconfirmed_amount = 0, reason = "已审查";
    UPDATE $submission SET portal_stage = "final", portal_stage_by = "管理人";
  `, { submission }).collect();
  for (const response of [await submit(payload), await upload("回单.csv", "text/csv", "invoice")]) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "claims-submission-locked" } });
  }
  expect(await (await read()).json()).toMatchObject({ submission: { principal: 400.25, claimItems: amendedItems, portalStage: "final" } });
  expect(objects.size).toBe(accepted.length);
}, 30000);

forkTest("门户进度和补正：真实 fork 的角色权限、追加记录、附件归属与幂等提交", async () => {
  const { root, database, login, service } = await fixture();
  await root.query(`
    CREATE creditor_roster:own SET name = "测试债权人", identity_code = "OWN", subject_type = "enterprise";
    CREATE creditor_roster:other SET name = "另一债权人", identity_code = "OTHER", subject_type = "enterprise";
    CREATE claim_submission:own SET roster_id = creditor_roster:own, identity_code = "OWN", principal = 500, status = "draft";
    CREATE claim_submission:other SET roster_id = creditor_roster:other, identity_code = "OTHER", status = "submitted";
    CREATE claim_attachment:own SET submission_id = claim_submission:own, attachment_type = "contract",
      file_name = "own.pdf", content_type = "application/pdf", byte_size = 20,
      storage_key = "sample/internal/own.pdf", uploaded_at = time::now();
    CREATE claim_attachment:other SET submission_id = claim_submission:other, attachment_type = "contract",
      file_name = "other.pdf", content_type = "application/pdf", byte_size = 20,
      storage_key = "sample/internal/other.pdf", uploaded_at = time::now();
  `).collect();
  const input = { workspaceDb: database, rosterId: "creditor_roster:own" };
  await service.submit(input);
  await service.submit(input);
  await expect(service.saveDraft({ ...input, draft: { principal: 10 } }))
    .rejects.toMatchObject({ status: 409 });

  const admin = await login("admin");
  const participant = await login("participant");
  await admin.query(`
    CREATE claim_supplement:own SET submission_id = claim_submission:own, direction = "manager_request",
      body = "请补材料", actor = "内部管理人", created_at = time::now(), due_at = d"2027-01-10T12:00:00Z";
    CREATE claim_supplement:other SET submission_id = claim_submission:other, direction = "manager_request",
      body = "其他人材料", actor = "内部管理人", created_at = time::now();
  `).collect();
  const [visible] = await participant.query<[{ stage: string }[]]>(
    "SELECT stage, created_at FROM claim_progress_event WHERE submission_id = claim_submission:own ORDER BY created_at;",
  ).collect();
  expect(visible.map((row) => row.stage)).toEqual(["submitted", "accepted", "needs_info"]);
  const [denied] = await participant.query(`
    CREATE claim_progress_event SET submission_id = claim_submission:own, stage = "final", actor = "participant";
  `).collect().catch(() => [[]]);
  expect(denied).toEqual([]);
  const [deniedSupplement] = await participant.query(`
    CREATE claim_supplement SET submission_id = claim_submission:own, direction = "manager_request",
      body = "不应写入", actor = "participant", created_at = time::now();
  `).collect().catch(() => [[]]);
  expect(deniedSupplement).toEqual([]);

  const reply = { ...input, requestId: "claim_supplement:own", body: "材料随附" };
  await expect(service.addCreditorSupplementReply({ ...reply, attachmentIds: ["claim_attachment:other"] }))
    .rejects.toMatchObject({ status: 400 });
  await expect(service.addCreditorSupplementReply({ ...reply, requestId: "claim_supplement:other" }))
    .rejects.toMatchObject({ status: 400 });
  const before = await service.getSubmission(input);
  const invite = await service.mintToken({ workspaceDb: database, slug: "case-a", rosterId: input.rosterId, createdBy: "admin" });
  const session = await service.openSession({
    workspaceDb: database, slug: "case-a", tokenPlaintext: invite.tokenPlaintext, name: "测试债权人", identityCode: "OWN",
  });
  const app = createClaimsPortalRoutes({ service }).onError(handleError);
  const path = `/api/claims-portal/case-a/${invite.tokenPlaintext}/submission`;
  const headers = { authorization: `Bearer ${session.sessionToken}`, "Content-Type": "application/json" };
  await Bun.sleep(5);
  const response = await app.request(path + "/supplement", {
    method: "POST", headers, body: JSON.stringify({
      body: reply.body, requestId: reply.requestId, attachmentIds: ["claim_attachment:own"],
    }),
  });
  expect(response.status).toBe(200);
  const { supplement: saved } = await response.json() as { supplement: ClaimPortalSupplement };
  const read = await app.request(path, { headers });
  expect(read.status).toBe(200);
  const result = await read.json() as Awaited<ReturnType<ClaimsPortalService["getSubmission"]>>;
  const [[persisted]] = await root.query<[[{ updated_at: unknown }]]>(
    "SELECT updated_at FROM claim_submission:own;",
  ).collect();
  expect(Date.parse(result.submission!.updatedAt!)).toBeGreaterThan(Date.parse(before.submission!.updatedAt!));
  expect(Date.parse(String(persisted.updated_at))).toBeGreaterThanOrEqual(Date.parse(saved.createdAt!));
  expect(result.submission?.submittedAt).toBe(before.submission?.submittedAt);
  expect(result.progress.stage).toBe("needs_info");
  expect(result.progress.events).toEqual([
    ...before.progress.events,
    { stage: "creditor_reply", actor: "本人", createdAt: saved.createdAt },
  ]);
  expect(result.supplements).toHaveLength(2);
  expect(result.supplements[0]).toMatchObject({ dueAt: "2027-01-10T12:00:00.000Z", actor: "管理人" });
  expect(result.supplements[1]).toMatchObject({
    requestId: "claim_supplement:own",
    attachmentIds: ["claim_attachment:own"],
  });
  expect(JSON.stringify(result)).not.toContain("内部管理人");

  const drawText = spyOn(PDFDocument.prototype, "text");
  try {
    const pdf = await app.request(path + ".pdf", { headers });
    expect(pdf.status).toBe(200);
    const lines = drawText.mock.calls.map(([line]) => line);
    expect(lines).toContain(`最近更新时间：${formatClaimPortalTime(result.submission?.updatedAt)} (UTC+8)`);
    expect(lines).toContain(`${formatClaimPortalTime(saved.createdAt)} (UTC+8) · 补正回复 · 本人`);
  } finally {
    drawText.mockRestore();
  }

  // 模拟管理人在债权人写入前刚结案，查询到的旧状态不能留下孤立的回复。
  const closingService = new ClaimsPortalService({ getSession: async () => ({ async query(sql, vars) {
    if (sql.includes("INSERT INTO claim_supplement")) await root.query('UPDATE claim_submission:own SET status = "closed";').collect();
    return root.query(sql, vars).collect();
  } }) });
  await expect(closingService.addCreditorSupplementReply(reply)).rejects.toMatchObject({ status: 409 });
  expect((await service.getSubmission(input)).supplements).toHaveLength(2);
}, 30000);

forkTest("留存 PDF 只含会话本人提出的异议，令牌作废后拒绝下载", async () => {
  const { root, database, service, login } = await fixture();
  await root.query(`
    CREATE creditor_roster:own SET name = "张三", identity_code = "OWN", subject_type = "enterprise";
    CREATE creditor_roster:other SET name = "李四", identity_code = "OTHER", subject_type = "enterprise";
    CREATE claim_submission:own SET roster_id = creditor_roster:own, identity_code = "OWN",
      status = "submitted", portal_stage = "under_review", principal = 100,
      statement = "本人申报材料", manager_note = "内部笔记";
    CREATE claim_submission:other SET roster_id = creditor_roster:other, identity_code = "OTHER",
      status = "submitted", portal_stage = "under_review", statement = "他人申报材料";
    CREATE claim_decision SET submission_id = claim_submission:own, version = 1, reason = "首次公开理由",
      confirmed_principal = 80, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 20;
    CREATE claim_decision SET submission_id = claim_submission:own, version = 2, reason = "修订公开理由",
      confirmed_principal = 100, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0;
    CREATE claim_decision SET submission_id = claim_submission:other, version = 1, reason = "他人审查理由",
      confirmed_principal = 50, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0;
    CREATE claim_objection:own_self SET target_submission_id = claim_submission:own, objector_roster_id = creditor_roster:own,
      objector_name = "张三", kind = "self", grounds = "本人申报金额有异议", created_at = d"2026-12-01T03:00:00Z";
    CREATE claim_objection:own_cross SET target_submission_id = claim_submission:other, objector_roster_id = creditor_roster:own,
      objector_name = "张三", kind = "cross_creditor", grounds = "本人对他户申报有异议", created_at = d"2026-12-01T02:00:00Z";
    CREATE claim_objection:incoming SET target_submission_id = claim_submission:own, objector_roster_id = creditor_roster:other,
      objector_name = "李四", kind = "cross_creditor", grounds = "他人针对本人申报的理由";
    CREATE claim_objection:other_self SET target_submission_id = claim_submission:other, objector_roster_id = creditor_roster:other,
      objector_name = "李四", kind = "self", grounds = "他人针对自己申报的理由";
  `).collect();
  const admin = await login("admin");
  await admin.query(`UPDATE claim_objection:own_cross SET status = "litigation_pending",
    lawsuit_case_no = "测试确权案号", manager_reply = "已转确权诉讼", replied_at = d"2026-12-02T02:00:00Z";`).collect();
  const mint = (rosterId: string) => service.mintToken({ workspaceDb: database, slug: "case-a", createdBy: "admin", rosterId });
  const own = await mint("creditor_roster:own");
  const other = await mint("creditor_roster:other");
  const opened = await service.openSession({
    workspaceDb: database, slug: "case-a", tokenPlaintext: own.tokenPlaintext, name: "张三", identityCode: "OWN",
  });
  const app = createClaimsPortalRoutes({ service }).onError(handleError);
  const path = (token: string) => `/api/claims-portal/case-a/${token}/submission.pdf`;
  const request = { headers: { authorization: `Bearer ${opened.sessionToken}` } };
  expect((await app.request(path(own.tokenPlaintext))).status).toBe(401);
  expect((await app.request(path(other.tokenPlaintext), request)).status).toBe(401);
  const drawText = spyOn(PDFDocument.prototype, "text");
  try {
    const pdf = await app.request(path(own.tokenPlaintext), request);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toBe(
      `attachment; filename="claim-receipt-CLM-own.pdf"; filename*=UTF-8''${encodeURIComponent("申报回执-CLM-own.pdf")}`,
    );
    expect(pdf.headers.get("cache-control")).toContain("no-store");
    expect(new TextDecoder().decode((await pdf.bytes()).subarray(0, 5))).toBe("%PDF-");
    const lines = drawText.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.startsWith("OBJ-"))).toEqual([
      "OBJ-own_cross · 本人提出 · 确权诉讼中",
      "OBJ-own_self · 本人提出 · 待复核",
    ]);
    expect(lines.filter((line) => /^第 \d+ 版/u.test(line)).map((line) => line.split(" · ")[0])).toEqual(["第 2 版", "第 1 版"]);
    expect(lines).toEqual(expect.arrayContaining([
      "申报说明：本人申报材料", "理由：首次公开理由", "理由：修订公开理由",
      "关联申报 CLM-****ther · 2026-12-01 10:00:00 (UTC+8)",
      "异议书面理由：本人对他户申报有异议", "异议书面理由：本人申报金额有异议",
      "关联诉讼案号：测试确权案号", "管理人回复：已转确权诉讼", "复核时间：2026-12-02 10:00:00 (UTC+8)",
    ]));
    const localized = await app.request(path(own.tokenPlaintext), {
      headers: { ...request.headers, "X-Display-Time-Zone": "America/Phoenix" },
    });
    expect(localized.status).toBe(200);
    const localizedLines = drawText.mock.calls.slice(lines.length).map(([line]) => String(line));
    expect(localizedLines).toContain("复核时间：2026-12-01 19:00:00 (GMT-07:00)");
    expect(localizedLines.join("\n")).not.toContain("(UTC+8)");
    expect(lines.join("\n")).not.toMatch(/他人申报材料|他人审查理由|他人针对|内部笔记|CLM-other/u);
  } finally {
    drawText.mockRestore();
  }
  await service.revokeToken({ workspaceDb: database, tokenId: own.tokenId, actor: "admin" });
  expect((await app.request(path(own.tokenPlaintext), request)).status).toBe(401);
}, 30000);

forkTest("批量 CSV、换发、独立作废和真实配额回滚", async () => {
  const { root, database, service } = await fixture();
  const primary = "creditor_roster:own";
  const other = "creditor_roster:other";
  await root.query(`
    CREATE creditor_roster:own SET name = "=样本", identity_code = "OWN", subject_type = "enterprise";
    CREATE creditor_roster:other SET name = "其他", identity_code = "OTHER", subject_type = "enterprise";
  `).collect();
  const app = createClaimsPortalRoutes({
    service,
    workspaceScope: { async hasCurrentAdminScope({ subject, dbName }) {
      return dbName === database && subject === "fixture-admin";
    } },
    requireUser: () => async (c, next) => {
      c.set("user", { subject: "fixture-admin", email: "admin@example.test", raw: { db: database, ac: "admin" }, rawToken: "fixture" });
      await next();
    },
  }).onError(handleError);
  const base = "https://fixture.test/api/workspaces/case-a/claims-portal/tokens";
  const batch = (rosterIds: string[]) => app.request(`${base}:batch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rosterIds }),
  });
  expect((await batch([primary, primary])).status).toBe(400);
  expect((await batch([primary, "creditor_roster:missing"])).status).toBe(404);
  expect(await service.listTokens({ workspaceDb: database })).toHaveLength(0);

  const response = await batch([primary, other]);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("content-type")).toContain("text/csv");
  const csv = await response.text();
  expect(csv).toContain("'=样本,OWN,https://fixture.test/claims/case-a/");
  const firstPlain = /'=样本,OWN,https:\/\/fixture\.test\/claims\/case-a\/([\w-]+)/.exec(csv)?.[1];
  expect(firstPlain).toBeDefined();
  const open = await service.openSession({
    workspaceDb: database, slug: "case-a", tokenPlaintext: firstPlain!, name: "=样本", identityCode: "OWN",
  });
  expect(JSON.stringify(await root.query("SELECT * FROM claim_access_token;").collect())).not.toContain(firstPlain!);
  const assertSession = () => service.assertTokenMatchesSession({
    workspaceDb: database, tokenPlaintext: firstPlain!, tokenId: open.tokenId, rosterId: open.rosterId,
  });
  await assertSession();

  await root.query(`DEFINE QUOTA ON DATABASE ${database}
    RULE audit_cap FOR RECORD MATCH EXACT claim_portal_audit LIMIT 3;`).collect();
  const rolledBack = await batch([primary, other]);
  expect(rolledBack.status).toBe(409);
  await assertSession();
  expect(await service.listTokens({ workspaceDb: database })).toHaveLength(2);

  await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 1
    RULE token_cap FOR RECORD MATCH EXACT claim_access_token LIMIT 3;`).collect();
  expect((await batch([primary, other])).status).toBe(409);
  await assertSession();
  expect(await service.listTokens({ workspaceDb: database })).toHaveLength(2);
  expect((await batch([primary])).status).toBe(200);
  await expect(assertSession()).rejects.toMatchObject({ status: 401 });

  const current = (await service.listTokens({ workspaceDb: database }))
    .find((row) => row.status === "active" && row.rosterId === primary)!;
  const revoked = await app.request(`${base}/${encodeURIComponent(current.id)}`, { method: "DELETE" });
  expect(revoked.status).toBe(200);
  const rows = await service.listTokens({ workspaceDb: database });
  expect(rows.filter((row) => row.rosterId === primary).map((row) => row.status)).toEqual(["revoked", "revoked"]);
  const [audit] = await root.query<[{ action: string }[]]>("SELECT action FROM claim_portal_audit;").collect();
  expect(audit.filter((entry) => entry.action === "token_issued")).toHaveLength(3);
  expect(audit.filter((entry) => entry.action === "token_revoked")).toHaveLength(2);
  await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 2
    RULE token_cap FOR RECORD MATCH EXACT claim_access_token LIMIT 4;`).collect();
  const numericPrefixed = "claim_access_token:⟨1fixture⟩";
  await root.query(`CREATE claim_access_token:⟨1fixture⟩
    SET roster_id = creditor_roster:own, token_hash = "numeric-fixture", status = "active";`).collect();
  expect((await app.request(`${base}/${encodeURIComponent(numericPrefixed)}`, { method: "DELETE" })).status).toBe(200);
  expect((await service.listTokens({ workspaceDb: database })).find((row) => row.id === numericPrefixed)?.status).toBe("revoked");
}, 30000);

forkTest("发布结论追加版本与审计，门户只返回本人的公开字段", async () => {
  const { root, database, login, service } = await fixture();
  await root.query(`
    CREATE creditor_roster:own SET name = "债权人", identity_code = "OWN", subject_type = "enterprise";
    CREATE creditor_roster:other SET name = "其他债权人", identity_code = "OTHER", subject_type = "enterprise";
    CREATE claim_submission:own SET roster_id = creditor_roster:own, identity_code = "OWN", status = "submitted",
      portal_stage = "under_review", manager_note = "仅供内部查阅";
    CREATE claim_submission:other SET roster_id = creditor_roster:other, identity_code = "OTHER", status = "submitted",
      portal_stage = "under_review";
  `).collect();
  const admin = await login("admin");
  const participant = await login("participant");
  const publish = (db: Surreal, target: "own" | "other", version: number, reason: string) => db.query(`
    CREATE claim_decision SET submission_id = type::record("claim_submission", $target),
      version = $version, confirmed_principal = 400, confirmed_interest = 10, confirmed_penalty = 0,
      unconfirmed_amount = 100, reason = $reason, published_by = "内部管理人";
  `, { target, version, reason }).collect();
  const [denied] = await publish(participant, "own", 1, "不应发布").catch(() => [[]]);
  expect(denied).toEqual([]);
  await publish(admin, "own", 1, "核对合同");
  const race = await Promise.allSettled([
    publish(admin, "own", 2, "材料已核验"),
    publish(admin, "own", 2, "材料已核验"),
  ]);
  expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  await publish(admin, "other", 1, "其他债权人结论");
  await expect(admin.query("UPDATE claim_decision SET reason = '不应覆盖';").collect()).rejects.toThrow();
  await expect(admin.query("DELETE claim_decision;").collect()).rejects.toThrow();

  const [audit] = await root.query<[{ action: string }[]]>(
    "SELECT action FROM claim_portal_audit WHERE action = 'decision_published';",
  ).collect();
  expect(audit).toHaveLength(3);
  const result = await service.getSubmission({ workspaceDb: database, rosterId: "creditor_roster:own" });
  expect(result.progress.stage).toBe("decision_published");
  expect(result.progress.events.map((event) => event.stage)).toEqual(["decision_published", "decision_published"]);
  expect(result.decisions.map(({ version, reason }) => ({ version, reason })))
    .toEqual([{ version: 2, reason: "材料已核验" }, { version: 1, reason: "核对合同" }]);
  expect(JSON.stringify(result)).not.toMatch(/仅供内部查阅|内部管理人|其他债权人结论/);
}, 30000);

forkTest("079：门户互查白名单、双向异议、收款账户隔离与法院锁定在公司 fork 执行", async () => {
  const { root, service, database, login, scripts } = await fixture(78);
  const identities = ["1001", "1002", "1003", "1004"].map((tail) => "fixture-roster-" + tail);
  await root.query(`
    FOR $i IN 0..4 {
      LET $roster = type::record("creditor_roster", "r" + <string>$i);
      CREATE $roster SET name = "测试债权人 " + <string>$i, identity_code = $ids[$i], subject_type = "person",
        contact_channel = "私有联系方式";
      CREATE type::record("claim_submission", "s" + <string>$i) SET roster_id = $roster,
        identity_code = $ids[$i], status = IF $i = 3 { "draft" } ELSE { "submitted" },
        portal_stage = IF $i = 3 { NONE } ELSE { "under_review" },
        principal = 150, fixed_interest = 12, penalty = 2, manager_note = "内部审查意见",
        claim_items = [{ title: "合同", nature: "ordinary", principal: 150 }];
    };
    FOR $i IN 0..3 {
      CREATE claim_decision SET submission_id = type::record("claim_submission", "s" + <string>$i),
        version = 1, confirmed_principal = 100, confirmed_interest = 6, confirmed_penalty = 1,
        unconfirmed_amount = 57, reason = "本人可见的私有结论";
    };
  `, { ids: identities }).collect();
  const migration = scripts.find(({ version }) => version === 79)!;
  expect(migration.name).toBe("079-bankruptcy-case-objections-and-payout.surql");
  await root.query(migration.sql).collect();
  await root.query(migration.sql).collect();
  await root.query(`
    UPDATE claim_submission:s0 SET is_late_supplement = true;
    CREATE employee_claim:public SET employee_name = "职工甲", identity_code = $identity,
      wage_amount = 200, compensation_amount = 50, total_amount = 250, publicity_status = "publicized", note = "职工私注";
    CREATE employee_claim:draft SET employee_name = "未公示职工", total_amount = 300;
  `, { identity: identities[2] }).collect();

  for (const script of scripts.filter(({ version }) => version > 79)) {
    await root.query(script.sql).collect();
  }

  const app = new Hono<AppBindings>().onError(handleError).route("/", createClaimsPortalRoutes({
    service, protection: createPublicProtection({ enabled: false }),
  }));
  async function creditor(i: number) {
    const rosterId = `creditor_roster:r${i}`;
    const slug = "case-a";
    const mint = await service.mintToken({ workspaceDb: database, slug, createdBy: "管理人", rosterId });
    const opened = await service.openSession({
      workspaceDb: database, slug, tokenPlaintext: mint.tokenPlaintext, name: `测试债权人 ${i}`, identityCode: identities[i]!,
    });
    const path = `/api/claims-portal/${slug}/${mint.tokenPlaintext}`;
    const authorization = `Bearer ${opened.sessionToken}`;
    const call = (endpoint: string, method = "GET", body?: unknown) => app.request(path + endpoint, {
      method,
      headers: { authorization, "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { path, authorization, call, tokenId: opened.tokenId };
  }
  const first = await creditor(0);
  const second = await creditor(1);
  const draft = await creditor(3);

  expect((await app.request(first.path + "/claims-schedule")).status).toBe(401);
  expect((await app.request(first.path + "/payout-account", { headers: { authorization: second.authorization } })).status).toBe(401);
  const response = await first.call("/claims-schedule");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const schedule = await response.json() as import("@surreal-ck/shared/claims-portal").PublicClaimsSchedule;
  expect(schedule.entries).toHaveLength(3);
  expect(schedule.entries[0]).toEqual({
    submissionId: "claim_submission:s0", receiptNo: "CLM-s0", creditorName: "测试债权人 0",
    identityHint: "尾号 1001", claimNatures: ["ordinary"], declaredTotal: 164, confirmedTotal: 107,
    unconfirmedTotal: 57, stage: "decision_published", stageLabel: "已出结论", isLateSupplement: true, supplementFeeStatus: "unpaid",
    isOwnSubmission: true, collateralSummary: null,
  });
  expect(schedule.employeeClaims).toEqual({
    entries: [{
      id: "employee_claim:public", employeeName: "职工甲", identityHint: "尾号 1003",
      wageAmount: 200, compensationAmount: 50, totalAmount: 250, publicityStatus: "publicized",
    }],
    totalWage: 200, totalCompensation: 50, totalAmount: 250,
  });
  const scheduleText = JSON.stringify(schedule);
  expect([...identities, "私有联系方式", "内部审查意见", "本人可见的私有结论", "职工私注"]
    .some((value) => scheduleText.includes(value))).toBe(false);

  const objection = { targetSubmissionId: "claim_submission:s0", kind: "self", grounds: "请复核本人金额", requestedAmount: 150 };
  expect((await draft.call("/objections", "POST", { ...objection, kind: "cross_creditor" })).status).toBe(409);
  expect((await first.call("/objections", "POST", { ...objection, requestedAmount: -1 })).status).toBe(400);
  expect((await first.call("/objections", "POST", { ...objection, kind: "cross_creditor" })).status).toBe(409);
  expect((await second.call("/objections", "POST", objection)).status).toBe(409);
  const cross = { ...objection, targetSubmissionId: "claim_submission:s1", kind: "cross_creditor", grounds: "他户理由原文" };
  const filed = await first.call("/objections", "POST", cross);
  expect(filed.status).toBe(201);
  const { objection: { id: crossId } } = await filed.json() as { objection: { id: string } };
  expect((await first.call("/objections", "POST", cross)).status).toBe(409);
  const self = await first.call("/objections", "POST", objection);
  expect(self.status).toBe(201);
  const { objection: { id: selfId } } = await self.json() as { objection: { id: string } };
  const secondRecord = await second.call("/submission").then((res) => res.json());
  expect(secondRecord).toMatchObject({
    objections: [{ id: crossId, receiptNo: claimObjectionReceiptNo(crossId), submittedByMe: false, grounds: null, status: "pending" }],
    progress: { stage: "decision_published" },
  });
  expect(JSON.stringify(secondRecord).includes("他户理由原文")).toBe(false);
  const firstRecord = await first.call("/submission").then((res) => res.json());
  expect(firstRecord).toMatchObject({ progress: { stage: "objected" }, objections: expect.arrayContaining([
    expect.objectContaining({ id: selfId, receiptNo: claimObjectionReceiptNo(selfId), submittedByMe: true, grounds: objection.grounds }),
  ]) });

  const participant = await login("participant");
  const admin = await login("admin");
  const [participantRead, participantUpdate] = await participant.query<[unknown[], unknown[]]>(`
    SELECT id FROM claim_objection;
    UPDATE claim_objection SET manager_reply = "越权";
  `).collect();
  expect(participantRead).toHaveLength(2);
  expect(participantUpdate).toHaveLength(0);
  await expect(admin.query(`CREATE claim_objection SET target_submission_id = claim_submission:s2,
    objector_roster_id = creditor_roster:r0, objector_name = "测试债权人", kind = "cross_creditor", grounds = "业务会话越权";
  `).collect()).rejects.toThrow("portal required");

  const confirm = (ids: string[]) => admin.query(`
    CREATE court_ruling SET ruling_type = "claims_confirmation", ruling_number = "测试民事裁定",
      ruled_at = "2025-04-09", submission_ids = $ids;
  `, { ids }).collect();
  // 第二条有待复核的他户异议，整批回滚（包括第一条和新增裁定）。
  await expect(confirm(["claim_submission:s2", "claim_submission:s1"])).rejects.toThrow("unresolved objections");
  const [stillOpen, noRuling] = await root.query<[string[], unknown[]]>(`
    SELECT VALUE portal_stage FROM claim_submission:s2;
    SELECT id FROM court_ruling;
  `).collect();
  expect(stillOpen).toEqual(["decision_published"]);
  expect(noRuling).toHaveLength(0);

  await admin.query(`
    UPDATE $cross SET status = "upheld", manager_reply = "复核维持", replied_at = time::now();
    UPDATE $self SET status = "litigation_pending", lawsuit_case_no = "测试确权案", replied_at = time::now();
  `, { cross: new StringRecordId(crossId), self: new StringRecordId(selfId) }).collect();
  expect(await first.call("/submission").then((res) => res.json())).toMatchObject({
    progress: { stage: "litigation_pending" },
    objections: expect.arrayContaining([expect.objectContaining({ id: crossId, managerReply: "复核维持" })]),
  });
  await admin.query(`
    CREATE claim_decision SET submission_id = claim_submission:s0, version = 2, reason = "按生效裁判核定",
      confirmed_principal = 150, confirmed_interest = 10, confirmed_penalty = 1, unconfirmed_amount = 3,
      item_decisions = [{ item_index: 0, title: "合同", nature: "tax", voting_group: "税款组",
        confirmed_principal: 150, confirmed_interest: 10, confirmed_penalty: 1, unconfirmed_amount: 3 }],
      temporary_voting_weight = 30;
    UPDATE $self SET status = "adjusted", manager_reply = "按生效裁判调整", replied_at = time::now();
  `, { self: new StringRecordId(selfId) }).collect();
  expect(await first.call("/claims-schedule").then((res) => res.json())).toMatchObject({
    entries: expect.arrayContaining([expect.objectContaining({
      submissionId: "claim_submission:s0", confirmedTotal: 161, claimNatures: ["tax"], unconfirmedTotal: 3,
    })]),
  });
  await confirm(["claim_submission:s0", "claim_submission:s1", "claim_submission:s2"]);
  expect(await first.call("/submission").then((res) => res.json())).toMatchObject({ progress: { stage: "final" } });
  expect((await second.call("/objections", "POST", { ...objection, kind: "cross_creditor" })).status).toBe(409);

  const accountNumber = "0".repeat(8) + "3456";
  const payout = { accountName: "测试户名", bankName: "测试开户行", accountNumber, bankCode: "0".repeat(12) };
  expect((await first.call("/payout-account", "PUT", { ...payout, accountNumber: "x" })).status).toBe(400);
  expect((await first.call("/payout-account", "PUT", { ...payout, rosterId: "creditor_roster:r1" })).status).toBe(200);
  expect(await second.call("/payout-account").then((res) => res.json())).toMatchObject({ payoutAccount: null });
  const getOwn = await first.call("/payout-account").then((res) => res.json());
  expect(getOwn).toMatchObject({
    payoutAccount: { accountName: payout.accountName, bankName: payout.bankName, accountNumberHint: "尾号 3456", confirmedAt: expect.any(String) },
  });
  expect(JSON.stringify(getOwn).includes(accountNumber)).toBe(false);
  expect((await first.call("/payout-account", "PUT", { ...payout, accountNumber: accountNumber + "0", bankCode: "" })).status).toBe(200);
  expect(await first.call("/submission").then((res) => res.json())).toMatchObject({
    payoutAccount: { accountNumberHint: "尾号 4560", bankCode: null },
  });
  const [accounts] = await root.query<[unknown[]]>("SELECT id FROM creditor_payout_account;").collect();
  expect(accounts).toHaveLength(1);
  await expect(admin.query('UPDATE creditor_payout_account SET bank_name = "业务会话越权";').collect())
    .rejects.toThrow("portal required");

  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "测试案件";
    CREATE creditor_announcement:late SET title = "受理公告", category = "acceptance", case_name = "测试案件", debtor_name = "测试公司",
      body_markdown = "请按期申报", status = "published", published_at = time::now(), filing_deadline = "2024-04-09";
    CREATE claim_attachment:supplement SET submission_id = claim_submission:s3, attachment_type = "contract",
      file_name = "迟延申报凭证.pdf", content_type = "application/pdf", byte_size = 10, storage_key = "fixture/late",
      uploaded_at = time::now();
  `).collect();
  const refusedLate = await draft.call("/submission/submit", "POST", { principal: 100 });
  expect(refusedLate.status).toBe(400);
  expect(await refusedLate.json()).toMatchObject({ error: { code: "claims-late-supplement-acknowledgment-required" } });
  expect((await service.getSubmission({ workspaceDb: database, rosterId: "creditor_roster:r3" })).submission?.status).toBe("draft");
  expect((await draft.call("/submission/submit", "POST", { principal: 100, lateSupplementAcknowledged: true })).status).toBe(200);
  expect(await draft.call("/claims-schedule").then((res) => res.json())).toMatchObject({
    entries: expect.arrayContaining([expect.objectContaining({ submissionId: "claim_submission:s3", isLateSupplement: true, supplementFeeStatus: "unpaid" })]),
  });
  await expect(confirm(["claim_submission:s0"])).rejects.toThrow("only published undisputed submissions");
  await service.revokeToken({ workspaceDb: database, tokenId: first.tokenId, actor: "管理人" });
  expect((await first.call("/claims-schedule")).status).toBe(401);
  expect((await first.call("/submission", "PUT", { principal: 100 })).status).toBe(401);
}, 30_000);

forkTest("079：业务成员可读，已停用成员和名册会议网关不能读取案件资料", async () => {
  const { root, login, url, namespace, database } = await fixture();
  const proof = crypto.randomUUID();
  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "权限测试案件";
    CREATE employee_claim SET employee_name = "测试职工";
    CREATE court_ruling SET ruling_type = "acceptance", ruling_number = "权限测试裁定", ruled_at = "2026-01-01";
    CREATE creditor_roster:permissions SET identity_code = "fixture-perm", name = "测试债权人", subject_type = "person";
    CREATE creditor_payout_account SET roster_id = creditor_roster:permissions, account_name = "测试户名", bank_name = "测试银行", account_number = $account;
    UPSERT roster_meeting_gateway:origin SET verifier = crypto::sha256($proof) RETURN NONE;
  `, { proof, account: "0".repeat(8) + "1234" }).collect();
  const tableReads = `
    SELECT id FROM bankruptcy_case;
    SELECT id FROM employee_claim;
    SELECT id FROM court_ruling;
    SELECT id FROM creditor_payout_account;
    SELECT id FROM claim_objection;
  `;
  const member = await login("participant");
  const visible = await member.query<unknown[][]>(tableReads).collect();
  expect(visible.map((rows) => rows.length)).toEqual([1, 1, 1, 1, 0]);
  const gateway = new Surreal();
  openClients.push(gateway);
  await gateway.connect(url, { namespace, database });
  await gateway.signin({ namespace, database, access: "roster_meeting_gateway", variables: { proof } });
  expect((await gateway.query<unknown[][]>(tableReads).collect()).flat()).toHaveLength(0);
  await root.query('UPDATE user SET disabled_at = time::now() WHERE subject = "participant";').collect();
  expect((await member.query<unknown[][]>(tableReads).collect()).flat()).toHaveLength(0);
}, 30_000);


forkTest("081：增量迁移后成员只读财产与执行批次，会议网关无权访问", async () => {
  const { root, login, scripts, url, namespace, database } = await fixture(80);
  const proof = crypto.randomUUID();
  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "既有清算案件";
    CREATE court_ruling:approval SET ruling_type = "distribution_approval", ruling_number = "测试认可裁定", ruled_at = "2026-02-01";
    UPSERT roster_meeting_gateway:origin SET verifier = crypto::sha256($proof) RETURN NONE;
  `, { proof }).collect();
  const migration = scripts.find(({ version }) => version === 81)!;
  await root.query(migration.sql).collect();
  const admin = await login("admin");
  await admin.query(`
    CREATE estate_asset:fixture SET asset_name = "测试财产", category = "cash";
    CREATE estate_expense:fixture SET kind = "administrator_fee", title = "测试报酬", amount = 10;
    CREATE distribution_batch_item:fixture SET ruling_id = court_ruling:approval, line_no = 1, batch_name = "执行批次",
      creditor_name = "测试债权人", identity_hint = "尾号 —", priority_tier = "第三顺位·普通", confirmed_amount = 100,
      allocated_amount = 20, disposition = "escrow_unclaimed";
    UPDATE estate_asset:fixture SET realized_net_value = 30;
  `).collect();
  const member = await login("participant");
  const readSql = "SELECT id FROM estate_asset; SELECT id FROM estate_expense; SELECT id FROM distribution_batch_item;";
  expect((await member.query<unknown[][]>(readSql).collect()).map((rows) => rows.length)).toEqual([1, 1, 1]);
  for (const sql of [
    "CREATE estate_asset:blocked SET asset_name = '越权财产', category = 'cash';",
    "UPDATE estate_expense:fixture SET amount = 900;",
    "UPDATE distribution_batch_item:fixture SET payout_status = 'escrowed', receipt_no = '越权', escrow_receipt_no = '越权';",
  ]) {
    const [response] = await member.query<unknown[][]>(sql).responses();
    if (response?.success) expect(response.result).toEqual([]);
  }
  const [[expense], [item]] = await admin.query<[{ amount: number }[], { payout_status: string }[]]>(
    "SELECT amount FROM estate_expense:fixture; SELECT payout_status FROM distribution_batch_item:fixture;",
  ).collect();
  expect(expense?.amount).toBe(10);
  expect(item?.payout_status).toBe("pending");
  const gateway = new Surreal();
  openClients.push(gateway);
  await gateway.connect(url, { namespace, database });
  await gateway.signin({ namespace, database, access: "roster_meeting_gateway", variables: { proof } });
  expect((await gateway.query<unknown[][]>(readSql).collect()).flat()).toHaveLength(0);
  await root.query('UPDATE user SET disabled_at = time::now() WHERE subject = "participant";').collect();
  expect((await member.query<unknown[][]>(readSql).collect()).flat()).toHaveLength(0);
}, 30_000);

forkTest("083：真实成员拟稿和负责人签发，以及门户和会议网关的读写隔离", async () => {
  const { root, login, scripts, url, namespace, database } = await fixture(82);
  const migration = scripts.find(({ version }) => version === 83)!;
  await root.query(migration.sql).collect();
  await root.query(migration.sql).collect();
  const proof = crypto.randomUUID();
  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "复核测试案件", require_partner_approval = true;
    CREATE creditor_roster:approval SET name = "债权人甲", identity_code = "APPROVAL", subject_type = "person";
    CREATE claim_submission:approval SET roster_id = creditor_roster:approval, identity_code = "APPROVAL",
      status = "submitted", portal_stage = "under_review", is_late_supplement = true;
    CREATE employee_claim:private_bank SET employee_name = "测试职工", account_number = "0000012345";
    UPSERT roster_meeting_gateway:origin SET verifier = crypto::sha256($proof) RETURN NONE;
  `, { proof }).collect();
  const member = await login("participant");
  const admin = await login("admin");
  const otherAdmin = await login("admin", "reviewer");
  await root.query(`DEFINE ACCESS creditor_portal ON DATABASE TYPE RECORD
    SIGNIN { RETURN (SELECT VALUE id FROM ONLY user WHERE subject = "participant" LIMIT 1); };`).collect();

  const draftSql = `INSERT INTO claim_decision_draft {
    submission_id: claim_submission:approval, version: 1, submission_updated_at: claim_submission:approval.updated_at,
    confirmed_principal: 100, confirmed_interest: 0,
    confirmed_penalty: 0, unconfirmed_amount: 0, reason: "经办拟稿", drafted_by: <string>fn::current_user()
  } ON DUPLICATE KEY UPDATE reason = "经办补充理由", drafted_by = <string>fn::current_user(),
    submission_updated_at = claim_submission:approval.updated_at,
    status = "pending_approval", reviewed_by = NONE, reviewed_at = NONE, review_comment = NONE RETURN AFTER;`;
  const reviewSql = `UPDATE claim_decision_draft SET status = $next, reviewed_by = <string>fn::current_user(),
    reviewed_at = time::now(), review_comment = $note WHERE status = "pending_approval" RETURN id;`;
  await expect(admin.query(`CREATE claim_decision SET submission_id = claim_submission:approval, version = 1,
    confirmed_principal = 100, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0, reason = "越过复核";`)
    .collect()).rejects.toThrow("partner approval required");

  await member.query(draftSql).collect();
  await expect(member.query(reviewSql, { next: "approved" }).collect()).rejects.toThrow("invalid review");
  await admin.query(reviewSql, { next: "returned", note: "请补充理由" }).collect();
  expect(await member.query("SELECT status, review_comment FROM claim_decision_draft;").collect())
    .toMatchObject([[{ status: "returned", review_comment: "请补充理由" }]]);
  await admin.query(draftSql).collect();
  await expect(admin.query(reviewSql, { next: "approved" }).collect()).rejects.toThrow("separate approver required");
  await root.query("UPDATE claim_submission:approval SET principal = 101;").collect();
  await expect(otherAdmin.query(reviewSql, { next: "approved" }).collect()).rejects.toThrow("submission changed");
  await admin.query(draftSql).collect();
  await otherAdmin.query(reviewSql, { next: "approved" }).collect();
  expect(await root.query(`
    SELECT version, reason, drafted_by, approved_by, approved_at FROM claim_decision;
    SELECT status FROM claim_decision_draft;
    SELECT portal_stage FROM claim_submission:approval;
  `).collect()).toMatchObject([
    [{ version: 1, reason: "经办补充理由", drafted_by: expect.any(String), approved_by: expect.any(String), approved_at: expect.anything() }],
    [{ status: "approved" }], [{ portal_stage: "decision_published" }],
  ]);
  const transferSql = `CREATE claim_transfer_record SET roster_id = creditor_roster:approval, submission_id = claim_submission:approval,
    original_creditor_name = "债权人甲", transferee_name = "受让人", transferee_identity_code = "TRANSFERRED",
    transfer_amount = 100, notice_date = "2026-10-01" RETURN id;`;
  expect(await member.query(transferSql).collect()).toEqual([[]]);
  await admin.query(transferSql).collect();
  await admin.query(`UPDATE claim_submission:approval SET supplement_fee_status = "waived", supplement_fee_note = "已免收";`).collect();
  for (const access of ["creditor_portal", "roster_meeting_gateway"] as const) {
    const external = new Surreal();
    openClients.push(external);
    await external.connect(url, { namespace, database });
    await external.signin({ namespace, database, access, variables: access === "roster_meeting_gateway" ? { proof } : {} });
    const externalWrites = await external.query<unknown[][]>(`
      SELECT * FROM claim_decision_draft;
      SELECT * FROM claim_transfer_record;
      ${draftSql.replaceAll("claim_submission:approval.updated_at", 'd"2026-01-01T00:00:00Z"')}
      ${transferSql}
      UPDATE claim_decision_draft SET reason = "外部门户越权" RETURN id;
      UPDATE claim_transfer_record SET note = "外部门户越权" RETURN id;
      DELETE claim_decision_draft RETURN id;
      DELETE claim_transfer_record RETURN id;
      UPDATE claim_submission:approval SET supplement_fee_status = "paid" RETURN id;
    `).collect();
    expect(externalWrites.flat()).toEqual([]);
    expect(JSON.stringify(await external.query("SELECT account_number FROM employee_claim;").collect())).not.toContain("0000012345");
  }
  expect(await member.query("SELECT status FROM claim_decision_draft; SELECT transferee_name FROM claim_transfer_record;").collect())
    .toMatchObject([[{ status: "approved" }], [{ transferee_name: "受让人" }]]);
  expect(await root.query("SELECT supplement_fee_status FROM claim_submission:approval;").collect())
    .toEqual([[{ supplement_fee_status: "waived" }]]);
}, 30_000);

forkTest("084：升级保留旧批次，成员可读，门户和会议网关无法读写重整及分配台账", async () => {
  const { root, login, scripts, url, namespace, database } = await fixture(83);
  const proof = crypto.randomUUID();
  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "旧案件";
    CREATE court_ruling:approval SET ruling_type = "distribution_approval", ruling_number = "测试裁定", ruled_at = "2026-06-01";
    CREATE distribution_batch_item:old SET ruling_id = court_ruling:approval, batch_name = "旧批次", line_no = 1,
      creditor_name = "提存测试", identity_hint = "尾号 —", priority_tier = "第三顺位·普通",
      disposition = "escrow_unclaimed", confirmed_amount = 100, allocated_amount = 20;
    CREATE roster_meeting:first SET title = "首场会议", scheduled_at = d"2026-01-05T02:00:00Z",
      roster_sheet = sheet:fixture, display_field = "name", admission = "direct", created_by = "fixture";
    CREATE creditor_announcement:notice SET title = "申报公告", category = "acceptance", case_name = "旧案件",
      debtor_name = "测试债务人", body_markdown = "申报公告正文", status = "published", published_at = time::now(), filing_deadline = "2026-03-20";
    UPSERT roster_meeting_gateway:origin SET verifier = crypto::sha256($proof) RETURN NONE;
  `, { proof }).collect();
  await root.query(scripts.find(({ version }) => version === 84)!.sql).collect();

  const admin = await login("admin");
  const member = await login("participant");
  await root.query(`DEFINE ACCESS creditor_portal ON DATABASE TYPE RECORD
    SIGNIN { RETURN (SELECT VALUE id FROM ONLY user WHERE subject = "participant" LIMIT 1); };`).collect();
  await admin.query(`
    UPDATE bankruptcy_case:current SET court_approved_remuneration = 123, reorg_supervision_report = "监督摘要",
      claims_table_published_date = "2026-01-02", first_meeting_date = "2026-01-03",
      reorg_order_date = "2026-01-04", last_distribution_notice_date = "2026-06-01";
    CREATE reorg_investor:fixture SET investor_name = "投资人", committed_amount = 200;
    CREATE reorg_plan_milestone:fixture SET installment_title = "首期", target_group = "普通组", due_date = "2026-07-01";
    UPDATE distribution_batch_item:old SET payout_status = "escrowed", receipt_no = "旧提存", escrow_receipt_no = "旧提存";
    UPDATE distribution_batch_item:old SET payout_status = "forfeited", receipt_no = "冲回凭证", judgment_note = "最后分配公告满期";
  `).collect();
  const reads = `
    SELECT investor_name FROM reorg_investor;
    SELECT installment_title FROM reorg_plan_milestone;
    SELECT payout_status, parent_batch_name, is_disputed_reserve, original_item_id, judgment_note FROM distribution_batch_item;
    SELECT court_approved_remuneration, reorg_supervision_report, claims_table_published_date, reorg_order_date,
      first_meeting_date, last_distribution_notice_date FROM bankruptcy_case;
  `;
  expect(await member.query(reads).collect()).toMatchObject([
    [{ investor_name: "投资人" }], [{ installment_title: "首期" }],
    [{ payout_status: "forfeited", judgment_note: "最后分配公告满期" }],
    [{ court_approved_remuneration: 123, reorg_supervision_report: "监督摘要" }],
  ]);
  expect(await member.query("UPDATE reorg_investor:fixture SET status = 'defaulted' RETURN id;").collect()).toEqual([[]]);
  await expect(admin.query("DELETE reorg_plan_milestone:fixture;").collect()).rejects.toThrow("milestone cannot be deleted");
  await expect(admin.query("DELETE reorg_investor:fixture;").collect()).rejects.toThrow("investor cannot be deleted");
  const scheduleSql = "RETURN api::invoke('/internal/bankruptcy-deadline-schedule', { method: 'post' });";
  expect(await member.query(scheduleSql).collect()).toMatchObject([{
    status: 200, body: { filing_deadline: "2026-03-20", first_meeting_date: "2026-01-05T02:00:00Z" },
  }]);

  for (const access of ["creditor_portal", "roster_meeting_gateway"] as const) {
    const external = new Surreal();
    openClients.push(external);
    await external.connect(url, { namespace, database });
    await external.signin({ namespace, database, access, variables: access === "roster_meeting_gateway" ? { proof } : {} });
    expect((await external.query<unknown[][]>(reads).collect()).flat()).toEqual([]);
    const results = await external.query<unknown[][]>(`
      CREATE reorg_investor SET investor_name = "越权" RETURN id;
      CREATE reorg_plan_milestone SET installment_title = "越权", target_group = "普通组", due_date = "2026-07-01" RETURN id;
      UPDATE reorg_investor:fixture SET committed_amount = 500 RETURN id;
      UPDATE reorg_plan_milestone:fixture SET status = "completed" RETURN id;
      DELETE reorg_plan_milestone:fixture RETURN id;
      DELETE reorg_investor:fixture RETURN id;
      UPDATE distribution_batch_item:old SET judgment_note = "越权" RETURN id;
      UPDATE bankruptcy_case:current SET court_approved_remuneration = 999 RETURN id;
      SELECT revision FROM distribution_supplemental_guard;
    `).collect();
    expect(results.flat()).toEqual([]);
    expect(await external.query(scheduleSql).collect()).toMatchObject([{ status: 403 }]);
  }
  expect(await member.query(reads).collect()).toEqual(await admin.query(reads).collect());
}, 30_000);

forkTest("083：发布调整结论保留未决诉讼，结案后按剩余异议恢复状态", async () => {
  const { root, login } = await fixture();
  await root.query(`
    CREATE creditor_roster:lit SET name = "测试债权人", identity_code = "LITIGATION", subject_type = "person";
    CREATE creditor_roster:other_lit SET name = "其他债权人", identity_code = "OTHER-LITIGATION", subject_type = "person";
    CREATE claim_submission:lit SET roster_id = creditor_roster:lit, identity_code = "LITIGATION",
      status = "submitted", portal_stage = "under_review";
    CREATE claim_submission:other_lit SET roster_id = creditor_roster:other_lit, identity_code = "OTHER-LITIGATION", status = "submitted";
  `).collect();
  const admin = await login("admin");
  const publish = (version: number) => admin.query(`CREATE claim_decision SET submission_id = claim_submission:lit,
    version = $version, confirmed_principal = 100, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0,
    reason = "测试结论";`, { version }).collect();
  const stage = () => root.query("SELECT VALUE portal_stage FROM claim_submission:lit;").collect();
  await publish(1);
  await root.query(`
    CREATE claim_objection:self_lit SET target_submission_id = claim_submission:lit, objector_roster_id = creditor_roster:lit,
      objector_name = "测试债权人", kind = "self", grounds = "本人异议";
    CREATE claim_objection:cross_lit SET target_submission_id = claim_submission:lit,
      objector_roster_id = creditor_roster:other_lit, objector_name = "其他债权人", kind = "cross_creditor", grounds = "他户异议";
  `).collect();
  await admin.query(`UPDATE claim_objection:self_lit SET status = "litigation_pending",
    lawsuit_case_no = "案号一", replied_at = time::now();`).collect();
  await expect(admin.query(`UPDATE claim_objection:self_lit SET status = "adjusted",
    manager_reply = "判决调整", replied_at = time::now();`).collect()).rejects.toThrow("revised decision required");
  await admin.query('UPDATE claim_objection:self_lit SET lawsuit_case_no = "案号二";').collect();
  await expect(admin.query("UPDATE claim_objection:self_lit SET lawsuit_case_no = NONE;").collect()).rejects.toThrow("invalid review");
  await publish(2);
  expect(await stage()).toEqual([["litigation_pending"]]);
  await admin.query(`UPDATE claim_objection:self_lit SET status = "adjusted", manager_reply = "判决调整", replied_at = time::now();`).collect();
  expect(await stage()).toEqual([["objected"]]);
  await publish(3);
  expect(await stage()).toEqual([["objected"]]);
  await admin.query(`UPDATE claim_objection:cross_lit SET status = "litigation_pending",
    lawsuit_case_no = "案号三", replied_at = time::now();`).collect();
  await admin.query(`UPDATE claim_objection:cross_lit SET status = "upheld", manager_reply = "生效判决维持", replied_at = time::now();`).collect();
  expect(await stage()).toEqual([["decision_published"]]);
  expect(await root.query("SELECT VALUE version FROM claim_decision ORDER BY version;").collect()).toEqual([[1, 2, 3]]);
  expect(await root.query(`SELECT VALUE stage FROM claim_progress_event WHERE submission_id = claim_submission:lit AND
    stage = "decision_published";`).collect()).toEqual([["decision_published", "decision_published"]]);
}, 30_000);

forkTest("申报截止日以案件时区跨午夜，不随访问者切换", async () => {
  let clock = Date.parse("2026-12-02T02:00:00Z");
  const { root, service, database } = await fixture(108, false, () => clock);
  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "测试案件", filing_deadline = "2026-12-01", paper_zone = "America/Phoenix";
    CREATE creditor_roster:transfer SET name = "测试", identity_code = "ORIGINAL1234", subject_type = "person";
  `).collect();
  const token = await service.mintToken({ workspaceDb: database, rosterId: "creditor_roster:transfer", slug: "case-a", createdBy: "管理员" });
  const app = createClaimsPortalRoutes({ service }).onError(handleError);
  const status = async () => (await app.request(`/api/claims-portal/case-a/${token.tokenPlaintext}/status`)).json();
  expect(await status()).toMatchObject({ filingTimeZone: "America/Phoenix", isPastFilingDeadline: false });
  clock = Date.parse("2026-12-02T07:00:00Z");
  expect(await status()).toMatchObject({ effectiveFilingDeadline: "2026-12-01", isPastFilingDeadline: true });
});

forkTest("085 之前：链接事前状态、默认止息、逾期审查费及债权转让后的重新绑定", async () => {
  const { root, login, service, database } = await fixture(84);
  const own = { workspaceDb: database, rosterId: "creditor_roster:transfer" };
  const slug = "case-a";
  await root.query(`
    CREATE bankruptcy_case:current SET case_name = "测试案件", acceptance_date = "2025-04-01", filing_deadline = "2025-07-01";
    CREATE creditor_roster:transfer SET name = "原债权人", identity_code = "ORIGINAL1234", subject_type = "person";
    CREATE creditor_roster:other SET name = "其他债权人", identity_code = "OTHER1234", subject_type = "person";
    CREATE claim_submission:transfer SET roster_id = creditor_roster:transfer, identity_code = "ORIGINAL1234", status = "draft";
    CREATE claim_submission:⟨42_other⟩ SET roster_id = creditor_roster:other, identity_code = "OTHER1234", status = "submitted",
      claim_items = [{ title: "私有标题", nature: "secured", principal: 120, collateral_tag: "测试厂房 银行账号1234567890",
        priority_claim: "抵押；内部说明：仅管理员可见", note: "私有明细备注" }], principal = 120;
    CREATE claim_attachment:transfer SET submission_id = claim_submission:transfer, attachment_type = "contract",
      file_name = "申报合同.pdf", content_type = "application/pdf", byte_size = 10, storage_key = "fixture/transfer",
      uploaded_at = time::now();
  `).collect();
  const old = await service.mintToken({ ...own, slug, createdBy: "管理员" });
  const app = createClaimsPortalRoutes({ service }).onError(handleError);
  const oldPath = `/api/claims-portal/${slug}/${old.tokenPlaintext}`;
  const readStatus = async (path = oldPath) => {
    const response = await app.request(`${path}/status`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(JSON.stringify(body)).not.toMatch(/原债权人|受让人"|ORIGINAL1234|NEW5678|roster_id/u);
    return body;
  };
  expect(await readStatus()).toEqual({ ok: true, tokenStatus: "active", caseName: "测试案件", acceptanceDate: "2025-04-01",
    effectiveFilingDeadline: "2025-07-01", isPastFilingDeadline: true, supplementFeeStandard: null });
  expect(await readStatus(`/api/claims-portal/${slug}/unknown`)).toMatchObject({ tokenStatus: "invalid" });
  const oldSession = { ...own, tokenId: old.tokenId };
  const draft = await service.saveDraft({ ...oldSession, draft: {
    principal: 100, interest_start: "2025-01-01", interest_end: "", interest_method: "simple",
    rate_segments: [{ start: "2025-01-01", annual_rate: 0.04 }],
  } });
  expect(draft).toMatchObject({
    interestEnd: "2025-04-01T00:00:00.000Z",
    rateSegments: [{ start: "2025-01-01", end: "2025-04-01", annual_rate: 0.04 }],
  });
  await root.query(`UPDATE claim_submission:transfer SET interest_end = NONE;`).collect();
  const submitted = await service.submit({ ...oldSession, lateSupplementAcknowledged: true });
  expect(submitted).toMatchObject({
    status: "submitted", interestEnd: "2025-04-01T00:00:00.000Z", isLateSupplement: true, supplementFeeStatus: "unpaid",
  });
  const schedule = await service.getClaimsSchedule(own);
  expect(schedule.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ receiptNo: "CLM-transfer", isOwnSubmission: true }),
    expect.objectContaining({ receiptNo: "CLM-****ther", isOwnSubmission: false, collateralSummary: "测试厂房 银行 · 抵押" }),
  ]));
  expect(JSON.stringify(schedule)).not.toMatch(/1234567890|OTHER1234|私有标题|私有明细备注|内部说明/gu);

  const payout = { accountName: "原债权人", bankName: "样本银行", accountNumber: "0012345678" };
  await service.savePayoutAccount(oldSession, payout);
  const admin = await login("admin");
  await admin.query(`UPDATE claim_submission:transfer SET supplement_fee_status = "paid", supplement_fee_note = "已核对凭证";`).collect();
  expect((await service.getSubmission(own)).submission).toMatchObject({ supplementFeeStatus: "paid", supplementFeeNote: "已核对凭证" });

  const transfer = (amount: number) => admin.query(`CREATE claim_transfer_record SET roster_id = creditor_roster:transfer,
    submission_id = claim_submission:transfer, original_creditor_name = "原债权人", transferee_name = "受让人",
    transfer_amount = $amount, notice_date = "2026-08-01";`, { amount }).collect();
  await expect(transfer(99)).rejects.toThrow("full amount required");
  await transfer(100);
  expect(await readStatus()).toMatchObject({ tokenStatus: "transferred" });
  const transferred = await app.request(oldPath + "/session", { method: "POST", body: JSON.stringify({ name: "原债权人", identityCode: "ORIGINAL1234" }) });
  expect(transferred.status).toBe(410);
  expect(await transferred.json()).toMatchObject({ error: { code: "claims-token-transferred" } });
  await expect(service.assertTokenMatchesSession({ ...oldSession, tokenPlaintext: old.tokenPlaintext })).rejects.toMatchObject({ status: 401 });
  await expect(service.savePayoutAccount(oldSession, payout)).rejects.toMatchObject({ status: 401 });
  expect(await service.getPayoutAccount(own)).toBeNull();
  await expect(service.mintToken({ ...own, slug, createdBy: "管理员" })).rejects.toMatchObject({ code: "claims-roster-ineligible" });
  expect(await root.query("SELECT original_identity_code, transferee_name FROM claim_transfer_record;").collect())
    .toEqual([[{ original_identity_code: "ORIGINAL1234", transferee_name: "受让人" }]]);
  await admin.query(`UPDATE creditor_roster:transfer SET identity_code = "NEW5678", transfer_identity_pending = false;`).collect();
  const renewed = await service.mintToken({ ...own, slug, createdBy: "管理员" });
  const open = await service.openSession({ ...own, slug, tokenPlaintext: renewed.tokenPlaintext, name: "受让人", identityCode: "NEW5678" });
  expect(open).toMatchObject({ rosterId: own.rosterId });
  const portal = await service.getSubmission(own);
  expect(portal.submission).toMatchObject({ identityCode: "NEW5678", principal: 100 });
  expect(portal.transfers).toEqual([{ originalCreditorName: "原债权人", transfereeName: "受让人", transferAmount: 100,
    noticeDate: "2026-08-01", note: null }]);
  const drawText = spyOn(PDFDocument.prototype, "text");
  try {
    const pdf = await app.request(`/api/claims-portal/${slug}/${renewed.tokenPlaintext}/submission.pdf`, {
      headers: { authorization: `Bearer ${open.sessionToken}` },
    });
    expect(pdf.status).toBe(200);
    expect(drawText.mock.calls.map(([line]) => line)).toEqual(expect.arrayContaining([
      "工作区/案件名称：测试案件", "债权转让溯源记录", "逾期补充申报（第 56 条） · 审查费状态：已缴",
    ]));
    expect(drawText.mock.calls.map(([line]) => String(line)).join("\n")).not.toContain("ORIGINAL1234");
  } finally { drawText.mockRestore(); }
}, 30_000);

forkTest("083：带连字符 UUID 用户使用 submitClaimDecisionDraft（逐笔审定）及跨合伙人复核签发", async () => {
  const { root, login } = await fixture();
  const drafterSub = "9eb8ce5e-6ca5-4d0f-8ff7-85598ae0e253";
  const reviewerSub = "5095ebb4-6b33-46d3-80e1-649f5673bd06";
  await root.query(`
    CREATE type::record("user", $drafterSub) SET kind = "human", subject = $drafterSub, email = "drafter@example.test", is_admin = true;
    CREATE type::record("user", $reviewerSub) SET kind = "human", subject = $reviewerSub, email = "reviewer@example.test", is_admin = true;
    CREATE bankruptcy_case:current SET case_name = "UUID 四眼复核案件", require_partner_approval = true;
    CREATE creditor_roster:uuid_case SET name = "苏州太湖商业银行", identity_code = "91320500MA1TAIHU11", subject_type = "enterprise";
    CREATE claim_submission:uuid_case SET roster_id = creditor_roster:uuid_case, identity_code = "91320500MA1TAIHU11",
      principal = 800000, status = "submitted", portal_stage = "under_review",
      claim_items = [
        { title: "担保借款", nature: "secured", principal: 500000, collateral_tag: "plant-3" },
        { title: "流动资金贷款", nature: "ordinary", principal: 300000 }
      ];
  `, { drafterSub, reviewerSub }).collect();

  const wrap = (client: Surreal): SurrealConn => ({
    query: async <T>(sql: string, vars?: Record<string, unknown>) => {
      const [rows] = await client.query<[T[]]>(sql, vars).collect();
      return rows ?? [];
    },
  } as unknown as SurrealConn);

  const drafterConn = wrap(await login("admin", drafterSub));
  const reviewerConn = wrap(await login("admin", reviewerSub));

  await submitClaimDecisionDraft(drafterConn, "claim_submission:uuid_case", {
    confirmedPrincipal: 800000,
    confirmedInterest: 24197.26,
    confirmedPenalty: 0,
    unconfirmedAmount: 0,
    reason: "逐笔核定本金与担保份额",
    itemDecisions: [
      { item_index: 0, title: "担保借款", nature: "secured", collateral_tag: "plant-3", confirmed_principal: 500000, confirmed_interest: 0, confirmed_penalty: 0, unconfirmed_amount: 0 },
      { item_index: 1, title: "流动资金贷款", nature: "ordinary", confirmed_principal: 300000, confirmed_interest: 24197.26, confirmed_penalty: 0, unconfirmed_amount: 0 },
    ],
  });

  const [meRow] = await drafterConn.query<{ id: { toString(): string } }>("SELECT id FROM user WHERE id = fn::current_user() LIMIT 1;");
  const loaded = await loadReconciliation(reviewerConn);
  const draft = loaded.decisionDrafts[0]!;
  expect(sameRecordActor(draft.drafted_by, meRow!.id.toString())).toBe(true);

  await expect(reviewClaimDecisionDraft(drafterConn, draft, "approved", "自审越权")).rejects.toThrow("separate approver required");
  await reviewClaimDecisionDraft(reviewerConn, draft, "approved", "复核确认");
  const after = await loadReconciliation(reviewerConn);
  expect(after.decisionDrafts).toEqual([]);
  expect(after.rows[0]?.latest_decision).toMatchObject({ confirmed_principal: 800000, confirmed_interest: 24197.26 });
}, 30_000);

forkTest("108 paper intake: upgrade with rows, direct participant denial, append-only audit and old clients", async () => {
  const { root, login, scripts } = await fixture(107);
  await root.query(`
    CREATE creditor_roster:old SET name="Old", identity_code="OLD", subject_type="enterprise";
    CREATE creditor_roster:paper SET name="Paper", identity_code="P", subject_type="enterprise";
    CREATE claim_submission:old SET roster_id=creditor_roster:old, identity_code="OLD", status="draft";
  `).collect();
  const migration = scripts.find(s => s.version === 108)!;
  const started = performance.now();
  await root.query(migration.sql).collect();
  console.log("paper migration 108 ms", Math.round(performance.now() - started));
  await root.query(migration.sql).collect();
  const member = await login("participant");
  const paper = `CREATE claim_submission:paper SET roster_id=creditor_roster:paper, identity_code="P",
    status="draft", paper_actor="admin", paper_name="Manager", paper_source="mail",
    paper_received="2026-01-01", paper_zone="Asia/Shanghai", paper_review=false;`;
  await member.query(paper).collect().catch(() => {});
  expect((await root.query("SELECT * FROM claim_submission:paper").collect())[0]).toEqual([]);
  await root.query(paper).collect();
  await root.query('UPDATE claim_submission:old SET principal=9;').collect();
  expect((await root.query("SELECT VALUE principal FROM ONLY claim_submission:old").collect())[0]).toBe(9);
  for (const sql of [
    'UPDATE claim_submission:old SET paper_actor="forged", paper_received="2020-01-01", paper_source="mail"',
    'UPDATE claim_submission:paper SET paper_actor="forged", paper_received="2020-01-01", paper_source="other"',
    'CREATE claim_paper_audit SET submission_id=claim_submission:paper, actor="forged", action="received"',
    'DELETE claim_paper_audit',
  ]) await member.query(sql).collect().catch(() => {});
  expect((await root.query("SELECT paper_actor,paper_received,paper_source FROM claim_submission:old").collect())[0]).toEqual([{}]);
  expect((await root.query("SELECT paper_actor,paper_received,paper_source FROM claim_submission:paper").collect())[0])
    .toEqual([{ paper_actor: "admin", paper_received: "2026-01-01", paper_source: "mail" }]);
  for (const sql of ['UPDATE claim_paper_audit SET actor="forged"', 'DELETE claim_paper_audit',
    'UPDATE claim_submission:paper SET principal=99', 'DELETE claim_submission:paper']) {
    await expect(root.query(sql).collect()).rejects.toThrow();
  }
  expect((await root.query("SELECT action,actor FROM claim_paper_audit").collect())[0])
    .toEqual([{ action: "received", actor: "admin" }]);
}, 30000);

forkTest("108 paper API: first filing, retry, admin-only uploads, portal attribution and review", async () => {
  const { root, service, database, objects, login } = await fixture();
  await root.query(`
    CREATE bankruptcy_case:current SET case_name="Example", filing_deadline="2024-01-01";
    CREATE creditor_roster:own SET name="Paper", identity_code="DOC", subject_type="enterprise";
  `).collect();
  let role = "participant";
  let actor = "operator";
  let writable = true;
  const app = createClaimsPortalRoutes({ service,
    openCallerSession: async () => login("admin", actor),
    workspaceScope: { hasCurrentAdminScope: async () => role === "admin" },
    requireUser: () => async (c, next) => {
      c.set("user", { subject: actor, raw: { db: database, ac: role, name: "Manager" }, rawToken: "" });
      await next();
    },
    assertWorkspaceWritable: async () => { if (!writable) throw new HttpError(409,"read-only","只读"); },
  }).onError(handleError);
  const path = "/api/workspaces/example/claims-portal/paper";
  const rosterId = "creditor_roster:own";
  const post = (input: Record<string,unknown>) => app.request(path, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ rosterId, ...input }) });
  const begin = { action: "begin", actor: "forged", received: "2024-02-01", zone: "Asia/Shanghai", source: "邮寄",
    creditor: "Paper", identity: "DOC", items: [{ title: "Paper", nature: "ordinary", principal: 33 }] };
  expect((await post(begin)).status).toBe(403);
  role = "admin";
  writable = false;
  expect((await post(begin)).status).toBe(409);
  writable = true;
  for (const received of ["2099-01-01", "2024-02-31"]) expect((await post({ ...begin, received })).status).toBe(400);
  const starts = await Promise.all([post(begin), post(begin)]);
  expect(starts.map(response => response.status).sort()).toEqual([200, 409]);
  expect((await post(begin)).status).toBe(409);
  const read = async () => (await (await post({ action:"read" })).json()) as { draft: { id: string; files: { id: string }[] } };
  const { draft } = await read();
  const account = { workspaceDb: database, rosterId };
  await expect(service.saveDraft({ ...account, draft:{ principal: 44 } })).rejects.toMatchObject({status:409});
  const upload = (supplement = false) => {
    const form = new FormData();
    form.set("file", new File(["receipt"], "收件.txt", { type: "text/plain" }));
    form.set("attachmentType", "other");
    return app.request(path + "/" + rosterId + "/" + draft.id + "/attachments" + (supplement ? "?addition=1" : ""), { method: "POST", body: form });
  };
  role = "participant";
  expect((await upload()).status).toBe(403);
  role = "admin";
  expect((await upload()).status).toBe(200);
  expect((await upload()).status).toBe(200);
  expect(objects.size).toBe(1);
  const files = (await read()).draft.files.map(file => file.id);
  expect(files).toHaveLength(1);
  expect((await post({ action: "submit", id: draft.id, files: ["claim_attachment:wrong"] })).status).toBe(409);
  const submit = { action:"submit", id:draft.id, files };
  expect((await post({ ...submit, files: [] })).status).toBe(400);
  expect((await post(submit)).status).toBe(200);
  expect((await post(submit)).status).toBe(409);
  expect((await upload()).status).toBe(409);
  const result = await service.getSubmission(account);
  expect(result.submission).toMatchObject({ status:"submitted", principal:33,
    paper: { received: "2024-02-01", review:true, zone:"Asia/Shanghai" } });
  expect(result.progress.events[0]).toMatchObject({ stage: "submitted", actor: "管理人" });
  expect(result.submission?.isLateSupplement).toBeUndefined();
  expect(JSON.stringify(result.submission)).not.toContain("operator");
  expect((await root.query("SELECT actor,action FROM claim_paper_audit ORDER BY action").collect())[0])
    .toEqual(["received","submitted","uploaded"].map(action => ({ actor:"operator",action })));
  const history = async () => {
    const response = await post({ action: "history" });
    expect(response.status).toBe(200);
    return ((await response.json()) as { history: import("@surreal-ck/shared/claims-portal").PaperHistory }).history;
  };
  expect((await post({action:"read"})).status).toBe(409);
  expect(await (await post({action:"read",includeHistory:true})).json()).toMatchObject({submittedId:draft.id});
  const addition = { action:"add", id:draft.id, received:"2024-02-02", note:"补充证明", version:1, decision:0, files:[] };
  role = "participant";
  expect((await post(addition)).status).toBe(403);
  role = "admin";
  expect((await post({...addition,note:"  "})).status).toBe(400);
  expect((await post({...addition,files})).status).toBe(409);
  expect((await post(addition)).status).toBe(200);
  expect((await post(addition)).status).toBe(409);
  const first = (await history()).items[0]!;
  expect(first).toMatchObject({note:"补充证明",version:1,by:"Manager"});
  const correction = {...addition,version:2,corrects:first.id,note:"更正说明",reason:"更正页数"};
  expect((await post(correction)).status).toBe(200);
  expect((await history()).items.map(x=>[x.note,x.previous])).toEqual([["更正说明",1],["补充证明",undefined]]);
  writable=false;
  expect((await history()).items).toHaveLength(2);
  expect((await post(addition)).status).toBe(409);
  writable=true;
  await root.query(`
    CREATE user:fixture_admin SET subject="admin",email="admin@example.test",kind="human",is_admin=true;
    UPDATE $s SET portal_stage="accepted",portal_stage_by="admin";
  `,{s:new StringRecordId(draft.id)}).collect();
  const admin = await login("admin");
  const verify = { action: "verify", id: draft.id, outcome: "verified", confirm: true };
  expect((await history()).check).toMatchObject({ outcome: "pending", canExcept: false });
  expect((await post(verify)).status).toBe(403);
  expect((await post({ ...verify, outcome: "exception", reason: "No" })).status).toBe(403);
  actor = "admin";
  expect((await history()).check?.canVerify).toBe(true);
  expect((await post({ ...verify, confirm: false })).status).toBe(400);
  writable = false;
  expect((await post(verify)).status).toBe(409);
  writable = true;
  expect((await post(verify)).status).toBe(200);
  expect((await post(verify)).status).toBe(409);
  actor = "operator";
  expect((await history()).check).toMatchObject({ outcome: "verified", reviewer: "admin" });
  await root.query('UPDATE user SET display_name="林录入" WHERE subject="operator"').collect();
  const named = await history();
  expect(named.enteredBy).toBe("operator");
  expect(named.members).toContainEqual({ subject: "operator", label: "林录入" });
  expect(named.members).toContainEqual({ subject: "admin", label: "admin@example.test" });
  expect(named.items[0]?.actor).toBe("operator");
  expect(JSON.stringify(await service.getSubmission(account))).not.toMatch(/林录入|admin@example\.test|operator@example\.test/);
  await root.query('UPDATE $s SET portal_stage="under_review",portal_stage_by="admin"', {s:new StringRecordId(draft.id)}).collect();
  const decide = (version:number) => admin.query(`CREATE claim_decision SET submission_id=$s, version=$version,
    confirmed_principal=33,confirmed_interest=0,confirmed_penalty=0,unconfirmed_amount=0,reason="决定";`,
    {s:new StringRecordId(draft.id),version}).collect();
  await decide(1);
  expect((await upload(true)).status).toBe(200);
  expect((await service.getSubmission(account)).attachments).toHaveLength(1);
  expect((await root.query("SELECT id FROM claim_attachment").collect())[0]).toHaveLength(1);
  const staged = (await history()).staged;
  expect(staged).toHaveLength(1);
  expect((await post({...addition,decision:1,version:3,note:"",files:staged.map(f=>f.id)})).status).toBe(200);
  const next = (await history()).items[0]!;
  expect(next).toMatchObject({decision:1,files:["收件.txt"]});
  const pending = await service.getSubmission(account);
  expect(pending.attachments).toHaveLength(2);
  expect(pending.decisions).toHaveLength(1);
  expect(pending.submission?.paper?.additions?.at(-1)?.status).toBe("checking");
  const review = {action:"dispose",id:draft.id,addition:next.id,decision:1,outcome:"reconsider",reason:"内部意见"};
  expect((await post(review)).status).toBe(200);
  expect((await post(review)).status).toBe(409);
  expect((await history()).items[0]?.review?.outcome).toBe("reconsider");
  await decide(2);
  const reviewed = await service.getSubmission(account);
  expect(reviewed.decisions).toHaveLength(2);
  expect(reviewed.submission?.paper?.additions?.at(-1)?.status).toBe("checked");
  expect(JSON.stringify(reviewed.submission)).not.toMatch(/Manager|operator|内部意见|补充证明/);
  const later = {...addition,decision:2,version:4};
  expect((await post(later)).status).toBe(200);
  const returned = {...review,addition:(await history()).items[0]!.id,outcome:"return",decision:2};
  expect((await post(returned)).status).toBe(400);
  expect((await post({...returned,request:"请补交收据"})).status).toBe(200);
  const publicCopy = (await service.getSubmission(account)).submission;
  expect(publicCopy?.paper?.additions?.at(-1)).toMatchObject({status:"requested",request:"请补交收据"});
  expect(JSON.stringify(publicCopy)).not.toMatch(/Manager|operator|内部意见|补充证明/);
  expect((await post({...later,version:5,corrects:returned.addition,reason:"补交",note:"说明修订"})).status).toBe(200);
  const afterCorrection = (await service.getSubmission(account)).submission?.paper?.additions;
  expect(afterCorrection?.at(-1)?.status).toBe("checking");
  expect(afterCorrection?.some(r=>r.request)).toBe(false);
  expect((await history()).items).toHaveLength(5);
  expect((await post({...later,version:6,corrects:returned.addition,reason:"重复更正"})).status).toBe(409);
  const attempts = await Promise.all([post({...later,version:6}),post({...later,version:6})]);
  expect(attempts.map(r=>r.status).sort()).toEqual([200,409]);
  const participant = await login("participant");
  expect((await participant.query("SELECT * FROM claim_paper_addition").collect())[0]).toEqual([]);
  expect((await participant.query("SELECT * FROM claim_paper_disposition").collect())[0]).toEqual([]);
  await participant.query("DELETE claim_paper_addition").collect().catch(()=>{});
  expect((await history()).items).toHaveLength(6);
  await root.query('UPDATE user:fixture_admin SET disabled_at=time::now()').collect();
  const removed = await history();
  expect(removed.check?.reviewer).toBe("admin");
  expect(removed.members?.some(member => member.subject === "admin")).toBe(false);
  await expect(root.query("DELETE claim_paper_addition").collect()).rejects.toThrow();
  await expect(root.query("UPDATE claim_paper_disposition SET reason='edited'").collect()).rejects.toThrow();
},30000);


test("paper receipt day uses the case timezone even across a UTC day boundary", () => {
  const now = Date.parse("2026-12-21T16:00:00Z");
  expect(paperToday("Asia/Shanghai", now)).toBe("2026-12-22");
  expect(paperToday("America/Phoenix", now)).toBe("2026-12-21");
  expect(() => paperToday("Invalid/Zone", now)).toThrow();
});

for (const initial of [119, 120]) {
  forkTest(`120 paper compatibility: ${initial === 119 ? "upgrade with open draft" : "fresh database"} and legacy review`, async () => {
    const { root, service, scripts, database, login, apply } = await fixture(initial, true);
    expect(scripts.slice(0,120).map(s=>s.version)).toEqual(Array.from({length:120},(_,i)=>i+1));
    const version = async () => (await root.query("SELECT VALUE version FROM ONLY schema_version:current").collect())[0];
    expect(await version()).toBe(initial);
    await root.query(`
      CREATE bankruptcy_case:current SET case_name="Compatibility";
      CREATE creditor_roster:compat SET name="Fixture", identity_code="LEGACY", subject_type="enterprise";
    `).collect();
    const rosterId = "creditor_roster:compat";
    const paper = (body: Record<string,unknown>) => service.paper(database, "admin", "Fixture", {rosterId, ...body});
    const admin = await login("admin");
    const conn = {
      query: async <T>(sql:string, vars?:Record<string,unknown>) => (await admin.query<[T[]]>(sql,vars).collect())[0],
    } as SurrealConn;
    await paper({action:"begin", zone:"Asia/Shanghai", received:"2024-02-01", source:"mail",
      identity:"LEGACY",creditor:"Fixture",items:[{title:"Invoice",nature:"ordinary",principal:33}]});
    const before = await paper({action:"read"});
    if (!("draft" in before) || !before.draft) throw new Error("Missing legacy draft");
    const id = before.draft.id;
    if (initial === 119) await apply(scripts[119]!);
    expect(await version()).toBe(120);
    const file = await service.uploadBytes({workspaceDb:database,rosterId,paper:{actor:"admin",submission:id},
      attachmentType:"other",fileName:"original.txt",contentType:"text/plain",bytes:new TextEncoder().encode("scan"),byteSize:4});
    expect(await paper({action:"submit",id,files:[file.id]})).toMatchObject({receipt:expect.any(String)});
    for (const stage of ["accepted","under_review"] as const) {
      await advanceClaimProgress(conn,{submissionId:id,stage,actor:"admin"});
    }
    await publishClaimDecision(conn,id,{confirmedPrincipal:33,confirmedInterest:0,confirmedPenalty:0,unconfirmedAmount:0,reason:"Confirmed"});
    const result = await service.getSubmission({workspaceDb:database,rosterId});
    expect(result.progress.stage).toBe("decision_published");
    expect(result.decisions).toMatchObject([{version:1,confirmedPrincipal:33}]);
    expect(result.attachments[0]?.id).toBe(file.id);
  },30000);
}

forkTest("121 paper check: legacy continuity, separate reviewer and single-admin exception", async () => {
  const { root, scripts, apply, login } = await fixture(120);
  const seed = async (key: string) => {
    const id = new RecordId("claim_submission", key);
    await root.query(`
      CREATE $roster SET name="Fixture", identity_code=$key, subject_type="enterprise";
      CREATE $id SET roster_id=$roster, identity_code=$key, status="draft", paper_actor="admin",
        paper_name="Operator", paper_received="2024-02-01", paper_source="mail", paper_zone="Asia/Shanghai", paper_review=false;
      UPDATE $id SET status="submitted", portal_stage="submitted", portal_stage_by="paper-manager", submitted_at=time::now();
      UPDATE $id SET portal_stage="accepted", portal_stage_by="admin";
    `, { roster: new RecordId("creditor_roster", key), key, id }).collect();
    return id;
  };
  await root.query('CREATE user:operator SET subject="admin", kind="human", email="admin@example.test", is_admin=true').collect();
  const legacy = await seed("legacy");
  await apply(scripts[120]!);
  const admin = await login("admin");
  const advance = (id: typeof legacy) => admin.query('UPDATE $id SET portal_stage="under_review", portal_stage_by="admin"', { id }).collect();
  await advance(legacy);
  const one = await seed("single");
  const participant = await login("participant");
  expect((await participant.query("SELECT * FROM claim_paper_check").collect())[0]).toEqual([]);
  await participant.query('UPDATE claim_paper_check SET outcome="verified", reviewer="participant", reviewed_at=time::now()').collect().catch(() => {});
  expect((await root.query('SELECT VALUE outcome FROM claim_paper_check').collect())[0]).toEqual(["pending"]);
  const two = await seed("pair");
  const check = (db: Surreal, id: typeof one, reviewer: string, reason?: string) => db.query(
    'UPDATE claim_paper_check SET reviewer=$reviewer, reviewed_at=time::now(), outcome=$outcome, reason=$reason WHERE submission_id=$id',
    { id, reviewer, outcome: reason === undefined ? "verified" : "exception", reason }).collect();
  await expect(advance(one)).rejects.toThrow("paper-check-required");
  await expect(check(admin, one, "admin")).rejects.toThrow("paper-check-denied");
  await expect(check(admin, one, "admin", "  ")).rejects.toThrow("paper-check-denied");
  await check(admin, one, "admin", "Sole administrator");
  await advance(one);
  await root.query('CREATE user:second SET subject="second", kind="human", email="second@example.test", is_admin=true').collect();
  await expect(check(admin, two, "admin", "invalid")).rejects.toThrow("paper-check-denied");
  await expect(check(admin, two, "second")).rejects.toThrow("paper-check-denied");
  const second = await login("admin", "second");
  await expect(check(second, one, "second")).rejects.toThrow("paper-check-denied");
  await expect(advance(two)).rejects.toThrow("paper-check-required");
  await check(second, two, "second");
  await advance(two);
  expect((await admin.query('SELECT VALUE outcome FROM claim_paper_check ORDER BY outcome').collect())[0])
    .toEqual(["exception", "verified"]);
  await expect(admin.query("DELETE claim_paper_check").collect()).rejects.toThrow();
}, 30000);

forkTest("122 paper assignments: member scope and intake lifecycle", async () => {
  const { root, login, scripts, apply, service, database } = await fixture(121, true);
  await root.query(`
    CREATE bankruptcy_case:current SET case_name="Example";
    CREATE creditor_roster:one SET name="One", identity_code="ONE", subject_type="enterprise";
    CREATE creditor_roster:two SET name="Two", identity_code="TWO", subject_type="enterprise";
  `).collect();
  const admin = await login("admin");
  const member = await login("participant");
  await apply(scripts[121]!);
  const [rows] = await admin.query("SELECT id FROM creditor_roster").collect();
  expect(rows).toHaveLength(2);
  expect((await member.query("SELECT id FROM claim_paper_task").collect())[0]).toEqual([]);
  const caller = (client: Surreal) => ({query: (sql: string, vars?: Record<string,unknown>) => client.query(sql, vars).collect()});
  const manager = caller(admin);
  const clerk = caller(member);
  const roster = "creditor_roster:one";
  const { people } = await paperTasks(manager, true);
  expect(people).toHaveLength(1);
  const batch = {member:people[0]!.id, rosters:[roster, "creditor_roster:two"]};
  await managePaperTasks(manager, "admin", batch);
  const { tasks } = await paperTasks(clerk, false);
  expect(tasks).toHaveLength(2);
  const task = tasks.find(t=>t.roster===roster)!.id;
  expect(await requirePaperTask(clerk, "participant", roster, task)).toBe(task);
  expect((await member.query("SELECT id FROM creditor_roster").collect())[0]).toEqual([]);
  await expect(managePaperTasks(manager,"admin",batch)).rejects.toMatchObject({status:409});
  await managePaperTasks(manager,"admin",{action:"withdraw",task});
  expect((await paperTasks(clerk,false)).tasks).toHaveLength(1);
  await expect(requirePaperTask(clerk,"participant",roster,task)).rejects.toMatchObject({status:403});
  const app = createClaimsPortalRoutes({ service, openCallerSession: () => login("participant"),
    workspaceScope:{ hasCurrentAdminScope:async()=>false,
      resolveCollaborationScope:async()=>({kind:"participant",scope:{db:database,ac:"participant"}}) },
    requireUser:()=>async (c,next)=>{
      c.set("user",{subject:"participant",rawToken:"",raw:{db:database,ac:"participant"}});
      await next();
    },
  }).onError(handleError);
  const path = "/api/workspaces/example/claims-portal/paper";
  const rosterId="creditor_roster:two";
  let second=tasks.find(t=>t.roster===rosterId)!.id;
  const post=(action:string,extra:Record<string,unknown>={})=>app.request(path,{method:"POST",
    headers:{"content-type":"application/json"},body:JSON.stringify({action,task:second,rosterId,...extra})});
  expect((await post("read",{rosterId:roster})).status).toBe(403);
  for (const action of ["add","dispose","history","verify","assign","withdraw"]) {
    expect((await post(action)).status).toBe(403);
  }
  const begin={received:"2024-02-01",zone:"Asia/Shanghai",source:"mail",identity:"TWO",creditor:"Two",
    items:[{title:"Invoice",nature:"ordinary",principal:33}]};
  expect((await post("begin",begin)).status).toBe(200);
  const draft = async () => (await (await post("read")).json() as {draft:{id:string;files:{id:string}[]}}).draft;
  const {id}=await draft();
  const upload=async (extra="")=>{
    const form=new FormData();
    form.set("file",new File(["receipt"],"receipt.txt",{type:"text/plain"}));
    form.set("attachmentType","other");
    return app.request(path+"/"+rosterId+"/"+id+"/attachments?task="+encodeURIComponent(second)+extra,{method:"POST",body:form});
  };
  expect((await upload("&addition=1")).status).toBe(403);
  expect((await upload()).status).toBe(200);
  const files=(await draft()).files.map(f=>f.id);
  expect(files).toHaveLength(1);
  await managePaperTasks(manager,"admin",{action:"withdraw",task:second});
  expect((await post("submit",{id,files})).status).toBe(403);
  expect((await upload()).status).toBe(403);
  expect((await member.query("SELECT id FROM creditor_roster").collect())[0]).toEqual([]);
  await managePaperTasks(manager,"admin",{...batch,rosters:[rosterId]});
  const old=second;
  second=(await paperTasks(clerk,false)).tasks[0]!.id;
  expect(second).not.toBe(old);
  expect((await post("read",{task:old})).status).toBe(403);
  expect((await draft()).id).toBe(id);
  expect((await post("submit",{id,files})).status).toBe(200);
  expect((await post("read")).status).toBe(403);
  expect((await upload()).status).toBe(403);
  expect((await paperTasks(clerk,false)).tasks).toHaveLength(0);
  expect((await member.query("SELECT id FROM claim_submission; SELECT id FROM claim_attachment").collect())).toEqual([[],[]]);
  expect((await admin.query("SELECT outcome FROM claim_paper_check").collect())[0]).toEqual([{outcome:"pending"}]);
  expect((await service.getSubmission({workspaceDb:database,rosterId})).submission?.principal).toBe(33);
  await expect(managePaperTasks(manager,"admin",batch)).rejects.toMatchObject({status:409});
  expect((await paperTasks(manager,true)).tasks).toHaveLength(0);
  await managePaperTasks(manager,"admin",{...batch,rosters:[roster]});
  await service.paper(database,"admin","Admin",{action:"begin",...begin,rosterId:roster,identity:"ONE",creditor:"One"});
  expect((await paperTasks(clerk,false)).tasks).toHaveLength(0);
  const other=await login("participant","other");
  expect((await other.query("SELECT id FROM claim_submission").collect())[0]).toHaveLength(2);
  expect((await other.query("SELECT id FROM claim_paper_task").collect())[0]).toEqual([]);
}, 30000);
