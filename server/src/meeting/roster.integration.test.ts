import type { TallyNotice } from "@surreal-ck/shared/roster-meeting-tally";
import { isWorkspaceReadOnly, workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";
import { formatVoterStandingZh, type VoterStanding } from "@surreal-ck/shared/roster-meeting-voting";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chown, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENTITY_TABLE_MEMBER_PERMISSIONS } from "@surreal-ck/shared";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { buildCreateArchiveSheetsTransaction } from "@surreal-ck/shared/roster-archive-provisioning";
import { ARCHIVE_SHEET_SPECS } from "@surreal-ck/shared/workbook-system-specs";
import { EDGE_IP_HEADER, PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
import { Hono, type MiddlewareHandler } from "hono";
import { DirectFileOutput, EgressClient, EgressInfo, EgressStatus, ParticipantInfo, Room, RoomServiceClient, TwirpError, WebhookEvent } from "livekit-server-sdk";
import { SignJWT, decodeJwt, exportJWK, generateKeyPair, jwtVerify } from "jose";
import { DateTime, RecordId, StringRecordId, Surreal, Table, TextCodec, type SurrealSession } from "surrealdb";
import PDFDocument from "pdfkit";
import edge from "../../../cloudflare/edge-proxy";
import productionFork from "../../../scripts/ci/production-fork.json";
import { websocketProbe } from "../../test/websocket-probe";
import { createCallerSession } from "../ai/caller-session";
import { ClaimsPortalService } from "../claims-portal/service";
import { migrateAllWorkspaces } from "../db/migration-runner";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { materializeWorkspaceMigrationSql } from "../db/workspace-migration-execution";
import { createSystemWorkbookSessions } from "../db/system-workbook-session";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { createPublicProtection, createSiteverify } from "../public-entry/protection";
import { createMeetingRosterRoutes } from "../routes/meeting-roster";
import { createClaimsPortalRoutes } from "../routes/claims-portal";
import { createMeetingSfuRoutes } from "../routes/meeting-sfu";
import type { MeetingRoomState } from "../routes/meeting-v2-state";
import { SurrealMeetingStore } from "../routes/meeting-v2-store";
import { createWorkspaceScopeModule } from "../workspaces/workspace-scope";
import { websocket } from "../websocket";
import { MeetingEvidenceArchive, workspaceHeld } from "./evidence-archive";
import { recordingBrowser } from "./evidence-browser-fixture";
import { privateEvidenceDirectory } from "./evidence-filesystem";
import { MeetingEvidenceLedger, verifyEvidenceArtifact } from "./evidence-ledger";
import { MeetingTrackRecording } from "./evidence-recording";
import { EvidenceVault, deriveEvidenceWorkspaceKey, evidenceHash } from "./evidence-vault";
import { RosterMeetingService } from "./roster";
import { callRosterGateway, RosterMeetingGateway } from "./roster-gateway";
import { publishPoll } from "./roster-votes";
import { PrivateMeetingSfu, type RosterSfuEvent, type SfuActor } from "./sfu";

import { startMemorySurrealFork, startRosterMemorySurrealFork } from "../../test/memory-surreal-fork";

const binary = process.env.SURREAL_BINARY;
const slug = "fixture";
const database = "ws_meeting_roster";
const origin = "https://meeting.test";
const admin = `/api/workspaces/${slug}/roster-meetings`;
const pub = "/api/meeting/roster";
const pepper = "x".repeat(32);

type ForkFixture = {
  root: Surreal; member: Surreal; owner: Surreal; url: string;
  gateway: RosterMeetingGateway;
  rootSession: (database: string) => Promise<SurrealSession>;
  login: () => Promise<void>;
  adminToken: (subject?: string, access?: "admin" | "participant", databaseRole?: "Viewer" | "Owner" | "Editor") => Promise<string>;
  verifyToken: (token: string) => ReturnType<typeof jwtVerify>;
};

async function seedWorkspaceScope(system: SurrealSession) {
  for (const file of ["001-init.surql", "004-quota-commercial-authority.surql", "005-quota-entitlement-reconciliation.surql",
    "009-workspace-provisioning-migration-gates.surql", "021-product-entitlement.surql",
    "048-remote-test-subjects.surql", "072-hosted-workspace-write-state.surql", "100-trial-write-state.surql"]) {
    await system.query(await readFile(new URL(`../../../shared/sql/system/${file}`, import.meta.url), "utf8")).collect();
  }
  await system.query(`
    CREATE workspace:fixture SET db_name = $database, slug = $slug, owner_subject = 'fixture-admin', name = '会议', status = 'active',
      desired_entitlement = resource_entitlement:fixture, applied_entitlement = resource_entitlement:fixture,
      desired_quota_projection = quota_policy_projection:fixture, applied_quota_projection = quota_policy_projection:fixture;
    CREATE user_workspace_index:admin SET subject = 'fixture-admin', db_name = $database, workspace = workspace:fixture, role = 'admin';
    CREATE workspace_quota_runtime:fixture SET workspace = workspace:fixture, sync_state = 'in_sync', service_mode = 'standard',
      quota_compliance = 'compliant', capacity_state = 'normal', ledger_state = 'ready', usage_trusted = true, last_native_audit_at = time::now();
  `, { database, slug }).collect();
}

test.skipIf(!binary)("真实 fork：会议巡检只选原工作区仍有效的回执，保留历史并允许恢复后收尾", async () => {
  const { RosterSettlementStore } = await import("./roster-settlement");
  const fork = startMemorySurrealFork(binary!);
  try {
    await fork.ready();
    const system = await fork.connect({ namespace: "main", database: "_system" });
    await seedWorkspaceScope(system);
    for (const file of ["065-hosted-commercial-product-plans.surql", "105-roster-meeting-settlement.surql"]) {
      await system.query(await readFile(new URL(`../../../shared/sql/system/${file}`, import.meta.url), "utf8")).collect();
    }
    const store = new RosterSettlementStore(async (sql, vars) => system.query(sql, vars).collect());
    await system.query(`
      CREATE roster_meeting_settlement:gone SET workspace=workspace:gone, database='ws_gone',
        meeting='roster_meeting:gone', started_at=time::now();
      CREATE roster_meeting_settlement:reused SET workspace=workspace:fixture, database='ws_old',
        meeting='roster_meeting:reused', started_at=time::now();
      CREATE roster_meeting_settlement:current SET workspace=workspace:fixture, database=$database,
        meeting='roster_meeting:current', started_at=time::now();
    `, { database }).collect();
    const check = async (expected: string[]) => {
      expect((await store.due()).map(row => row.database)).toEqual(expected);
      expect((await store.ballots.active()).map(row => row.database)).toEqual(expected);
    };
    await check([database]);
    const [selected] = await store.due();
    if (!selected) throw new Error("未选中当前工作区回执");
    // 扫描与处理之间归档时，事务内的授权检查仍须拒绝。
    await system.query("UPDATE workspace:fixture SET status='archived'").collect();
    await expect(store.attention(selected)).rejects.toMatchObject({ code: "workspace-read-only" });
    await check([]);
    await system.query("UPDATE workspace:fixture SET status='active'").collect();
    await check([database]);
    expect(await system.query("SELECT VALUE count() FROM roster_meeting_settlement WHERE completed_at=NONE GROUP ALL").collect()).toEqual([[3]]);
  } finally { await fork.close(); }
}, 30_000);

async function withFork(run: (fixture: ForkFixture) => Promise<void>, seedBeforeUpgrade?: (db: Surreal) => Promise<unknown>) {
  const pinned = productionFork.memory_compat;
  const version = await Bun.file(binary!).exists() ? Bun.spawnSync([binary!, "version"]) : undefined;
  const reported = version?.stdout.toString().trim().match(/^(\S+) for \S+ on \S+$/u)?.[1];
  if (!version?.success || reported !== pinned.version) {
    throw new Error(`名册联测需要精确锁定的公司 fork ${pinned.version}`);
  }
  const keys = await generateKeyPair("ES256");
  const publicKey = await exportJWK(keys.publicKey);
  const fork = startRosterMemorySurrealFork(binary!, [{ ...publicKey, kid: "fixture", alg: "ES256", use: "sig" }]);
  const { issuer, url, authentication } = fork;
  const root = new Surreal();
  const member = new Surreal();
  const owner = new Surreal();
  const adminToken = (subject = "fixture-admin", access: "admin" | "participant" = "admin", databaseRole?: "Viewer" | "Owner" | "Editor") => new SignJWT({
    ns: "main", db: database, ac: access, RL: [databaseRole ?? (access === "admin" ? "Owner" : "Editor")], email: "admin@example.test",
  }).setSubject(subject).setIssuer(issuer).setExpirationTime("120s").setIssuedAt()
    .setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
  const sessions = new Map<string, Promise<SurrealSession>>();
  const openRootSession = async (database: string) => {
    const db = await root.forkSession();
    await db.use({ namespace: "main", database });
    return db;
  };
  const rootSession = (database: string) => {
    const session = sessions.get(database) ?? openRootSession(database);
    sessions.set(database, session);
    return session;
  };
  const gatewaySecret = crypto.randomUUID();
  const gateway = new RosterMeetingGateway(() => gatewaySecret, { url, namespace: "main", credentialSession: rootSession });
  try {
    // The CLI banner abbreviates the source SHA; the live capability must match all 40 characters.
    const identity = await fork.ready(pinned.commit);
    expect(identity?.build?.git_sha).toBe(pinned.commit);
    await root.connect(url, { authentication, namespace: "main", database });
    const migrations = await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` });
    for (const migration of migrations.filter(({ version }) => version <= 73)) await root.query(migration.sql).collect();
    await root.query(`
      UPDATE workspace_resource_quota:current SET plan = resource_quota_plan:max;
      CREATE workbook_template:fixture SET key = "fixture", label = "会议模板",
        roster_meeting_presets = [{ key: "entry", label: "核验入口", sheet_key: "roster", display_key: "name",
          check_key: "check", check_mode: "suffix4", admission: "waiting", concurrency: "reject" }];
      CREATE workbook:roster SET name = "名册", template = workbook_template:fixture;
      CREATE sheet:roster SET workbook = workbook:roster, label = "名册", table_name = "test_roster",
        template_sheet_key = "roster", column_defs = [{ key: "name" }, { key: "check" }, { key: "weight", field_type: "decimal" }];
      DEFINE TABLE test_roster SCHEMALESS;
      CREATE test_roster:first SET name = "=示例", check = "A1234", weight = 7.25dec;
      CREATE test_roster:second SET name = "示例二", check = "A5678", weight = 11.5dec;
      CREATE test_roster:third SET name = "示例三", check = "A9101";
      DEFINE TABLE ent_test_attendance SCHEMALESS;
      DEFINE TABLE ent_test_votes SCHEMALESS;
      CREATE sheet:attendance SET workbook = workbook:roster, label = "签到", table_name = "ent_test_attendance",
        column_defs = [{ key: "meeting_id" }, { key: "subject_id" }, { key: "name" }, { key: "attended", field_type: "checkbox" },
          { key: "duration_ms", field_type: "number" }, { key: "segments" }, { key: "timeline" }];
      CREATE sheet:votes SET workbook = workbook:roster, label = "表决", table_name = "ent_test_votes",
        column_defs = [{ key: "meeting_id" }, { key: "poll_id" }, { key: "title" }, { key: "version" },
          { key: "option" }, { key: "label" }, { key: "count", field_type: "number" }, { key: "weight", field_type: "number" },
          { key: "ballots" }];
      CREATE user:fixture SET email = "member@example.test", kind = "human", is_admin = false;
      CREATE user:admin SET email = "admin@example.test", subject = "fixture-admin", kind = "human", is_admin = true;
      DEFINE ACCESS member_record ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM user:fixture) DURATION FOR SESSION 1h;
      DEFINE TABLE ent_unrelated SCHEMALESS PERMISSIONS FULL;
      CREATE ent_unrelated:sample SET value = "fixture";
      CREATE roster_meeting:legacy SET title = "已有会议", roster_sheet = sheet:roster,
        display_field = 'name', admission = 'direct', created_by = 'fixture-admin', scheduled_at = time::now();
      UPSERT schema_version:current SET version = 73;
    `).collect();
    await seedBeforeUpgrade?.(root);
    await seedWorkspaceScope(await rootSession("_system"));
    const migrationOptions = { namespace: "main", loadScripts: async () => migrations };
    const upgraded = await migrateAllWorkspaces(await rootSession("_system"), migrationOptions);
    expect(upgraded.migrated).toEqual([expect.objectContaining({
      dbName: database, fromVersion: 73, toVersion: migrations.at(-1)?.version,
    })]);
    const rechecked = await migrateAllWorkspaces(await rootSession("_system"), migrationOptions);
    expect(rechecked).toEqual({ total: 1, migrated: [], held: [] });
    await run({ root, member, owner, url, rootSession, adminToken, gateway,
      verifyToken: (token) => jwtVerify(token, keys.publicKey, { issuer }), async login() {
      await member.connect(url, { namespace: "main", database });
      await member.signin({ namespace: "main", database, access: "member_record", variables: {} });
      await owner.connect(url);
      await owner.authenticate(await adminToken());
      await owner.use({ namespace: "main", database });
    } });
  } finally {
    gateway.close();
    await Promise.allSettled([member.close(), owner.close(), root.close()]);
    await fork.close();
  }
}

test.skipIf(!binary)("真实 fork：试用截止优先于较晚的资源截止，保留期只读且已有会议可收尾", () =>
  withFork(async ({ root, rootSession }) => {
    const system = await rootSession("_system");
    await system.query(`
      CREATE quota_subscription:s SET billing_account=billing_account:p, source="manual", status="trialing",
        revision=1, correlation_id="fixture", trial_start=time::now()-6d, trial_end=time::now()+1h;
      CREATE quota_subscription_item:i SET workspace=workspace:fixture, subscription=quota_subscription:s,
        status="active", plan_revision=quota_plan_revision:p, effective_from=time::now()-6d,
        effective_until=time::now()+1d, revision=1, correlation_id="fixture";
    `).collect();
    const project = () => system.query(`BEGIN; ${workspaceWriteStateProjectionSql("workspace:fixture")} COMMIT;`).collect();
    await project();
    expect(await root.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([true]);
    expect(await isWorkspaceReadOnly(database, system)).toBeFalse();
    await system.query("UPDATE quota_subscription:s SET trial_end=time::now()-1m;").collect();
    await project();
    expect(await root.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([false]);
    expect(await isWorkspaceReadOnly(database, system)).toBeTrue();
    expect(await isWorkspaceReadOnly(database, system, "ongoing-meeting")).toBeFalse();
    await system.query("UPDATE quota_subscription:s SET trial_end=time::now()+1h;").collect();
    await project();
    expect(await root.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([true]);
  }), 30_000);

test.skipIf(!binary)("真实 fork：拒绝 Owner 手工绑定，保留存量，由系统会话绑定会议归档和债权预置表", () => withFork(async ({
  root, owner, login, rootSession, url, gateway, adminToken, verifyToken,
}) => {
  await login();
  const caller = { query: (sql: string, vars?: Record<string, unknown>) => owner.query(sql, vars).collect() };
  const system = createSystemWorkbookSessions({ url, namespace: "main", secret: crypto.randomUUID(), getMaintenance: rootSession });
  const service = new RosterMeetingService({ getPepper: () => pepper, getSession: gateway.session.bind(gateway), getSystemWorkbookSession: system.session });
  const workspaceScope = createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" });
  const requireUser = (): MiddlewareHandler<AppBindings> => async (c, next) => {
    const rawToken = (c.req.header("authorization") ?? "").slice(7);
    const { payload } = await verifyToken(rawToken);
    c.set("user", { subject: payload.sub!, raw: payload, rawToken });
    await next();
  };
  const openCallerSession: typeof createCallerSession = (token, options) => createCallerSession(token, { ...options, surrealUrl: url });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    service, workspaceScope, openCallerSession, requireUser,
  })).route("/", createClaimsPortalRoutes({
    service: new ClaimsPortalService({ resolveWorkspace: async () => ({ dbName: database }) }),
    workspaceScope, openCallerSession, requireUser, systemWorkbookSession: system.session,
  }));
  try {
    await root.query(`
      REMOVE EVENT resource_quota_guard ON TABLE sheet;
      DELETE workspace_resource_quota:current;
      DEFINE QUOTA ON DATABASE ${database}
        RULE entity_tables FOR TABLE MATCH REGEX /^ent_/ LIMIT 0
        RULE entity_fields FOR FIELD MATCH REGEX /^ent_/ LIMIT 0;
    `).collect();
    expect(await caller.query("RETURN session::ac();")).toEqual(["admin"]);
    await owner.query("DEFINE TABLE manual_fixture SCHEMALESS;").collect();
    await expect(owner.query("CREATE sheet:manual SET workbook = workbook:roster, label = '手工', table_name = 'manual_fixture';").collect())
      .rejects.toThrow(/sheet-binding:quota-counted-entity-required/u);
    await expect(owner.query("CREATE sheet:claims_manual SET workbook = workbook:roster, label = '手工', table_name = 'creditor_roster';").collect())
      .rejects.toThrow(/sheet-binding:quota-counted-entity-required/u);
    expect(await caller.query("UPDATE sheet:roster SET label = '存量' RETURN VALUE label;")).toEqual([["存量"]]);
    await expect(owner.query("UPDATE sheet:roster SET workbook = workbook:other;").collect())
      .rejects.toThrow(/sheet-binding:quota-counted-entity-required/u);
    await expect(owner.query("DEFINE TABLE ent_bindable SCHEMALESS;").collect()).rejects.toThrow(/quota/iu);

    const headers = { authorization: `Bearer ${await adminToken()}`, "content-type": "application/json" };
    const oneClick = (language: "en" | "zh") => app.request(admin + "/roster_meeting:legacy/archive-config", {
      method: "POST", headers, body: JSON.stringify({ language }),
    });
    const archive = await oneClick("en");
    const config = await archive.json() as { createdCount?: number; ballotSheet?: string };
    expect({ status: archive.status, body: config }).toEqual({ status: 200, body: expect.objectContaining({ createdCount: 1 }) });
    expect(await caller.query("SELECT VALUE table_name FROM type::record($id);", { id: config.ballotSheet }))
      .toEqual([[expect.stringMatching(/^mtg_arch_[a-f0-9]{16}$/u)]]);
    const archiveId = new StringRecordId(config.ballotSheet!);
    expect(await owner.select<{ label: string }>(archiveId)).toMatchObject({ label: "Meeting ballot details" });
    expect(await (await oneClick("zh")).json()).toEqual(expect.objectContaining({ createdCount: 0, ballotSheet: config.ballotSheet }));
    expect(await owner.select<{ label: string }>(archiveId)).toMatchObject({ label: "Meeting ballot details" });
    const chineseSheet = buildCreateArchiveSheetsTransaction(
      "workbook:roster", [{ kind: "ballot", ...ARCHIVE_SHEET_SPECS.ballot }], { legacyRecordQuota: false },
    );
    await caller.query(chineseSheet.ddl, chineseSheet.bindings);
    await system.session(database).query(chineseSheet.createSheets, chineseSheet.bindings);
    for (const language of ["zh", "en"] as const) {
      const meeting = await app.request(admin, {
        method: "POST", headers,
        body: JSON.stringify({ title: `Archive language fixture ${language}`, scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", display_field: "name", admission: "waiting" }),
      });
      expect(meeting.status).toBe(201);
      const { id } = await meeting.json() as { id: string };
      const existing = await app.request(`${admin}/${encodeURIComponent(id)}/archive-config`, {
        method: "POST", headers, body: JSON.stringify({ language }),
      });
      expect(existing.status).toBe(200);
      expect(await existing.json()).toMatchObject({ createdCount: 0, ballotSheet: chineseSheet.createdIds.ballot });
    }
    const claims = () => app.request(`/api/workspaces/${slug}/claims-portal/workbook`, { method: "POST", headers });
    const first = await claims();
    expect(first.status).toBe(200);
    expect(await (await claims()).json()).toEqual(await first.json());
    expect(await root.query("SELECT VALUE table_name FROM sheet WHERE workbook = workbook:claims_reconciliation ORDER BY table_name;").collect())
      .toEqual([["creditor_roster", "enterprise_ledger"]]);
    expect(await system.session(database).query("SELECT * FROM ent_unrelated;")).toEqual([[]]);
    await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 1
      RULE entity_tables FOR TABLE MATCH REGEX /^ent_/ LIMIT 10
      RULE entity_fields FOR FIELD MATCH REGEX /^ent_/ LIMIT 10
      RULE counted_custom FOR TABLE MATCH EXACT counted_fixture LIMIT 1;`).collect();
    await owner.query("DEFINE TABLE ent_bindable SCHEMALESS; CREATE sheet:bindable SET workbook = workbook:roster, label = '实体', table_name = 'ent_bindable';").collect();
    await owner.query("DEFINE TABLE counted_fixture SCHEMALESS; CREATE sheet:counted SET workbook = workbook:roster, label = '计费', table_name = 'counted_fixture';").collect();
    await expect(system.session(database).query("DEFINE TABLE denied_fixture SCHEMALESS;")).rejects.toThrow(/permission/iu);
  } finally {
    system.close();
  }
}), 30_000);

test.skipIf(!binary)("真实 fork：两种会议网关的短期 token 失效后，并发读写仍使用网关身份", () => withFork(async ({ root, url, rootSession, gateway }) => {
  await root.query(`
    ALTER ACCESS roster_meeting_gateway ON DATABASE DURATION FOR TOKEN 4s, FOR SESSION 1h;
    ALTER ACCESS meeting_v2_gateway ON DATABASE DURATION FOR TOKEN 4s, FOR SESSION 1h;
  `).collect();
  const meeting = new RecordId("roster_meeting", "legacy");
  const roster = await gateway.session(database);
  const rosterIdentity = () => roster.query("RETURN session::ac(); SELECT title FROM ONLY $id;", { id: meeting });
  const store = new SurrealMeetingStore(pepper, { url, namespace: "main", credentialSession: rootSession });
  const state: MeetingRoomState = {
    host: "fixture-admin", expires: Date.now() + 60_000, ended: false, version: 1, locked: false,
    invite: null, members: [], invitees: [], guests: {}, signals: [],
  };
  try {
    await expect(rosterIdentity()).resolves.toEqual(["roster_meeting_gateway", { title: "已有会议" }]);
    expect(await store.write(database, "short-token", null, state)).toBe(true);
    expect(await store.read(database, "short-token")).toEqual({ revision: 0, state });

    // SDK 对短于提前续期窗口的 token 在 exp 时失效。等时钟越过两个连接的 exp。
    await Bun.sleep(4_500);
    const [identity, rosterWrite, v2Read, v2Write] = await Promise.all([
      rosterIdentity(),
      roster.query("UPDATE $id SET room_id = 'after-expiry' RETURN VALUE room_id;", { id: meeting }),
      store.read(database, "short-token").then((row) => row?.state.host),
      store.write(database, "short-token", 0, { ...state, locked: true }),
    ]);
    expect({ identity, rosterWrite, v2Read, v2Write }).toEqual({
      identity: ["roster_meeting_gateway", { title: "已有会议" }], rosterWrite: [["after-expiry"]],
      v2Read: state.host, v2Write: true,
    });
    expect(await store.read(database, "short-token")).toEqual({ revision: 1, state: { ...state, locked: true } });
  } finally {
    store.close();
  }
}), 30_000);

test.skipIf(!binary)("真实 fork：旧管理员 JWT 无法绕过成员、配额和服务模式复核", () => withFork(async (fixture) => {
  const { root, rootSession, adminToken, verifyToken, gateway } = fixture;
  const system = await rootSession("_system");
  const workspaceScope = createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" });
  const service = new RosterMeetingService({ getPepper: () => pepper, getSession: gateway.session.bind(gateway),
    resolveWorkspace: async () => ({ dbName: database }) });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    service, workspaceScope, requireUser: () => async (c, next) => {
      const rawToken = (c.req.header("authorization") ?? "").slice(7);
      const { payload } = await verifyToken(rawToken);
      c.set("user", { subject: payload.sub!, raw: payload, rawToken });
      await next();
    },
  }));
  const token = await adminToken();
  const headers = { authorization: `Bearer ${token}` };
  expect((await app.request(admin, { headers })).status).toBe(200);
  const deny = async () => {
    for (const path of [admin, admin + "/roster_meeting:fixture/passes", admin + "/roster_meeting:fixture/live-state",
      admin + "/roster_meeting:fixture/evidence/grant"]) {
      const response = await app.request(path, { headers, method: path.endsWith("/grant") ? "POST" : "GET" });
      expect(response.status).toBe(403);
    }
  };
  await root.query("UPDATE user:admin SET is_admin = false;").collect();
  await deny();
  await root.query("UPDATE user:admin SET is_admin = true, disabled_at = time::now();").collect();
  await deny();
  await root.query("UPDATE user:admin SET disabled_at = NONE;").collect();
  await system.query("UPDATE user_workspace_index:admin SET role = 'participant';").collect();
  await deny();
  await system.query("UPDATE user_workspace_index:admin SET role = 'admin', disabled_at = time::now();").collect();
  await deny();
  await system.query("UPDATE user_workspace_index:admin SET disabled_at = NONE; UPDATE workspace_quota_runtime:fixture SET usage_trusted = false;").collect();
  await deny();
  await system.query("UPDATE workspace_quota_runtime:fixture SET usage_trusted = true, service_mode = 'retention';").collect();
  await deny();
  await system.query("UPDATE workspace_quota_runtime:fixture SET service_mode = 'grace';").collect();
  expect((await app.request(admin, { headers })).status).toBe(200);
}), 30_000);

test.skipIf(!binary)("真实 fork：同一工作区的多场正式会议为同三位债权人批量签发，并发配额冲突可恢复", () => withFork(async ({
  root, rootSession, url, adminToken, verifyToken, gateway,
}) => {
  const makeService = () => new RosterMeetingService({
    getPepper: () => pepper,
    getSession: (db) => gateway.session(db),
    readQuota: async (db) => new SurrealNativeQuotaClient(await rootSession(db)).info(db),
  });
  const makeApp = () => new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    service: makeService(), origin, workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }),
    openCallerSession: (token, options) => createCallerSession(token, { ...options, surrealUrl: url }),
    requireUser: () => async (c, next) => {
      const rawToken = (c.req.header("authorization") ?? "").slice(7);
      const { payload } = await verifyToken(rawToken);
      c.set("user", { subject: payload.sub!, raw: payload, rawToken });
      await next();
    },
  }));
  const app = makeApp();
  const otherApp = makeApp();
  const headers = { authorization: `Bearer ${await adminToken()}`, "content-type": "application/json" };
  const post = (path: string, body: unknown, originApp = app) =>
    originApp.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const row_ids = ["test_roster:first", "test_roster:second", "test_roster:third"];
  await root.query(`DEFINE QUOTA ON DATABASE ${database} RULE pass_cap FOR RECORD MATCH EXACT roster_meeting_pass LIMIT 9;`).collect();
  async function createMeeting(title: string) {
    const created = await post(admin, {
      title, scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", preset_key: "entry",
    });
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    return `${admin}/${encodeURIComponent(id)}/passes`;
  }
  async function expectIssued(path: string, issued: Response) {
    expect(issued.status).toBe(200);
    const [header, ...rows] = (await issued.text()).trim().split("\r\n");
    expect(header).toBe("姓名,访问码,参会链接,身份尾号");
    expect(rows.map((row) => row.split(",").at(-1)).sort()).toEqual(["尾号 1234", "尾号 5678", "尾号 9101"]);
    const list = await app.request(path, { headers });
    expect(list.status).toBe(200);
    const { passes } = await list.json() as { passes: Array<{ row_id: string; status: string }> };
    expect(passes.map((pass) => pass.row_id).sort()).toEqual(row_ids);
    expect(passes.every((pass) => pass.status === "active")).toBe(true);
  }
  const first = await createMeeting("第一场正式会议");
  await expectIssued(first, await post(first, { row_ids }));
  const second = await createMeeting("第二场正式会议");
  const third = await createMeeting("第三场正式会议");
  const invalid = await post(second, { row_ids: [...row_ids.slice(0, 2), "test_roster:["] });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: { message: "所选名册记录无效，请刷新名册后重试" } });

  // 两个服务实例的工作区队列独立，真实写入会竞争同一配额计数。
  const [secondBatch, thirdBatch] = await Promise.all([post(second, { row_ids }), post(third, { row_ids }, otherApp)]);
  await expectIssued(second, secondBatch);
  await expectIssued(third, thirdBatch);
  expect(await root.query("SELECT VALUE count() FROM roster_meeting_audit WHERE action = 'issued' GROUP ALL;").collect()).toEqual([[9]]);
}), 30_000);

test.skipIf(!binary)("真实 fork：工作区 A 的名册网关无法读取或更改工作区 B", () => withFork(async ({ root, rootSession, gateway }) => {
  await root.query("DEFINE DATABASE ws_other_roster;").collect();
  const other = await rootSession("ws_other_roster");
  await other.query("DEFINE TABLE roster_meeting SCHEMALESS PERMISSIONS FULL; CREATE roster_meeting:legacy SET title = '工作区 B';").collect();
  const session = await gateway.session(database);
  expect(await session.query("SELECT VALUE title FROM roster_meeting:legacy;")).toEqual([["已有会议"]]);
  await expect(session.query("USE NS main DB ws_other_roster; SELECT VALUE title FROM roster_meeting:legacy;")).rejects.toThrow(/permission|scope/iu);
  await expect(session.query("USE NS main DB ws_other_roster; UPDATE roster_meeting:legacy SET title = '改动';")).rejects.toThrow(/permission|scope/iu);
  expect(await other.query("SELECT VALUE title FROM roster_meeting:legacy;").collect()).toEqual([["工作区 B"]]);
}), 30_000);

test.skipIf(!binary)("真实 fork：名册网关仅可访问会议授权数据，守住 DDL、原生配额与只追加边界", () => withFork(async ({ root, gateway, member, login }) => {
  const session = await gateway.session(database);
  const meeting = new RecordId("roster_meeting", "legacy");
  await expect(session.query("DEFINE TABLE roster_gateway_ddl_probe;")).rejects.toThrow(/permissions/iu);
  await expect(session.query(`DEFINE QUOTA ON DATABASE ${database} RULE probe FOR RECORD MATCH EXACT ent_unrelated LIMIT 1;`)).rejects.toThrow(/permissions/iu);
  expect(await session.query(`
    SELECT id FROM user; SELECT id FROM workbook; SELECT id FROM sheet; SELECT id FROM ent_unrelated; SELECT id FROM test_roster;
    CREATE ent_unrelated:other SET value = '新行'; UPDATE ent_unrelated:sample SET value = '改动'; DELETE ent_unrelated:sample;
  `)).toEqual([[], [], [], [], [], [], [], []]);
  await expect(session.query("SHOW CHANGES FOR TABLE user SINCE d'2000-01-01T00:00:00Z';")).rejects.toThrow(/permission/iu);
  expect(await root.query("SELECT VALUE value FROM ent_unrelated:sample;").collect()).toEqual([["fixture"]]);
  const migration = (await loadTemplateScripts()).find(({ version }) => version === 74)!;
  const fieldsSql = "INFO FOR TABLE bankruptcy_case; INFO FOR TABLE distribution_batch_item; INFO FOR TABLE user_notification;";
  const before = await root.query<{ fields: Record<string, string> }[]>(fieldsSql).collect();
  const replay = await materializeWorkspaceMigrationSql(root, migration);
  await root.query(replay).collect();
  expect(await materializeWorkspaceMigrationSql(root, migration)).toBe(replay);
  const after = await root.query<{ fields: Record<string, string> }[]>(fieldsSql).collect();
  expect(after.map(({ fields }) => fields)).toEqual(before.map(({ fields }) => fields));
  expect(await root.query("SELECT VALUE verifier != NONE FROM ONLY roster_meeting_gateway:origin;").collect()).toEqual([true]);
  await root.query(`DEFINE TABLE ent_created_later SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS}; CREATE ent_created_later:fixture;`).collect();
  expect(await session.query("SELECT id FROM ent_created_later;")).toEqual([[]]);
  await login();
  expect(await member.query("SELECT VALUE value FROM ent_unrelated:sample;").collect()).toEqual([["fixture"]]);
  expect((await callRosterGateway(member, "rows", { meeting })).status).toBe(403);
  expect((await callRosterGateway(member, "receipt-tally", { meeting, ballots: [] })).status).toBe(403);
  expect((await callRosterGateway(member, "archived-tally", { meeting })).status).toBe(403);
  expect((await callRosterGateway(member, "corrections", { meeting })).status).toBe(403);
  expect(await callRosterGateway(session, "rows", { meeting, ids: [new RecordId("ent_unrelated", "sample")] })).toMatchObject({ status: 400 });
  await session.query("UPDATE $meeting SET roster_sheet = sheet:attendance, display_field = 'weight';", { meeting });
  expect(await root.query("SELECT VALUE roster_sheet FROM $meeting; SELECT VALUE display_field FROM $meeting;", { meeting }).collect())
    .toEqual([[new RecordId("sheet", "roster")], ["name"]]);

  await root.query("UPDATE $meeting SET attendance_sheet = sheet:attendance, vote_sheet = sheet:votes;", { meeting }).collect();
  const binding = {
    meeting, mode: "write", attendance: { id: new RecordId("sheet", "attendance"), table: "ent_test_attendance" },
    vote: { id: new RecordId("sheet", "votes"), table: "ent_test_votes" },
  };
  const outside = await callRosterGateway(session, "archive", {
    ...binding, entries: [{ id: new RecordId("ent_unrelated", "meeting_" + "a".repeat(64)), values: {} }],
  });
  expect(outside.status).toBe(409);
  await root.query(`DEFINE QUOTA ON DATABASE ${database} RULE writeback_cap FOR RECORD MATCH EXACT ent_test_votes LIMIT 1;
    CREATE ent_test_votes:existing;`).collect();
  const quotaFailure = await callRosterGateway(session, "archive", {
    ...binding, entries: [
      { id: new RecordId("ent_test_attendance", "meeting_" + "a".repeat(64)), values: { name: "示例" } },
      { id: new RecordId("ent_test_votes", "meeting_" + "b".repeat(64)), values: { title: "示例" } },
    ],
  }).catch((error: unknown) => error);
  expect(extractNativeQuotaError(quotaFailure)?.code).toBe("quota_exceeded");
  expect(await root.query("SELECT id FROM ent_test_attendance; SELECT VALUE id FROM ent_test_votes;").collect())
    .toEqual([[], [new RecordId("ent_test_votes", "existing")]]);

  await session.query(`CREATE roster_meeting_event:entry SET meeting = $meeting, subject = test_roster:first,
    pass = roster_meeting_pass:fixture, kind = 'verified', actor = 'fixture';`, { meeting });
  expect(await session.query(`UPDATE roster_meeting_event:entry SET actor = '改动';
    DELETE roster_meeting_event:entry; SELECT VALUE actor FROM roster_meeting_event:entry;`)).toEqual([[], [], ["fixture"]]);
}), 30_000);

test.skipIf(!binary)("真实 fork：经 Worker 的两场名册会议可通过校对进入等候室", () => withFork(async ({ root, gateway, owner, login, rootSession }) => {
  await login();
  await root.query(`
    UPDATE test_roster:first SET check = " FIXTURE1234x ";
    UPDATE test_roster:second SET check = 987654321012345678;
  `).collect();
  const system = await rootSession("_system");
  const service = new RosterMeetingService({ getPepper: () => pepper, getSession: gateway.session.bind(gateway),
    readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
    resolveWorkspace: async (slug) => {
      const [rows] = await system.query<[{ db_name: string }[]]>(
        'SELECT db_name FROM workspace WHERE slug = $slug AND status = "active" LIMIT 1;', { slug },
      ).collect();
      return rows[0] ? { dbName: rows[0].db_name } : null;
    },
  });
  const meeting = (title: string) => service.create(owner, "fixture-admin", {
    title, scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", display_field: "name",
    check_field: "check", check_label: "唯一识别码", check_mode: "suffix4", admission: "waiting",
  });
  const first = await meeting("第一场");
  const second = await meeting("第二场");
  const [firstPass] = await service.issue(database, slug, first.id, ["test_roster:first"], "fixture-admin");
  const [secondPass] = await service.issue(database, slug, second.id, ["test_roster:first"], "fixture-admin");
  const clientIp = "192.0.2.18";
  const challenges = new Set<string>();
  const token = () => {
    const value = crypto.randomUUID();
    challenges.add(value);
    return value;
  };
  const siteverify: typeof fetch = Object.assign(async (_request: RequestInfo | URL, init?: RequestInit) => {
    const success = init?.body instanceof URLSearchParams && init.body.get("remoteip") === clientIp &&
      challenges.has(init.body.get("response") ?? "");
    return Response.json({ success, hostname: new URL(origin).hostname, action: PUBLIC_ACTION.roster });
  }, { preconnect: fetch.preconnect });
  const protection = createPublicProtection({
    enabled: true, verify: createSiteverify("fixture", [new URL(origin).hostname], siteverify),
    source: (c) => c.req.header(EDGE_IP_HEADER) ?? "unknown",
  });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    origin, service, protection, workspaceScope: { async hasCurrentAdminScope() { return false; } },
  }));
  const ingress = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch(request) {
      expect(request.headers.get("x-edge-proxy-secret")).toBe("fixture");
      expect(request.headers.get("x-surreal-ck-public-host")).toBe("meeting.test");
      expect(request.headers.get("x-surreal-ck-public-proto")).toBe("https");
      const url = new URL(request.url);
      expect(url.pathname.startsWith("/__surreal_ck_hono/")).toBe(true);
      url.pathname = url.pathname.slice("/__surreal_ck_hono".length);
      return app.fetch(new Request(url, request));
    },
  });
  const keys: string[] = [];
  const limiter = { async limit({ key }: { key: string }) { keys.push(key); return { success: true }; } };
  const edgeEnv = { ORIGIN_BASE_URL: ingress.url.href, EDGE_PROXY_SECRET: "fixture", PUBLIC_ENTRY_LIMIT: limiter, PUBLIC_MEETING_LIMIT: limiter };
  const verify = (credentials: { pass: string; code: string }, check: string, turnstileToken?: string, site = origin) =>
    edge.fetch(new Request(origin + pub + "/verify", {
      method: "POST", headers: { origin: site, "content-type": "application/json", "cf-connecting-ip": clientIp },
      body: JSON.stringify({ pass: credentials.pass, code: credentials.code, check, turnstileToken }),
    }), edgeEnv);
  const denied = { error: { code: "meeting-roster-denied", message: "无法验证参会凭证" } };
  try {
    for (const response of [await verify(firstPass!, "234X", token(), "https://wrong.test"),
      await verify(firstPass!, "234X"), await verify(firstPass!, "234X", "invalid")]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(denied);
      expect(response.headers.has("Set-Cookie")).toBe(false);
    }
    const firstToken = token();
    async function waitInLobby(pass: NonNullable<typeof firstPass>, check: string, challenge: string, title: string) {
      const response = await verify(pass, check, challenge);
      expect(await response.json()).toMatchObject({ state: "waiting", name: pass.name, title });
      expect(response.status).toBe(200);
      const cookie = response.headers.get("Set-Cookie")!;
      for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/api/meeting/roster"]) expect(cookie).toContain(attribute);
      const session = await edge.fetch(new Request(origin + pub + "/session", {
        headers: { cookie: cookie.split(";")[0]! },
      }), edgeEnv);
      expect(await session.json()).toMatchObject({ state: "waiting", title });
      expect(keys).toContain(`roster:${clientIp}:${createHash("sha256").update(pass.pass).digest("hex")}`);
    }
    await waitInLobby(firstPass!, "234X", firstToken, "第一场");
    await waitInLobby(secondPass!, " FIXTURE1234X ", token(), "第二场");
    const [numericPass] = await service.issue(database, slug, first.id, ["test_roster:second"], "fixture-admin");
    await waitInLobby(numericPass!, "5678", token(), "第一场");
    expect((await app.request(pub + "/session")).status).toBe(401);
    expect(await (await verify(firstPass!, "234X", firstToken)).json()).toEqual(denied);
  } finally {
    ingress.stop(true);
  }
}), 30_000);

test.skipIf(!binary)("真实 fork：两场会议共享浏览器 Cookie 时，会话、轮询、投票与回执按场次隔离", () => withFork(async ({ root, gateway, owner, login }) => {
  await login();
  const session = await gateway.session(database);
  const service = new RosterMeetingService({ getPepper: () => pepper, getSession: () => Promise.resolve(session),
    readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
    resolveWorkspace: async (name) => name === slug ? { dbName: database } : null,
  });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    origin, service, workspaceScope: { async hasCurrentAdminScope() { return false; } },
  }));
  const legacy = "__Secure-meeting-roster";
  const jar = new Map<string, string>();
  const request = (path: string, meetingId?: string, body?: object, cookies = jar) => app.request(pub + path, {
    method: body ? "POST" : "GET",
    headers: { origin, cookie: [...cookies.values()].join("; "),
      ...(meetingId === undefined ? {} : { "X-Roster-Meeting": encodeURIComponent(meetingId) }),
    },
    body: body && JSON.stringify(body),
  });
  function storeCookies(response: Response) {
    const cookies = response.headers.getSetCookie();
    for (const cookie of cookies) {
      const pair = cookie.split(";")[0]!;
      jar.set(pair.split("=")[0]!, pair);
    }
    return cookies;
  }
  async function open(title: string) {
    const { id } = await service.create(owner, "fixture-admin", {
      title, scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", display_field: "name", admission: "direct",
    });
    const [pass] = await service.issue(database, slug, id, ["test_roster:first"], "fixture-admin");
    const poll = await publishPoll(session, { id: TextCodec.parseRecordId(id) }, {
      title, deadline: new Date(Date.now() + 60_000).toISOString(), allowChange: false,
      options: [{ key: "yes", label: "同意" }, { key: "no", label: "反对" }],
    });
    const verify = await request("/verify", undefined, { pass: pass!.pass, code: pass!.code });
    expect(verify.status).toBe(200);
    const scoped = `${legacy}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
    const cookies = storeCookies(verify);
    expect(cookies).toHaveLength(2);
    for (const flag of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/api/meeting/roster"]) {
      expect(cookies.every((cookie) => cookie.includes(flag))).toBe(true);
    }
    expect(jar.has(scoped)).toBe(true);
    expect(await verify.json()).toMatchObject({ meetingId: id, title });
    return { id, poll: poll.id, scoped, title };
  }
  const first = await open("第一场");
  const second = await open("第二场");
  const legacyOnly = new Map([[legacy, jar.get(legacy)!]]);
  const restored = await request("/session", undefined, undefined, legacyOnly);
  expect(await restored.json()).toMatchObject({ meetingId: second.id });
  expect(restored.headers.getSetCookie()).toEqual([expect.stringContaining(second.scoped + "=")]);
  for (const [meeting, choice] of [[first, "yes"], [second, "no"]] as const) {
    expect(await (await request("/session", meeting.id)).json()).toMatchObject({ meetingId: meeting.id, title: meeting.title });
    const path = `/polls/${encodeURIComponent(meeting.poll)}`;
    expect(await (await request(path + "/vote", meeting.id, { option: choice })).json()).toMatchObject({
      meetingId: meeting.id, option: choice, receiptNo: expect.stringMatching(/^VOT-[A-F0-9]{12}$/u),
    });
    expect(await (await request("/polls", meeting.id)).json()).toMatchObject({
      meetingId: meeting.id, polls: [{ id: meeting.poll, ballot: { option: choice } }],
    });
    expect(await (await request("/session?include=polls", meeting.id)).json()).toMatchObject({
      meetingId: meeting.id, polls: [{ id: meeting.poll, ballot: { option: choice } }],
    });
    expect((await request(path + "/receipt.pdf", meeting.id)).status).toBe(200);
  }
  expect((await request(`/polls/${encodeURIComponent(first.poll)}/vote`, second.id, { option: "no" })).status).toBe(404);
  expect((await request("/session", first.id, undefined, legacyOnly)).status).toBe(401);
  expect((await request("/session", second.id, undefined, legacyOnly)).status).toBe(401);
  jar.set(first.scoped, `${first.scoped}=${jar.get(second.scoped)!.slice(second.scoped.length + 1)}`);
  expect((await request("/session", first.id)).status).toBe(401);
  expect((await request("/session?include=polls", first.id)).status).toBe(401);
  expect((await request("/polls", first.id)).status).toBe(401);
}), 30_000);

test.skipIf(!binary)("真实 fork：同场四个标签共用 Cookie 时按凭证隔离会话、流、提问、表决和结会回执", () => withFork(async ({
  root, gateway, owner, login,
}) => {
  await login();
  const subjects = ["first", "second", "third", "fourth"].map((key) => new RecordId("test_roster", key));
  const name = "同名债权人";
  const tails = ["1001", "2002", "3003", "4004"];
  await Promise.all(subjects.map((id, index) => root.upsert(id).merge({ name, check: tails[index] })));
  const session = await gateway.session(database);
  const service = new RosterMeetingService({
    getPepper: () => pepper, getSession: () => Promise.resolve(session),
    readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
    resolveWorkspace: async (value) => value === slug ? { dbName: database } : null,
  });
  const title = "四方表决会议";
  const { id } = await service.create(owner, "fixture-admin", {
    title, scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", display_field: "name",
    check_field: "check", check_mode: "suffix4", admission: "direct",
  });
  const invitations = await service.issue(database, slug, id, subjects.map(String), "fixture-admin");
  const poll = await publishPoll(session, { id: TextCodec.parseRecordId(id) }, {
    title: "表决议题", deadline: new Date(Date.now() + 60_000).toISOString(), allowChange: false,
    options: [{ key: "yes", label: "赞成" }, { key: "no", label: "反对" }],
  });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    origin, service, workspaceScope: { async hasCurrentAdminScope() { return false; } },
  }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  const jar = new Map<string, string>();
  const scope = "X-Roster-Meeting";
  const selector = "X-Roster-Pass-Slot";
  const cookie = () => [...jar.values()].join("; ");
  const request = (path: string, slot: string | undefined, body?: object, meetingId?: string) =>
    fetch(new URL(pub + path, server.url), {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { origin, cookie: cookie(), ...(slot !== undefined ? { [selector]: slot } : {}),
        ...(meetingId ? { [scope]: encodeURIComponent(meetingId) } : {}) },
    });
  try {
    const tabs = await Promise.all(invitations.map(async ({ pass, code, identityHint }) => {
      const slot = createHash("sha256").update(pass).digest("hex").slice(0, 12);
      const response = await request("/verify", slot, { pass, code, check: identityHint.slice(-4) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ meetingId: id, title, name, identityHint });
      const cookies = response.headers.getSetCookie();
      expect(cookies).toHaveLength(1);
      const pair = cookies[0]!.split(";")[0]!;
      const key = pair.slice(0, pair.indexOf("="));
      const meetingHash = createHash("sha256").update(id).digest("hex").slice(0, 8);
      expect(key).toBe(`__Secure-meeting-roster-${meetingHash}-${slot}`);
      jar.set(key, pair);
      return { slot, identityHint };
    }));
    expect(tabs.map(({ identityHint }) => identityHint).sort()).toEqual(tails.map((tail) => `尾号 ${tail}`));
    expect(jar.size).toBe(4);
    expect((await request("/session", undefined, undefined, id)).status).toBe(401);
    type GuestFrame = Awaited<ReturnType<typeof service.streamSession>>["frame"];
    const pollPath = "/polls/" + encodeURIComponent(poll.id);
    const receipts = await Promise.all(tabs.map(async ({ slot, identityHint }, index) => {
      const stream = websocketProbe<GuestFrame>(server.url, pub + "/stream?" + new URLSearchParams({ meeting: id, slot }),
        { origin, cookie: cookie() });
      expect((await stream.next(0)).session).toMatchObject({ meetingId: id, title, name, identityHint });
      const content = `提问 ${index + 1}`;
      const option = index % 2 ? "yes" : "no";
      expect((await request("/statements", slot, { kind: "question", content }, id)).status).toBe(201);
      const vote = await request(pollPath + "/vote", slot, { option }, id);
      expect(vote.status).toBe(200);
      const { receiptNo } = await vote.json() as { receiptNo: string };
      expect(await (await request("/session?include=polls", slot, undefined, id)).json()).toMatchObject({
        meetingId: id, identityHint, polls: [{ id: poll.id, ballot: { option, receiptNo } }],
      });
      expect(await (await request("/statements", slot, undefined, id)).json()).toMatchObject({
        statements: [{ content, identity_hint: identityHint }],
      });
      stream.socket.close();
      return { receiptNo, slot, identityHint };
    }));
    expect(new Set(receipts.map(({ receiptNo }) => receiptNo)).size).toBe(4);
    await service.end({ workspace: database, subject: "fixture-admin", expiresAt: Date.now() + 60_000, name: "主持人" }, id);
    for (const { slot, identityHint, receiptNo } of receipts) {
      expect(await (await request("/session?include=polls", slot, undefined, id)).json()).toMatchObject({
        ended: true, canReadReceipt: true, identityHint, polls: [{ ballot: { receiptNo } }],
      });
      expect((await request(pollPath + "/receipt.pdf", slot, undefined, id)).headers.get("Content-Type")).toBe("application/pdf");
    }
  } finally {
    server.stop(true);
  }
}), 30_000);

test.skipIf(!binary)("真实 Bun 与公司 fork：准入与表决定向推送，结会快照保留个人回执并主动关闭", () => withFork(async ({
  root, rootSession, gateway, owner, login, adminToken, verifyToken,
}) => {
  await login();
  const media = new PrivateMeetingSfu({ privateUrl: "http://localhost:7880", signalUrl: "https://signal.test",
    key: "fixture", secret: "x".repeat(32), maxSeats: 8 }, {
    createRoom: async ({ name }) => new Room({ name }),
    listRooms: async () => [],
    deleteRoom: async () => {},
    removeParticipant: async () => {},
    updateParticipant: async () => new ParticipantInfo(),
  });
  const service = new RosterMeetingService({
    getPepper: () => pepper, getSession: gateway.session.bind(gateway),
    resolveWorkspace: async (value) => value === slug ? { dbName: database } : null,
    readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
    media,
  });
  const scope = createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    origin, service, workspaceScope: scope,
    requireUser: () => async (c, next) => {
      const rawToken = c.req.header("authorization")?.replace(/^Bearer /u, "");
      if (!rawToken) return c.body(null, 401);
      const { payload } = await verifyToken(rawToken);
      c.set("user", { subject: payload.sub!, rawToken, raw: payload });
      await next();
    },
  }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  try {
    const { id } = await service.create(owner, "fixture-admin", {
      title: "实时名册会议", scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", display_field: "name", admission: "waiting",
    });
    const meeting = admin + "/" + encodeURIComponent(id);
    const authorization = `Bearer ${await adminToken()}`;
    const fetchAt = (path: string, headers: Record<string, string>, method = "GET", body?: object) =>
      fetch(new URL(path, server.url), { method, headers: { origin, ...headers },
        ...(method === "POST" && body ? { body: JSON.stringify(body) } : {}),
      });
    const host = (suffix: string, method?: string, body?: object) => fetchAt(meeting + suffix, { authorization }, method, body);
    const guests = (suffix: string, cookie: string, method?: string, body?: object) =>
      fetchAt(pub + suffix, { cookie, "x-roster-meeting": encodeURIComponent(id) }, method, body);
    const ticket = await host("/stream-token", "POST");
    expect(ticket.status).toBe(200);
    const { streamToken } = await ticket.json() as { streamToken: string };
    type AdminFrame = Awaited<ReturnType<typeof service.streamLiveState>>["frame"];
    type GuestFrame = Awaited<ReturnType<typeof service.streamSession>>["frame"];
    const adminWs = websocketProbe<AdminFrame>(server.url, `${meeting}/stream?token=${streamToken}`, { origin });
    expect(await adminWs.next(0)).toEqual({ type: "snapshot", state: await (await host("/live-state")).json() });
    expect((await host("/start", "POST")).status).toBe(201);
    expect(await adminWs.next(1)).toMatchObject({ type: "snapshot", state: { room_id: expect.any(String), moderation: { focus: "auto" } } });

    const invited = await service.issue(database, slug, id, ["test_roster:first", "test_roster:second"], "fixture-admin");
    expect((await adminWs.next(2)).state.passes).toHaveLength(2);
    const projection = await host("/polls", "POST", {
      title: "公开议题", deadline: new Date(Date.now() + 60_000).toISOString(), allowChange: true,
      options: [{ key: "yes", label: "同意" }, { key: "no", label: "反对" }],
    });
    expect(projection.status).toBe(201);
    const poll = await projection.json() as { id: string };
    expect((await adminWs.next(3)).state.polls).toMatchObject([{ id: poll.id, ballots: [] }]);

    async function verify(invitation: typeof invited[number]) {
      const { pass, code } = invitation;
      const response = await fetchAt(pub + "/verify", {}, "POST", { pass, code });
      expect(response.status).toBe(200);
      const cookie = response.headers.getSetCookie()[1]!.split(";")[0]!;
      const socket = websocketProbe<GuestFrame>(server.url, pub + "/stream?meeting=" + encodeURIComponent(id), { origin, cookie });
      const first = await socket.next(0);
      expect(first).toEqual({ type: "snapshot", session: await (await guests("/session?include=polls", cookie)).json(), polls: [] });
      expect(first.session.state).toBe("waiting");
      return { socket, cookie };
    }
    const [a, b] = await Promise.all(invited.map(verify));
    const waiting = (await (await host("/waiting")).json() as { waiting: { id: string; name: string; generation: number }[] }).waiting;
    const admit = async (name: string) => {
      const pass = waiting.find((entry) => entry.name === name)!;
      expect((await host(`/passes/${encodeURIComponent(pass.id)}/admit`, "POST", { generation: pass.generation })).status).toBe(204);
    };
    await admit("=示例");
    expect(await a!.socket.next(1)).toMatchObject({ session: { state: "admitted" }, polls: [{ id: poll.id }] });
    expect(b!.socket.frames).toHaveLength(1);
    await admit("示例二");
    expect(await b!.socket.next(1)).toMatchObject({ session: { state: "admitted" }, polls: [{ id: poll.id }] });

    a!.socket.socket.send(JSON.stringify({ type: "renew-media", id: 1, consent: false }));
    expect(await a!.socket.next(2)).toMatchObject({ type: "media", id: 1, credentials: { role: "listener", meetingId: id } });
    // 等待上一轮准入与媒体更新完成后，检查这一票的扇出范围。
    await Bun.sleep(400);
    const adminFrames = adminWs.frames.length;
    const aFrames = a!.socket.frames.length;
    const bFrames = b!.socket.frames.length;
    const vote = await guests(`/polls/${encodeURIComponent(poll.id)}/vote`, a!.cookie, "POST", { option: "no", note: "仅第一位债权人可见的说明" });
    expect(vote.status).toBe(200);
    const saved = await vote.json() as { receiptNo: string };
    expect(await a!.socket.next(aFrames)).toMatchObject({ polls: [{ ballot: { receiptNo: saved.receiptNo } }] });
    expect(await adminWs.next(adminFrames)).toMatchObject({ state: { polls: [{ ballots: [{ receiptNo: saved.receiptNo }] }] } });
    await Bun.sleep(450);
    expect(b!.socket.frames).toHaveLength(bFrames);
    const { polls: fallbackPolls, ...fallbackSession } = await (await guests("/session?include=polls", b!.cookie)).json();
    expect(b!.socket.frames.at(-1)).toEqual({ type: "snapshot", session: fallbackSession, polls: fallbackPolls });
    expect(JSON.stringify(fallbackPolls)).not.toContain(saved.receiptNo);

    const cutoff = Date.now() + 2_000;
    const newPoll = await host("/polls", "POST", {
      title: "限时表决", deadline: new Date(cutoff).toISOString(), allowChange: false,
      options: [{ key: "yes", label: "同意" }, { key: "no", label: "反对" }],
    });
    expect(newPoll.status).toBe(201);
    const { id: timedPoll } = await newPoll.json() as { id: string };
    const published = await b!.socket.next(bFrames);
    expect(published.polls).toContainEqual(expect.objectContaining({ id: timedPoll }));
    expect(await b!.socket.next(bFrames + 1, 5_000)).toEqual(published);
    expect(Date.now()).toBeGreaterThanOrEqual(cutoff);

    expect((await host("/end", "POST")).status).toBe(204);
    expect(await adminWs.closed()).toBe(1000);
    expect(await a!.socket.closed()).toBe(1000);
    expect(await b!.socket.closed()).toBe(1000);
    expect(adminWs.frames.at(-1)).toMatchObject({ type: "snapshot", state: { status: "closed" } });
    const finalA = a!.socket.frames.at(-1);
    const finalB = b!.socket.frames.at(-1);
    expect(finalA).toMatchObject({ type: "snapshot", session: { ended: true, canReadReceipt: true } });
    expect(finalA?.polls.find(({ id }) => id === poll.id)?.ballot?.receiptNo).toBe(saved.receiptNo);
    expect(finalB).toMatchObject({ type: "snapshot", session: { ended: true, canReadReceipt: true } });
    expect(finalB?.polls.find(({ id }) => id === poll.id)?.ballot).toBeUndefined();
  } finally {
    server.stop(true);
    media.close();
  }
}), 30_000);

test.skipIf(!binary)("真实 fork：发议题与投票发生原生配额冲突后各提交一次，持续冲突返回 409", () => withFork(async ({ root, gateway, owner, login }) => {
  await login();
  const db = await gateway.session(database);
  let widenRace = false;
  let nativeConflict: unknown;
  let replayConflict = false;
  let attempts = 0;
  let startRace = Promise.withResolvers<void>();
  const contentionDb = { query: async (sql: string, vars?: Record<string, unknown>) => {
    // 扩大两条真实事务的重叠窗口，使它们从同一版配额账本写入。
    if (!sql.includes("COMMIT TRANSACTION") || (!vars?.version && !vars?.ballot)) return db.query(sql, vars);
    const attempt = ++attempts;
    if (replayConflict) throw nativeConflict;
    const racing = widenRace && attempt <= 2;
    if (racing) {
      if (attempt === 2) startRace.resolve();
      await startRace.promise;
    }
    try {
      return await db.query(racing ? sql.replace("COMMIT TRANSACTION;", "FOR $iteration IN 0..50000 { CONTINUE; }; COMMIT TRANSACTION;") : sql, vars);
    } catch (error) {
      if (extractNativeQuotaError(error)?.code === "quota_conflict") nativeConflict = error;
      throw error;
    }
  } };
  const makeService = () => new RosterMeetingService({
    getPepper: () => pepper, getSession: async () => contentionDb,
    readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
    resolveWorkspace: async (name) => name === slug ? { dbName: database } : null,
  });
  const service = makeService();
  const meeting = await service.create(owner, "fixture-admin", {
    title: "配额争用测试", scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", display_field: "name", admission: "direct",
  });
  const invitations = await service.issue(database, slug, meeting.id, ["test_roster:first", "test_roster:second", "test_roster:third"], "fixture-admin");
  const cookies: string[] = [];
  for (const { pass, code } of invitations) cookies.push((await service.verify({ pass, code }, "192.0.2.1")).cookie);
  await root.query(`DEFINE QUOTA ON DATABASE ${database}
    RULE vote_records FOR RECORD MATCH REGEX /^roster_meeting_(poll|ballot)$/ LIMIT 20;`).collect();
  const publish = (title: string) => publishPoll(contentionDb, { id: TextCodec.parseRecordId(meeting.id) }, {
    title, deadline: new Date(Date.now() + 60_000).toISOString(), allowChange: false,
    options: [{ key: "yes", label: "同意" }, { key: "no", label: "反对" }],
  });
  widenRace = true;
  const [poll] = await Promise.all([publish("议题一"), publish("议题二")]);
  expect(extractNativeQuotaError(nativeConflict)?.code).toBe("quota_conflict");
  expect(attempts).toBeGreaterThan(2);
  expect(await root.query("SELECT VALUE title FROM roster_meeting_poll ORDER BY title;").collect()).toEqual([["议题一", "议题二"]]);

  nativeConflict = undefined;
  attempts = 0;
  startRace = Promise.withResolvers<void>();
  const makeApp = (service: RosterMeetingService) => new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    origin, service, workspaceScope: { async hasCurrentAdminScope() { return false; } },
  }));
  const app = makeApp(service);
  const otherApp = makeApp(makeService());
  const cast = (target: typeof app, cookie: string, option: string) => target.request(`${pub}/polls/${encodeURIComponent(poll.id)}/vote`, {
    method: "POST", headers: { origin, cookie: `__Secure-meeting-roster=${cookie}` }, body: JSON.stringify({ option, requestId: crypto.randomUUID() }),
  });
  const [first, second] = await Promise.all([cast(app, cookies[0]!, "yes"), cast(otherApp, cookies[1]!, "no")]);
  expect([first.status, second.status]).toEqual([200, 200]);
  expect(extractNativeQuotaError(nativeConflict)?.code).toBe("quota_conflict");
  expect(attempts).toBeGreaterThan(2);

  // 回放真实 fork 的错误，使持续冲突的 HTTP 响应及重试耗尽可重复验证。
  replayConflict = true;
  attempts = 0;
  const busy = await cast(app, cookies[2]!, "yes");
  expect(busy.status).toBe(409);
  expect(await busy.json()).toMatchObject({ error: { message: "表决繁忙，请稍后重试（不会重复计票）" } });
  expect(attempts).toBeGreaterThan(1);
  expect(await root.query("SELECT VALUE revision FROM roster_meeting_ballot; SELECT VALUE count() FROM roster_meeting_ballot_head GROUP ALL;").collect())
    .toEqual([[1, 1], [2]]);

  // 原生配额拒绝真实写入，选票及其计票指针均不得部分提交。
  replayConflict = false;
  widenRace = false;
  await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 1
    RULE vote_cap FOR RECORD MATCH EXACT roster_meeting_ballot LIMIT 2;`).collect();
  const exceeded = await cast(app, cookies[2]!, "yes");
  expect(exceeded.status).toBe(409);
  expect(await exceeded.json()).toMatchObject({ error: { message: "表决记录配额不足，请联系会议管理人" } });
  expect(await root.query("SELECT VALUE count() FROM roster_meeting_ballot_head GROUP ALL;").collect()).toEqual([[2]]);
}), 30_000);

// 此用例包含从 v73 升级到最新模板及整场会议，慢运行器上的准备阶段可超过 20 秒。
test.skipIf(!binary)("真实 fork：名册会议事务、配额、代际、等候、吊销与数据隔离",
  () => withFork(async ({ root, rootSession, member, owner, login, adminToken, url, gateway }) => {
    const drops: Array<{ room: string; subject: string }> = [];
    const rooms = new Set<string>();
    const calls: SfuActor[] = [];
    let locked = false;
    let mediaUnavailable = false;
    let raises = 0;
    let transactions = 0;
    let recordMediaEvent: ((event: RosterSfuEvent) => Promise<void>) | undefined;
    const service = new RosterMeetingService({
      resolveWorkspace: async (name) => name === slug ? { dbName: database } : null,
      getPepper: () => pepper,
      readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
      getSession: async (db) => {
        expect(db).toBe(database);
        const session = await gateway.session(db);
        return { query: (sql, params) => {
          if (sql.includes("BEGIN TRANSACTION")) transactions++;
          return session.query(sql, params);
        } };
      },
      media: {
        maxSeats: 3,
        setRosterEventSink(sink) { recordMediaEvent = sink; },
        async startRoster(_actor, seats) {
          const id = crypto.randomUUID();
          rooms.add(id);
          return { id, seats, topology: "sfu", expiresAt: Date.now() + 60_000 };
        },
        hasRosterRoom: (_db, room) => rooms.has(room),
        isRosterLocked: () => locked,
        rosterFocus: () => "auto",
        async raiseRosterHand() { raises++; },
        rosterModeration: () => {
          if (mediaUnavailable) throw new Error("媒体服务暂不可用");
          return { locked, focus: "auto", participants: [] };
        },
        async moderateRoster(_actor, _room, command) {
          if (command.action === "lock") locked = command.locked;
          return { locked, focus: "auto", participants: [] };
        },
        assertRosterHost() {},
        async endRoster(_db, room) { rooms.delete(room); },
        async dropRoster(_db, room, subject) { drops.push({ room, subject }); },
        async rosterCredentials(actor) {
          calls.push(actor);
          return { role: "listener", token: "fixture-media", url: "https://sfu.example.test", leaseExpiresAt: actor.expiresAt };
        },
      },
    });
    const callerToken = await adminToken();
    const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
      service, origin, workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }), sourceIp: (c) => c.req.header("x-fixture-ip") ?? "192.0.2.1",
      openCallerSession: (token, options) => createCallerSession(token, { ...options, surrealUrl: url }),
      requireUser: () => async (c, next) => {
        c.set("user", { subject: "fixture-admin", rawToken: callerToken, raw: { db: database, ac: "admin", exp: Date.now() / 1000 + 60 } });
        await next();
      },
    }));
    const request = (path: string, options: { method?: string; body?: unknown; cookie?: string; ip?: string } = {}) =>
      app.request(path, {
        method: options.method ?? (options.body === undefined ? "GET" : "POST"),
        headers: { origin, cookie: options.cookie ?? "", "x-fixture-ip": options.ip ?? "192.0.2.1" },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    const roster = { title: "名册大会", scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster",
      display_field: "name", check_field: "check", check_mode: "suffix4" };
    const create = async (admission = "direct", concurrency = "replace") => {
      const response = await request(admin, { body: { ...roster, admission, concurrency } });
      expect(response.status).toBe(201);
      const { id } = await response.json() as { id: string };
      return admin + "/" + encodeURIComponent(id);
    };
    async function invitation(response: Response) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const [, line] = (await response.text()).split("\r\n");
      const [name, code, link] = line!.split(",");
      const fragment = new URLSearchParams(new URL(link!).hash.slice(1));
      const pass = fragment.get("pass")!;
      expect(fragment.get("check_label")).toBe("名册校对");
      expect(fragment.get("check_mode")).toBe("suffix4");
      expect(code).toMatch(/^\d{6}$/);
      expect(pass).toMatch(/^fixture\./);
      return { name, code, pass };
    }
    const verify = ({ pass, code }: { pass: string; code: string }, check = "1234", ip?: string) =>
      request(pub + "/verify", { body: { pass, code, check }, ip });
    async function verified(res: Response, state: string, name = "=示例") {
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        state, title: "名册大会", name, identityHint: expect.stringMatching(/^尾号 [A-Z0-9]{4}$/u),
        meetingId: expect.stringMatching(/^roster_meeting:/u),
        voterStanding: { threshold: "ordinary", votingWeight: expect.any(Number), groupSummary: {} },
      });
      const header = res.headers.get("Set-Cookie")!;
      for (const flag of ["Secure", "HttpOnly", "SameSite=Strict"]) expect(header).toContain(flag);
      return header.split(";")[0]!;
    }
    const state = async (cookie: string) => (await (await request(pub + "/session", { cookie })).json() as { state: string }).state;
    const media = (cookie: string) => request(pub + "/credentials", { method: "POST", cookie });
    const zeroPasses = async () => expect(await root.query("SELECT id FROM roster_meeting_pass; SELECT id FROM roster_meeting_audit;").collect()).toEqual([[], []]);
    expect((await request(admin, { body: { ...roster, display_field: "missing", admission: "direct" } })).status).toBe(400);
    const preset = await request(admin, { body: {
      title: "模板会议", scheduled_at: roster.scheduled_at, sheet_id: roster.sheet_id, preset_key: "entry",
    } });
    expect(preset.status).toBe(201);
    expect(await preset.json()).toMatchObject({
      display_field: "name", check_field: "check", check_mode: "suffix4", admission: "waiting", concurrency: "reject",
    });
    const room = await create();
    await root.query(`DEFINE QUOTA ON DATABASE ${database} RULE pass_cap FOR RECORD MATCH EXACT roster_meeting_pass LIMIT 1;`).collect();
    const capped = await request(room + "/passes", { body: { row_ids: ["test_roster:first", "test_roster:second"] } });
    expect(capped.status).toBe(409);
    expect(await capped.json()).toMatchObject({ error: { code: "meeting-roster-quota" } });
    expect(transactions).toBe(0);
    await zeroPasses();
    await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 1 RULE audit_cap FOR RECORD MATCH EXACT roster_meeting_audit LIMIT 1;`).collect();
    const atomic = await request(room + "/passes", { body: { row_ids: ["test_roster:first", "test_roster:second"] } });
    expect(atomic.status).toBe(409);
    expect(transactions).toBe(1);
    await zeroPasses();
    await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 2 RULE pass_cap FOR RECORD MATCH EXACT roster_meeting_pass LIMIT 30;`).collect();
    expect((await request(room + "/passes", { body: { row_ids: ["test_roster:first", "test_roster:missing"] } })).status).toBe(404);
    await zeroPasses();
    const initial = await invitation(await request(room + "/passes", { body: { row_ids: ["test_roster:first"] } }));
    expect(initial.name).toBe("'=示例");
    const inspect = (pass: string) => request(`${pub}/pass-status?${new URLSearchParams({ pass })}`, { ip: "192.0.2.8" });
    const initialStatus = await inspect(initial.pass);
    expect(initialStatus.headers.get("Cache-Control")).toBe("no-store");
    expect(await initialStatus.json()).toEqual({ status: "open", title: "名册大会", scheduledAt: expect.any(String) });
    const duplicate = await request(room + "/passes", { body: { row_ids: ["test_roster:second", "test_roster:first"] } });
    expect(duplicate.status).toBe(409);
    const passes = async (roomPath: string) => (await (await request(roomPath + "/passes")).json() as {
      passes: { id: string; row_id: string; generation: number; status: string; opened_at: string | null; locked_until: string | null }[];
    }).passes;
    async function liveState(roomPath: string) {
      const response = await request(roomPath + "/live-state");
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return response.json();
    }
    expect(await liveState(room)).toEqual({
      status: "open", room_id: null, passes: await passes(room), waiting: [], moderation: null, polls: [],
    });
    expect(await passes(room)).toEqual([expect.objectContaining({ status: "active", opened_at: null, failure_count: 0, locked_until: null })]);
    expect(JSON.stringify(await passes(room))).not.toMatch(/hash|fixture\./);
    const bad = await verify({ pass: initial.pass, code: "invalid-code" });
    expect(bad.status).toBe(401);
    const error = await bad.json();
    for (const response of [await verify(initial, "0000"), await verify({ pass: "invalid", code: initial.code })]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(error);
    }
    expect(await passes(room)).toEqual([expect.objectContaining({ failure_count: 2, locked_until: null })]);
    await root.query(`
      UPDATE test_roster:third SET weight = 2dec;
      CREATE test_roster:fourth SET name = "到场未投", check = "A1122", weight = 5dec;
    `).collect();
    const start = await request(room + "/start", { method: "POST" });
    expect(start.status).toBe(201);
    expect(await start.json()).toMatchObject({ seats: 3 });
    const old = await verified(await verify(initial), "admitted");
    const otherPass = await invitation(await request(room + "/passes", { body: { row_ids: ["test_roster:second"] } }));
    const other = await verified(await verify(otherPass, "5678"), "admitted", "示例二");
    const passOnly = await invitation(await request(room + "/passes", { body: { row_ids: ["test_roster:third"] } }));
    await verified(await verify(passOnly, "9101"), "admitted", "示例三");
    const joinedOnly = await invitation(await request(room + "/passes", { body: { row_ids: ["test_roster:fourth"] } }));
    await verified(await verify(joinedOnly, "1122"), "admitted", "到场未投");
    const binding = { attendanceSheet: "sheet:attendance", voteSheet: "sheet:votes", weightField: "weight" };
    expect((await request(room + "/archive-config", { method: "PUT", body: binding })).status).toBe(200);
    const options = [{ key: "yes", label: "同意" }, { key: "no", label: "不同意" }];
    const createPoll = async (allowChange: boolean, ms = 60_000) => {
      const response = await request(room + "/polls", { body: {
        title: "配置议题", deadline: new Date(Date.now() + ms).toISOString(), options, allowChange,
      } });
      expect(response.status).toBe(201);
      return encodeURIComponent((await response.json() as { id: string }).id);
    };
    const poll = await createPoll(true);
    const cast = (cookie: string, id: string, body: { option: string; note?: string; requestId?: string }) =>
      request(pub + "/polls/" + id + "/vote", { cookie, body });
    const receipt = (cookie: string, id: string) => request(pub + "/polls/" + id + "/receipt.pdf", { cookie });
    expect((await receipt(other, poll)).status).toBe(404);
    const firstVote = { option: "no", note: "本人书面异议", requestId: crypto.randomUUID() };
    const [a, b] = await Promise.all([cast(old, poll, firstVote), cast(other, poll, { option: "yes", note: "他人说明" })]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await (await cast(old, poll, firstVote)).json()).toEqual(await a.json());
    const revision = await cast(old, poll, { option: "yes", note: "更正票", requestId: crypto.randomUUID() });
    expect(revision.status).toBe(200);
    const { receiptNo } = await revision.json() as { receiptNo: string };
    const priorVote = await (await cast(old, poll, firstVote)).json() as { receiptNo: string };
    expect(priorVote).toMatchObject({ option: "no", note: firstVote.note, receiptNo: expect.stringMatching(/^VOT-[A-F0-9]{12}$/u) });
    expect(receiptNo).not.toBe(priorVote.receiptNo);
    const hostResults = await (await request(room + "/polls")).json();
    expect(hostResults).toMatchObject({ polls: [{
      joinedSubjects: [],
      results: [{ key: "yes", count: 2, weight: 18.75 }, { key: "no", count: 0, weight: 0 }],
      ballots: expect.arrayContaining([
        expect.objectContaining({ name: "=示例", label: "同意", weight: "7.25", note: "更正票", revision: 2, receiptNo,
          at: expect.any(String), version: expect.stringMatching(/^[a-f0-9]{64}$/u) }),
        expect.objectContaining({ name: "示例二", label: "同意", weight: "11.5", note: "他人说明", revision: 1 }),
      ]),
    }] });
    const otherPolls = await (await request(pub + "/polls", { cookie: other })).json();
    const otherSession = await (await request(pub + "/session", { cookie: other })).json();
    expect(otherSession).not.toHaveProperty("polls");
    const combined = await request(pub + "/session?include=polls", { cookie: other });
    expect(combined.status).toBe(200);
    const combinedBody = await combined.json();
    expect(combinedBody).toEqual({ ...otherSession, ...otherPolls });
    expect(JSON.stringify(combinedBody)).not.toMatch(/更正票|本人书面异议/);
    const moderation = await (await request(room + "/moderation")).json();
    const live = { status: "open", room_id: moderation.room_id, passes: await passes(room), waiting: [], moderation, ...hostResults };
    expect(await liveState(room)).toEqual(live);
    mediaUnavailable = true;
    expect(await liveState(room)).toEqual({ ...live, moderation: null });
    mediaUnavailable = false;
    const pdf = await receipt(other, poll);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("Cache-Control")).toBe("no-store");
    expect(pdf.headers.get("Content-Type")).toBe("application/pdf");
    expect(new TextDecoder().decode((await pdf.bytes()).subarray(0, 5))).toBe("%PDF-");

    const lockedPoll = await createPoll(false, 1200);
    expect((await cast(old, lockedPoll, { option: "yes" })).status).toBe(200);
    expect((await cast(old, lockedPoll, { option: "no" })).status).toBe(409);
    await Bun.sleep(1250);
    expect(await (await cast(other, lockedPoll, { option: "yes" })).json()).toMatchObject({ error: { code: "meeting-poll-closed" } });
    expect(await (await media(old)).json()).toMatchObject({ role: "listener", token: "fixture-media" });
    expect(calls[0]?.name).toBe("=示例");
    expect((await request(pub + "/raise-hand", { method: "POST", cookie: old })).status).toBe(204);
    expect(raises).toBe(1);
    expect(await (await request(room + "/moderation", { body: { action: "lock", locked: true } })).json())
      .toMatchObject({ locked: true });
    expect((await verify(initial)).status).toBe(423);
    expect(await state(old)).toBe("admitted");
    expect((await request(room + "/moderation", { body: { action: "lock", locked: false } })).status).toBe(200);
    const next = await verified(await verify(initial), "admitted");
    expect(await state(old)).toBe("replaced");
    expect((await media(old)).status).toBe(401);
    expect(drops[0]?.subject).toMatch(/^roster:roster_meeting_pass:/);
    expect((await receipt(old, poll)).status).toBe(401);
    const prior = (await passes(room)).find((item) => item.id === drops[0]?.subject.slice("roster:".length));
    const replacement = await invitation(await request(room + "/passes/reissue", { body: { row_id: "test_roster:first" } }));
    expect(await state(next)).toBe("revoked");
    expect(await (await verify(initial)).json()).toEqual(error);
    const current = await verified(await verify(replacement), "admitted");
    const pass = (await passes(room)).find((item) => item.status === "active" && item.row_id === "test_roster:first")!;
    expect(pass.id).not.toBe(prior!.id);
    expect((await request(room + "/passes/" + encodeURIComponent(pass.id), { method: "DELETE" })).status).toBe(204);
    expect(await state(current)).toBe("revoked");
    expect(await (await verify(replacement)).json()).toEqual(error);
    const waitingRoom = await create("waiting", "reject");
    const waitingPass = await invitation(await request(waitingRoom + "/passes", { body: { row_ids: ["test_roster:first"] } }));
    const waiting = await verified(await verify(waitingPass), "waiting");
    expect((await media(waiting)).status).toBe(401);
    expect((await verify(waitingPass)).status).toBe(409);
    const [queued] = (await (await request(waitingRoom + "/waiting")).json() as { waiting: { id: string; generation: number }[] }).waiting;
    expect(await liveState(waitingRoom)).toMatchObject({ waiting: [queued] });
    const waitingSession = await request(pub + "/session?include=polls", { cookie: waiting });
    expect(waitingSession.status).toBe(200);
    expect(await waitingSession.json()).not.toHaveProperty("polls");
    expect((await request(pub + "/polls", { cookie: waiting })).status).toBe(401);
    const target = waitingRoom + "/passes/" + encodeURIComponent(queued!.id);
    expect((await request(target + "/admit", { body: { generation: queued!.generation + 1 } })).status).toBe(409);
    expect((await request(target + "/admit", { body: { generation: queued!.generation } })).status).toBe(204);
    expect(await state(waiting)).toBe("admitted");
    expect((await request(target + "/kick", { body: { generation: queued!.generation } })).status).toBe(204);
    expect(await state(waiting)).toBe("kicked");
    expect(await (await request(pub + "/session?include=polls", { cookie: waiting })).json()).not.toHaveProperty("polls");
    expect(await (await verify(waitingPass)).json()).toEqual(error);
    const rejectedPass = await invitation(await request(waitingRoom + "/passes/reissue", { body: { row_id: "test_roster:first" } }));
    const rejected = await verified(await verify(rejectedPass), "waiting");
    const [beforeReject] = (await (await request(waitingRoom + "/waiting")).json() as { waiting: { id: string; generation: number }[] }).waiting;
    expect((await request(waitingRoom + "/passes/" + encodeURIComponent(beforeReject!.id) + "/reject", {
      body: { generation: beforeReject!.generation },
    })).status).toBe(204);
    expect(await state(rejected)).toBe("kicked");

    const lastPass = await invitation(await request(room + "/passes/reissue", { body: { row_id: "test_roster:first" } }));
    const lastSession = await verified(await verify(lastPass), "admitted");
    expect(await (await request(pub + "/polls", { cookie: lastSession })).json()).toMatchObject({
      polls: expect.arrayContaining([expect.objectContaining({ ballot: expect.objectContaining({ note: "更正票" }) })]),
    });
    const now = Date.now();
    const id = decodeURIComponent(room.slice(admin.length + 1));
    const [active] = await root.query<[{ pass: string; roomId: string }[]]>(`
      SELECT <string>id AS pass, meeting.room_id AS roomId FROM roster_meeting_pass
      WHERE meeting = type::record($id) AND roster_row = test_roster:first AND status = "active";
    `, { id }).collect();
    expect(recordMediaEvent).toBeDefined();
    const presence = { workspace: database, roomId: active[0]!.roomId, pass: active[0]!.pass };
    for (const segment of [3, 2, 1]) {
      const at = now - 100 * segment;
      const connection = String(segment);
      const joined = { ...presence, kind: "joined" as const, at, connection, key: `join:${segment}` };
      await recordMediaEvent!(joined);
      await recordMediaEvent!(joined);
      await recordMediaEvent!({ ...presence, kind: "left", at: at + 50, connection, key: `left:${segment}` });
    }
    await recordMediaEvent!({ ...presence, kind: "raised", at: now - 25, key: "raised:1" });
    const joinedPassId = (await passes(room)).find(({ row_id }) => row_id === "test_roster:fourth")!.id;
    await recordMediaEvent!({ ...presence, pass: joinedPassId, kind: "joined", at: now - 1, connection: "fourth", key: "join:fourth" });
    const byPoll = await (await request(room + "/polls")).json();
    expect(byPoll).toMatchObject({ polls: [
      { id: decodeURIComponent(poll), joinedSubjects: expect.arrayContaining(["test_roster:first", "test_roster:fourth"]) },
      { id: decodeURIComponent(lockedPoll), joinedSubjects: [] },
    ] });
    await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 3
      RULE writeback_cap FOR RECORD MATCH EXACT ent_test_votes LIMIT 3;`).collect();
    const beforeArchive = transactions;
    const deniedArchive = await request(room + "/archive", { method: "POST" });
    expect(deniedArchive.status).toBe(409);
    expect(await deniedArchive.json()).toMatchObject({ error: { code: "meeting-archive-quota" } });
    expect(transactions).toBe(beforeArchive);
    expect(await root.query("SELECT * FROM ent_test_attendance; SELECT * FROM ent_test_votes;").collect()).toEqual([[], []]);
    await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 4
      RULE writeback_cap FOR RECORD MATCH EXACT ent_test_votes LIMIT 4;`).collect();
    expect((await request(room + "/end", { method: "POST" })).status).toBe(204);
    expect(await liveState(room)).toMatchObject({ status: "closed", waiting: [], moderation: null, polls: expect.any(Array) });
    for (let i = 0; i < 2; i++) expect(await (await request(room + "/archive", { method: "POST" })).json())
      .toEqual({ attendanceSheet: binding.attendanceSheet, voteSheet: binding.voteSheet });
    const [attendance, summary] = await root.query<[Array<{ subject_id: string; segments: string }>, unknown[]]>(
      "SELECT * FROM ent_test_attendance ORDER BY subject_id; SELECT * FROM ent_test_votes;",
    ).collect();
    expect(attendance).toHaveLength(4);
    expect(attendance).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject_id: "test_roster:first", attended: true, duration_ms: 150, name: "=示例" }),
      expect.objectContaining({ subject_id: "test_roster:second", attended: true, duration_ms: 0, name: "示例二" }),
      expect.objectContaining({ subject_id: "test_roster:third", attended: false, duration_ms: 0, name: "示例三" }),
      expect.objectContaining({ subject_id: "test_roster:fourth", attended: true, name: "到场未投" }),
    ]));
    expect(JSON.parse(attendance[0]!.segments)).toHaveLength(3);
    const [timeline] = await root.query<[string[]]>(
      "SELECT VALUE timeline FROM ent_test_attendance WHERE subject_id = 'test_roster:first';",
    ).collect();
    const mediaKinds = JSON.parse(timeline[0]!) as { kind: string }[];
    expect(mediaKinds.filter(({ kind }) => kind === "joined")).toHaveLength(3);
    expect(mediaKinds.filter(({ kind }) => kind === "raised")).toHaveLength(1);
    expect(summary).toHaveLength(4);
    const legalResults = (summary as { poll_id: string; legal_result?: string }[])
      .filter(({ legal_result }) => legal_result !== undefined)
      .map(({ poll_id, legal_result }) => ({ poll_id, ...JSON.parse(legal_result!) }));
    expect(legalResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ poll_id: decodeURIComponent(poll), evaluation: expect.objectContaining({
        totalAttendees: 3, unvotedAttendeeCount: 1, absentCount: 1,
      }) }),
      expect.objectContaining({ poll_id: decodeURIComponent(lockedPoll), evaluation: expect.objectContaining({
        totalAttendees: 1, unvotedAttendeeCount: 0, absentCount: 3,
      }) }),
    ]));
    expect(JSON.stringify(summary)).toMatch(/本人书面异议/);
    await expect(root.query("UPDATE roster_meeting_event SET actor = 'changed';").collect()).rejects.toThrow("readonly");
    await expect(root.query("DELETE roster_meeting_event;").collect()).rejects.toThrow("append only");
    await expect(root.query("DELETE roster_meeting_ballot;").collect()).rejects.toThrow("append only");
    expect(await state(lastSession)).toBe("revoked");
    expect(await (await request(pub + "/session?include=polls", { cookie: lastSession })).json()).toMatchObject({
      ended: true, canReadReceipt: true,
      polls: expect.arrayContaining([expect.objectContaining({ ballot: expect.objectContaining({ note: "更正票" }) })]),
    });
    expect((await receipt(lastSession, poll)).status).toBe(200);
    expect((await (await request(pub + "/session", { cookie: old })).json() as { canReadReceipt?: boolean })
      .canReadReceipt).toBeUndefined();
    expect((await receipt(old, poll)).status).toBe(401);
    expect(await (await request(pub + "/session?include=polls", { cookie: old })).json()).not.toHaveProperty("polls");
    const verifyClosed = await verify(lastPass);
    expect(verifyClosed.status).toBe(410);
    expect(await verifyClosed.json()).toMatchObject({ error: { code: "meeting_closed" } });
    expect(await (await inspect(lastPass.pass)).json()).toMatchObject({ status: "closed", message: "本场债权人会议已结束，请使用最新场次参会链接" });
    expect(await (await inspect(initial.pass)).json()).toEqual({ status: "revoked", message: "该参会凭证已作废，请使用最新签发的参会凭证" });
    const closedPass = (await passes(room)).find((item) => item.status === "active" && item.row_id === "test_roster:first")!;
    expect((await request(room + "/passes/" + encodeURIComponent(closedPass.id), { method: "DELETE" })).status).toBe(204);
    expect((await (await request(pub + "/session", { cookie: lastSession })).json() as { canReadReceipt?: boolean })
      .canReadReceipt).toBeUndefined();
    expect((await receipt(lastSession, poll)).status).toBe(401);
    expect(await (await inspect(lastPass.pass)).json()).toEqual({ status: "revoked", message: "该参会凭证已作废，请使用最新签发的参会凭证" });
    expect(rooms.size).toBe(0);

    const rateRoom = await create();
    const rate = await invitation(await request(rateRoom + "/passes", { body: { row_ids: ["test_roster:first"] } }));
    for (let i = 0; i < 5; i++) expect((await verify(rate, "wrong", "192.0.2.5")).status).toBe(401);
    expect((await verify(rate, "1234", "192.0.2.6")).status).toBe(429);
    const lockedPasses = await passes(rateRoom);
    expect(lockedPasses).toEqual([expect.objectContaining({ failure_count: 5, locked_until: expect.any(String) })]);
    expect(Date.parse(lockedPasses[0]!.locked_until!)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(lockedPasses)).not.toMatch(/pass_hash|code_hash|last_attempt_at|lease_session|fixture\./);
    const expiring = await invitation(await request(rateRoom + "/passes/reissue", { body: { row_id: "test_roster:first" } }));
    await root.query("UPDATE roster_meeting_pass SET expires_at = $past WHERE status = 'active';",
      { past: new DateTime(new Date(Date.now() - 1000)) }).collect();
    expect(await (await verify(expiring, "1234", "192.0.2.8")).json()).toEqual(error);
    await login();
    expect(await member.query(`
      SELECT pass_hash, code_hash FROM roster_meeting_pass; SELECT * FROM roster_meeting;
      SELECT * FROM roster_meeting_event; SELECT * FROM roster_meeting_ballot;
    `).collect()).toEqual([[], [], [], []]);
    const events = new Table("roster_meeting_event");
    const ballots = new Table("roster_meeting_ballot");
    expect(await member.update(events).merge({ actor: "changed" })).toEqual([]);
    expect(await member.delete(events)).toEqual([]);
    expect(await member.update(ballots).merge({ choice: "changed" })).toEqual([]);
    expect(await member.delete(ballots)).toEqual([]);

    expect((await owner.select(events)).length).toBeGreaterThan(0);
    expect((await owner.select(ballots)).length).toBeGreaterThan(0);
    await expect(Promise.resolve(owner.update(events).merge({ actor: "changed" }))).rejects.toThrow("readonly");
    await expect(Promise.resolve(owner.delete(events))).rejects.toThrow("append only");
    await expect(Promise.resolve(owner.update(ballots).merge({ choice: "changed" }))).rejects.toThrow("readonly");
    await expect(Promise.resolve(owner.delete(ballots))).rejects.toThrow("append only");
    await expect(Promise.resolve(root.update(ballots).merge({ choice: "changed" }))).rejects.toThrow("readonly");

    const exported = await owner.select<{ id: RecordId; ballots: string }>(new Table("ent_test_votes"));
    const projection = exported.find((row) => row.ballots.includes("本人书面异议"))!;
    const objects = new Map<string, Uint8Array>();
    const vault = new EvidenceVault({
      read: async (key) => objects.get(key) ?? null,
      create: async (key, content) => {
        if (objects.has(key)) return false;
        objects.set(key, content);
        return true;
      },
    }, deriveEvidenceWorkspaceKey(crypto.getRandomValues(new Uint8Array(32))));
    const ledger = new MeetingEvidenceLedger(vault);
    const scope = { workspace: database, meeting: "fixture" };
    const rootHash = await ledger.seal(scope, new Date().toISOString(), null, new Map([
      ["votes.json", Buffer.from(projection.ballots)],
    ]));
    const manifest = await ledger.verifiedManifest(scope, rootHash.toString("hex"));
    const artifact = manifest.files.find(({ path }) => path === "votes.json")!;
    verifyEvidenceArtifact(artifact, Buffer.from(projection.ballots));
    await owner.update(projection.id).merge({ ballots: projection.ballots.replace("本人书面异议", "投影被修改") });
    const tampered = await owner.select<{ ballots: string }>(projection.id);
    expect(tampered?.ballots).toContain("投影被修改");
    expect(() => verifyEvidenceArtifact(artifact, Buffer.from(tampered!.ballots))).toThrow("不匹配");
    expect(await ledger.readVerifiedArtifact(scope, artifact)).toEqual(Buffer.from(projection.ballots));
    const [actions] = await root.query<[string[]]>("SELECT VALUE action FROM roster_meeting_audit;").collect();
    expect(actions).toEqual(expect.arrayContaining(["issued", "revoked", "verify_ok", "verify_failed", "replaced", "kicked", "rejected_concurrent"]));
  }), 60_000);

test.skipIf(!binary)("真实 fork：协办管理员可主持，媒体重启后可重新开启或直接结束并封存", () => withFork(async ({ root, rootSession, gateway }) => {
  await root.query(`
    CREATE user:coadmin SET email = 'coadmin@example.test', subject = 'fixture-coadmin', kind = 'human', is_admin = true;
    CREATE roster_meeting:direct_end SET title = '直接结束', roster_sheet = sheet:roster, display_field = 'name',
      admission = 'direct', created_by = 'fixture-admin', scheduled_at = time::now();
  `).collect();
  await (await rootSession("_system")).query(`
    CREATE user_workspace_index:coadmin SET subject = 'fixture-coadmin', db_name = $database, workspace = workspace:fixture, role = 'admin';
  `, { database }).collect();

  let now = Date.now();
  const objects = new Map<string, Uint8Array>();
  const vault = new EvidenceVault({
    read: async (key) => objects.get(key) ?? null,
    async create(key, content) {
      if (objects.has(key)) return false;
      objects.set(key, content);
      return true;
    },
    async list(prefix) {
      return [...objects.keys()].filter((key) => key.startsWith(prefix + "/")).map((key) => key.slice(prefix.length + 1));
    },
  }, deriveEvidenceWorkspaceKey(crypto.getRandomValues(new Uint8Array(32))));
  const getSession = gateway.session.bind(gateway);
  const archive = new MeetingEvidenceArchive(vault, "fixture", 60, getSession, () => now);
  const collected: { room: string; start: number; end: number; tracks: string[] }[] = [];
  const recording: Pick<MeetingTrackRecording, "ready" | "collect"> = {
    async ready() {},
    async collect(room, _meeting, start, end, readEvents, prefix = "") {
      const tracks = (await readEvents?.() ?? []).filter(({ kind }) => kind === "track-published").map(({ id }) => id);
      collected.push({ room, start, end, tracks });
      return { files: new Map([[prefix + "archive.mp4", Buffer.from(room)]]), skipped: [] };
    },
  };
  const workspaceScope = createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" });
  const requireUser = (): MiddlewareHandler<AppBindings> => async (c, next) => {
    const rawToken = c.req.header("authorization") ?? "";
    c.set("user", { subject: rawToken, rawToken, raw: { db: database, ac: "admin", exp: now / 1000 + 60 } });
    await next();
  };
  const config = { privateUrl: "http://127.0.0.1:7880", signalUrl: "https://sfu.example.test", key: "fixture", secret: pepper, maxSeats: 12 };
  const newMedia = () => new PrivateMeetingSfu(config, {
    createRoom: async ({ name }) => new Room({ name }), listRooms: async () => [], deleteRoom: async () => {},
    removeParticipant: async () => {}, updateParticipant: async () => new ParticipantInfo(),
  }, () => now, async () => {});
  let service: RosterMeetingService;
  const evidenceJobs = archive.finalization((job) => service.finalizeEvidence(job));
  const newOrigin = (media: PrivateMeetingSfu) => {
    service = new RosterMeetingService({ media, evidence: archive, recording, evidenceJobs, requireEvidence: true, getSession,
      getPepper: () => pepper, now: () => now });
    return new Hono().onError(handleError)
      .route("/", createMeetingRosterRoutes({ service, origin, evidence: archive, workspaceScope, requireUser }))
      .route("/", createMeetingSfuRoutes({ service: media, workspaceScope, requireUser, checkTokenActivity: async () => true }));
  };
  const original = newMedia();
  const recovered = newMedia();
  let app = newOrigin(original);
  const meetingPath = (id: string) => `${admin}/${encodeURIComponent(id)}`;
  const meeting = "roster_meeting:legacy";
  const directEnd = "roster_meeting:direct_end";
  const request = (path: string, subject = "fixture-coadmin", method = "GET", body?: unknown) => app.request(path, {
    method, headers: { authorization: subject, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const start = async (id: string, subject: string) => {
    const response = await request(meetingPath(id) + "/start", subject, "POST");
    expect(response.status).toBe(201);
    return (await response.json() as { id: string }).id;
  };
  const moderation = meetingPath(meeting) + "/moderation";
  try {
    const firstStart = now;
    const firstRoom = await start(meeting, "fixture-admin");
    const lostRoom = await start(directEnd, "fixture-admin");
    const locked = await request(moderation, "fixture-coadmin", "POST", { action: "lock", locked: true });
    expect(await locked.json()).toMatchObject({ room_id: firstRoom, locked: true });
    const mediaPath = `/api/meeting/sfu/rooms/${firstRoom}`;
    expect(await (await request(mediaPath + "/recording")).json()).toMatchObject({ recording: true, consentRequired: true });
    expect(await (await request(mediaPath + "/credentials", "fixture-coadmin", "POST", { consent: true })).json()).toMatchObject({ role: "host" });
    await archive.append(database, meeting, { id: "TR_legacy:published", kind: "track-published",
      at: new Date(now + 500).toISOString(), payload: { track: "TR_legacy" } });

    original.close();
    now += 10_000;
    app = newOrigin(recovered);
    expect(recovered.hasRosterRoom(database, firstRoom)).toBe(false);
    for (const response of [await request(moderation), await request(moderation, "fixture-coadmin", "POST", { action: "mute-all" })]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "meeting-roster-room-unavailable" } });
    }
    expect((await request(meetingPath(directEnd) + "/end", "fixture-coadmin", "POST")).status).toBe(204);
    await evidenceJobs.resume();
    expect(await archive.hasRoot(database, directEnd)).toBe(true);

    const secondStart = now;
    const secondRoom = await start(meeting, "fixture-coadmin");
    expect(secondRoom).not.toBe(firstRoom);
    expect(await (await request(moderation, "fixture-admin")).json()).toMatchObject({ room_id: secondRoom, locked: false });
    const grant = await request(`/api/meeting/sfu/rooms/${secondRoom}/credentials`, "fixture-admin", "POST", { consent: true });
    expect(grant.status).toBe(200);
    const { token } = await grant.json() as { token: string };
    await recovered.observeRecording(WebhookEvent.fromJson({
      event: "track_published", createdAt: String(Math.floor(now / 1000)), room: { name: `ck-meeting-${secondRoom}` },
      participant: { identity: decodeJwt(token).sub! }, track: { sid: "TR_new", source: "MICROPHONE", type: "AUDIO" },
    }));
    now += 10_000;
    expect((await request(meetingPath(meeting) + "/end", "fixture-admin", "POST")).status).toBe(204);
    await evidenceJobs.resume();
    expect(await archive.hasRoot(database, meeting)).toBe(true);
    const { root: trustedRoot } = await archive.status(database, meeting);
    const scope = { workspace: database, meeting: evidenceHash(Buffer.from(meeting)).toString("hex") };
    const manifest = await new MeetingEvidenceLedger(vault).verifiedManifest(scope, trustedRoot);
    expect(manifest.files.map(({ path }) => path)).toEqual(expect.arrayContaining(["archive.mp4", `room-${firstRoom}-archive.mp4`]));
    expect(collected).toEqual([
      { room: lostRoom, start: firstStart, end: secondStart, tracks: [] },
      { room: firstRoom, start: firstStart, end: secondStart, tracks: ["TR_legacy:published"] },
      { room: secondRoom, start: secondStart, end: now, tracks: ["TR_new:published"] },
    ]);
    expect(await (await request(admin)).json()).toMatchObject({ meetings: expect.arrayContaining([
      expect.objectContaining({ id: meeting, status: "closed", room_id: secondRoom }),
      expect.objectContaining({ id: directEnd, status: "closed", room_id: lostRoom }),
    ]) });
  } finally {
    original.close();
    recovered.close();
  }
}), 30_000);

test.skipIf(!binary)("真实 fork：会议存证投影拒绝改删且独立核验发现投影丢失",
  () => withFork(async ({ root, rootSession, member, owner, login, gateway }) => {
    await login();
    const objects = new Map<string, Uint8Array>();
    const vault = new EvidenceVault({
      read: async (key) => objects.get(key) ?? null,
      create: async (key, content) => {
        if (objects.has(key)) return false;
        objects.set(key, content);
        return true;
      },
    }, deriveEvidenceWorkspaceKey(crypto.getRandomValues(new Uint8Array(32))));
    const archive = new MeetingEvidenceArchive(vault, "fixture archive key", 90,
      gateway.session.bind(gateway));
    const evidenceMeeting = "roster_meeting:⟨2fixture⟩";
    const evidenceStatus = await archive.seal(database, evidenceMeeting, new Date().toISOString(), {}, new Map());
    expect(evidenceStatus.root).toMatch(/^[0-9a-f]{64}$/u);
    const evidenceApp = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
      service: new RosterMeetingService({ getPepper: () => pepper, resolveWorkspace: async () => ({ dbName: database }) }),
      evidence: archive, origin, workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }),
      requireUser: () => async (c, next) => {
        const [subject, db, ac] = (c.req.header("authorization") ?? "").split("|");
        c.set("user", { subject: subject ?? "", rawToken: "", raw: { db, ac } });
        await next();
      },
    }));
    const evidencePath = `${admin}/${encodeURIComponent(evidenceMeeting)}/evidence`;
    const grant = await evidenceApp.request(evidencePath + "/grant", {
      method: "POST", headers: { authorization: `fixture-admin|${database}|admin` },
    });
    expect(grant.status).toBe(200);
    const { url: download } = await grant.json() as { url: string };
    expect(download.startsWith(evidencePath + "/download?ticket=")).toBe(true);
    for (const authorization of ["", `member|${database}|participant`, "host|other_workspace|admin"]) {
      expect((await evidenceApp.request(download, { headers: { authorization } })).status).toBe(403);
    }
    const downloaded = await evidenceApp.request(download, { headers: { authorization: `fixture-admin|${database}|admin` } });
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("cache-control")).toBe("no-store");
    expect(downloaded.headers.get("content-type")).toBe("application/x-tar");
    const archives = new Table("meeting_evidence_archive");
    expect(await member.update(archives).merge({ meeting: "changed" })).toEqual([]);
    expect(await member.delete(archives)).toEqual([]);
    const projectionSession = await gateway.session(database);
    expect(await projectionSession.query("UPDATE meeting_evidence_archive SET meeting = 'changed'; DELETE meeting_evidence_archive;")).toEqual([[], []]);
    expect(await archive.status(database, evidenceMeeting)).toEqual(evidenceStatus);
    for (const session of [owner, root]) {
      await expect(Promise.resolve(session.update(archives).merge({ meeting: "changed" }))).rejects.toThrow("readonly");
      await expect(Promise.resolve(session.delete(archives))).rejects.toThrow("append only");
    }
    await owner.query("REMOVE EVENT meeting_evidence_archive_immutable ON TABLE meeting_evidence_archive; DELETE meeting_evidence_archive;").collect();
    await expect(archive.status(database, evidenceMeeting)).rejects.toMatchObject({ status: 409 });
  }), 30_000);

for (const [title, scenario] of [
  ["短轨启动接口返回未找到后，重建录制服务仍可封存、下载并验真", "short"],
  ["短轨异步报告未找到且取消发布通知迟到，仍可封存", "late-end"],
  ["磁盘写入失败时管理员仍收到 409", "disk"],
  ["前一次起录失败不能被随后返回的未找到覆盖", "retry"],
  ["已开始采集的轨道异常中断时管理员仍收到 409", "interrupted"],
  ["超过短轨窗口的未找到仍返回 409", "long"],
  ["没有取消发布凭据的未找到仍返回 409", "no-end"],
] as const) {
  test.skipIf(!binary)(`名册存证回归：${title}`, () => withFork(async ({ root, rootSession, owner, login, gateway }) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "meeting-track-regression-")));
    const spool = join(directory, "spool");
    const sealed = join(directory, "sealed");
    const key = "egress-fixture";
    const secret = crypto.randomUUID();
    const endpoint = "http://127.0.0.1:7880";
    const signalUrl = "http://127.0.0.1:7881";
    const publishedAt = Math.floor(Date.now() / 1000) * 1000;
    let now = publishedAt - 1000;
    const short = "TR_short";
    const recorded = "TR_recorded";
    const results: EgressInfo[] = [];
    const canSeal = scenario === "short" || scenario === "late-end";
    const notFound = () => new TwirpError("Not Found", "track not found", 404, "not_found");
    let shortAttempts = 0;
    let stopCalls = 0;
    let shortListReads = 0;
    class FixtureEgress extends EgressClient {
      override async startTrackEgress(room: string, output: DirectFileOutput | string, track: string) {
        const info = new EgressInfo({ egressId: `EG_${track}`, roomName: room, request: {
          case: "track", value: { roomName: room, trackId: track },
        } });
        if (track === recorded) {
          if (typeof output === "string") throw new Error("测试夹具需要文件输出");
          const filename = output.filepath + ".ogg";
          expect(Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
            "-c:a", "libopus", filename]).exitCode).toBe(0);
          info.status = EgressStatus.EGRESS_COMPLETE;
          info.fileResults = new EgressInfo({ fileResults: [{ filename, startedAt: BigInt(publishedAt) * 1_000_000n }] }).fileResults;
        } else if (scenario === "late-end") {
          info.status = EgressStatus.EGRESS_STARTING;
        } else if (scenario === "interrupted") {
          info.status = EgressStatus.EGRESS_FAILED;
          info.errorCode = 500;
          info.error = "recording ended early: connection to room failed";
          info.startedAt = BigInt(publishedAt) * 1_000_000n;
        } else {
          if (scenario === "disk" || (scenario === "retry" && ++shortAttempts === 1)) {
            throw new TwirpError("Internal Server Error", "no space left on device", 500, "internal");
          }
          throw notFound();
        }
        results.push(info);
        return info;
      }
      override async listEgress() {
        const pending = results.find(({ status }) => status === EgressStatus.EGRESS_STARTING);
        if (pending && ++shortListReads > 1) {
          pending.status = EgressStatus.EGRESS_FAILED;
          pending.errorCode = 404;
          pending.error = `track ${short} not found`;
        }
        return results;
      }
      override async stopEgress() {
        stopCalls++;
        throw new Error("测试轨道应在分配录制时自行返回终态");
      }
    }
    const egress = new FixtureEgress(endpoint, key, secret);
    const recording = new MeetingTrackRecording(spool, egress);
    const media = new PrivateMeetingSfu({ privateUrl: endpoint, signalUrl, key, secret, maxSeats: 8 }, {
      createRoom: async ({ name }) => new Room({ name }),
      listRooms: async () => [],
      deleteRoom: async () => {},
      removeParticipant: async () => {},
      updateParticipant: async () => new ParticipantInfo(),
    }, () => now, recording.start.bind(recording));
    try {
      await mkdir(spool);
      await chown(spool, process.getuid!(), process.getgid!());
      expect(Bun.spawnSync(["chmod", "2770", spool]).exitCode).toBe(0);
      await mkdir(sealed);
      const staging = privateEvidenceDirectory(join(directory, "vault"));
      const vault = new EvidenceVault(staging, deriveEvidenceWorkspaceKey(crypto.getRandomValues(new Uint8Array(32))));
      const query = gateway.session.bind(gateway);
      const archive = new MeetingEvidenceArchive(vault, "fixture", 60, query, () => now);
      const jobs = archive.finalization((job) => service.finalizeEvidence(job));
      const collector = new MeetingTrackRecording(spool, egress);
      const service: RosterMeetingService = new RosterMeetingService({
        media, recording: collector, evidence: archive, evidenceJobs: jobs, getSession: query,
        readQuota: (db) => new SurrealNativeQuotaClient(root).info(db), getPepper: () => pepper, now: () => now,
      });
      const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
        service, evidence: archive, origin, workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }),
        requireUser: () => async (c, next) => {
          c.set("user", { subject: "fixture-admin", rawToken: "", raw: { db: database, ac: "admin" } });
          await next();
        },
      })).route("/", createMeetingSfuRoutes({
        service: media,
        config: { NODE_ENV: "test", MEETING_SFU_PRIVATE_URL: endpoint, MEETING_SFU_SIGNAL_URL: signalUrl,
          MEETING_SFU_KEY: key, MEETING_SFU_SECRET: secret, MEETING_SFU_MAX_SEATS: 8 },
        workspaceScope: { async resolveCollaborationScope() { return { kind: "forbidden" }; }, async hasCurrentAdminScope() { return false; } },
      }));
      await login();
      const host = { workspace: database, subject: "fixture-admin", name: "主持人", expiresAt: now + 60_000, workspaceAdmin: true };
      const { id: meeting } = await service.create(owner, host.subject, { title: "短轨回归", scheduled_at: new Date(now).toISOString(),
        sheet_id: "sheet:roster", display_field: "name", check_field: "check", check_mode: "suffix4", admission: "direct", concurrency: "replace" });
      const room = await service.start(host, meeting);
      const { token } = await media.credentials(host, room.id, true);
      const trackEvent = async (event: "track_published" | "track_unpublished", track: string, at = now) => {
        const body = JSON.stringify({ event, room: { name: `ck-meeting-${room.id}` }, createdAt: String(at / 1000),
          participant: { identity: decodeJwt(token).sub, sid: "PA_fixture" }, track: { sid: track, type: "AUDIO", source: "MICROPHONE" } });
        const signature = await new SignJWT({ sha256: createHash("sha256").update(body).digest("base64") })
          .setProtectedHeader({ alg: "HS256" }).setIssuer(key).setExpirationTime("1m").sign(new TextEncoder().encode(secret));
        return app.request("/internal/meeting/sfu/livekit-webhook", { method: "POST", body, headers: { authorization: signature } });
      };
      now = publishedAt;
      expect((await trackEvent("track_published", recorded)).status).toBe(204);
      const publish = await trackEvent("track_published", short);
      const endedAt = publishedAt + (scenario === "long" ? 6000 : 1000);
      now = endedAt;
      if (scenario !== "late-end" && scenario !== "no-end") {
        expect((await trackEvent("track_unpublished", short)).status).toBe(204);
      }
      if (scenario === "retry") {
        expect(publish.status).toBe(500);
        expect((await trackEvent("track_published", short, publishedAt)).status).toBe(204);
      }
      now += 2000;
      await service.end(host, meeting);
      if (scenario === "late-end") expect((await trackEvent("track_unpublished", short, endedAt)).status).toBe(204);
      await jobs.resume();
      const evidencePath = `${admin}/${encodeURIComponent(meeting)}/evidence`;
      const headers = { authorization: "fixture" };
      const status = await app.request(evidencePath + "/status", { headers });
      const scope = { workspace: database, meeting: evidenceHash(Buffer.from(meeting)).toString("hex") };
      if (!canSeal) {
        expect(status.status).toBe(409);
        await jobs.resume();
        expect((await app.request(evidencePath + "/grant", { method: "POST", headers })).status).toBe(409);
        expect(await vault.read(scope, "root.sha256")).toBeNull();
        if (scenario === "disk" || scenario === "retry") {
          expect((await archive.events(database, meeting)).some(({ kind }) => kind === "track-egress-start-failed")).toBe(true);
        }
        return;
      }
      expect(status.status).toBe(200);
      expect(publish.status).toBe(204);
      expect(stopCalls).toBe(0);
      const rootFromVault = (await vault.read(scope, "root.sha256"))!.toString("hex");
      const grant = await app.request(evidencePath + "/grant", { method: "POST", headers });
      expect(grant.status).toBe(200);
      const { url } = await grant.json() as { url: string };
      const downloaded = await app.request(url, { headers });
      expect(downloaded.status).toBe(200);
      const tar = join(directory, "archive.tar");
      await Bun.write(tar, await downloaded.arrayBuffer());
      const unpack = Bun.spawnSync(["tar", "-xf", tar, "-C", sealed]);
      expect(unpack.exitCode).toBe(0);
      const ledger = await Bun.file(join(sealed, "ledger.json")).json() as { event: { kind: string; payload: unknown } }[];
      expect(ledger.map(({ event }) => event)).toContainEqual(expect.objectContaining({
        kind: "track-recording-skipped", at: new Date(endedAt).toISOString(), payload: {
          track: short, reason: "ended-before-recording", publishedAt: new Date(publishedAt).toISOString(),
        },
      }));
      expect(await Bun.file(join(sealed, `${recorded}-${publishedAt}-audio.ogg`)).exists()).toBe(true);
      const verify = () => Bun.spawnSync(["python3", "../scripts/verify-meeting-evidence.py", sealed, "--trusted-root", rootFromVault]);
      expect(verify().exitCode).toBe(0);
      const path = join(sealed, "ledger.json");
      const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
      const reason = bytes.indexOf("ended-before-recording");
      expect(reason).toBeGreaterThanOrEqual(0);
      bytes[reason] ^= 1;
      await Bun.write(path, bytes);
      const tampered = verify();
      expect(tampered.exitCode).toBe(1);
      expect(tampered.stderr.toString()).toContain("ledger.json");
    } finally {
      media.close();
      await rm(directory, { recursive: true, force: true });
    }
  }), 30_000);
}

const { M13_TEST_BROWSER: chrome, M13_TEST_WEBHOOK_PORT: hookPort, M13_TEST_ENDPOINT: endpoint,
  M13_TEST_KEY: key, M13_TEST_SECRET: secret, M13_TEST_SPOOL: spool } = process.env;

test.skipIf(!binary || !chrome || !hookPort || !endpoint || !key || !secret || !spool)(
  "真实名册存证：短发言撤麦后仍可封存，共享、重入、点名和表决时间轴相差不超过两秒",
  () => withFork(async ({ root, owner, login, gateway }) => {
    const directory = await mkdtemp(join(tmpdir(), "meeting-alignment-"));
    const vault = new EvidenceVault(privateEvidenceDirectory(directory), deriveEvidenceWorkspaceKey(Buffer.alloc(32, 7)));
    const query = gateway.session.bind(gateway);
    const archive = new MeetingEvidenceArchive(vault, "fixture", 60, query);
    const egress = new EgressClient(endpoint!, key!, secret!);
    const api = new RoomServiceClient(endpoint!, key!, secret!);
    const recording = new MeetingTrackRecording(spool!, egress);
    const signalUrl = "http://127.0.0.1:" + hookPort;
    const releaseShortStart = Promise.withResolvers<void>();
    const shortStart = Promise.withResolvers<string>();
    let holdNextAudio = false;
    const media = new PrivateMeetingSfu({ privateUrl: endpoint!, signalUrl, key: key!, secret: secret!, maxSeats: 8 },
      undefined, Date.now, async (room, track, audio, at) => {
        if (holdNextAudio && audio) {
          holdNextAudio = false;
          shortStart.resolve(track);
          await releaseShortStart.promise;
        }
        return recording.start(room, track, audio, at);
      });
    let service: RosterMeetingService;
    const jobs = archive.finalization((job) => service.finalizeEvidence(job));
    service = new RosterMeetingService({ media, evidence: archive, recording, evidenceJobs: jobs, getSession: query,
      readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
      getPepper: () => pepper, resolveWorkspace: async () => ({ dbName: database }) });
    const routes = createMeetingSfuRoutes({ service: media,
      config: { NODE_ENV: "test", MEETING_SFU_PRIVATE_URL: endpoint!, MEETING_SFU_SIGNAL_URL: signalUrl,
        MEETING_SFU_KEY: key!, MEETING_SFU_SECRET: secret!, MEETING_SFU_MAX_SEATS: 8 },
      workspaceScope: { async resolveCollaborationScope() { return { kind: "forbidden" }; }, async hasCurrentAdminScope() { return false; } },
    }).onError(handleError);
    const hook = Bun.serve({ hostname: "127.0.0.1", port: Number(hookPort), fetch: routes.fetch });
    const host = { workspace: database, subject: "fixture-host", name: "主持人", expiresAt: Date.now() + 180_000, workspaceAdmin: true };
    let browser: Awaited<ReturnType<typeof recordingBrowser>> | undefined;
    let roomId: string | undefined;
    const waitFor = async <T>(get: () => Promise<T | undefined>, description: string, timeout = 10_000) => {
      const deadline = Date.now() + timeout;
      do {
        const result = await get();
        if (result) return result;
        await Bun.sleep(100);
      } while (Date.now() < deadline);
      throw new Error(description);
    };
    try {
      browser = await recordingBrowser(chrome!, join(directory, "chrome"));
      const { evaluate } = browser;
      await login();
      const meeting = (await service.create(owner, host.subject, { title: "存证时间轴", scheduled_at: new Date().toISOString(),
        sheet_id: "sheet:roster", display_field: "name", check_field: "check", check_mode: "suffix4", admission: "direct", concurrency: "replace" })).id;
      const room = await service.start(host, meeting);
      roomId = room.id;
      const [first, second] = await service.issue(database, slug, meeting, ["test_roster:first", "test_roster:second"], host.subject);
      const guest = await service.verify({ pass: first!.pass, code: first!.code, check: "1234" }, "192.0.2.1");
      const secondGuest = await service.verify({ pass: second!.pass, code: second!.code, check: "5678" }, "192.0.2.2");
      const hostGrant = await media.credentials(host, room.id, true);
      const guestGrant = await service.credentials({ raw: guest.cookie }, true);
      const secondGrant = await service.credentials({ raw: secondGuest.cookie }, true);
      await evaluate(`(async () => {
        window.connect = async (token) => { const room = new lk.Room(); await room.connect(${JSON.stringify(endpoint)}, token); return room; };
        window.host = await connect(${JSON.stringify(hostGrant.token)});
        window.guest = await connect(${JSON.stringify(guestGrant.token)});
        window.other = await connect(${JSON.stringify(secondGrant.token)});
        const canvas = document.createElement("canvas");
        canvas.width = 320; canvas.height = 180; document.body.append(canvas);
        window.color = "red";
        const paint = () => { const ctx = canvas.getContext("2d"); ctx.fillStyle = color; ctx.fillRect(0, 0, 320, 180); };
        paint();
        setInterval(paint, 25);
        await host.localParticipant.publishTrack(canvas.captureStream(25).getVideoTracks()[0], { source: lk.Track.Source.ScreenShare });
        const audio = new AudioContext();
        const tone = new OscillatorNode(audio, { frequency: 440 });
        const sink = audio.createMediaStreamDestination();
        tone.connect(sink); tone.start();
        await host.localParticipant.publishTrack(sink.stream.getAudioTracks()[0], { source: lk.Track.Source.Microphone });
      })()`);
      const events = () => archive.events(database, meeting);
      const event = (kind: string) => waitFor(async () => (await events()).find((item) => item.kind === kind), `缺少事件 ${kind}`);
      const screen = await waitFor(async () => (await events()).find((item) => item.kind === "track-published"
        && (item.payload as { source: number }).source === 3), "缺少屏幕共享轨道事件");
      await event("joined");
      await Bun.sleep(2200);
      await evaluate(`(async () => { await guest.disconnect(); window.guest = await connect(${JSON.stringify(guestGrant.token)}); })()`);
      const reconnect = await waitFor(async () => {
        const joined = (await events()).filter(({ kind }) => kind === "joined");
        return joined.length >= 3 ? joined.at(-1) : undefined;
      }, "缺少重新入会事件");
      await evaluate('window.color = "lime"');
      await Bun.sleep(800);
      await service.raiseHand({ raw: guest.cookie });
      const target = (await service.moderation(host, meeting)).participants.find(({ raisedAt }) => raisedAt)!;
      await service.moderation(host, meeting, { action: "allow", identity: target.id });
      const allowed = await event("allowed");
      await evaluate('window.color = "blue"');
      await Bun.sleep(800);
      const poll = await service.openPoll(host, meeting, { title: "议题", deadline: new Date(Date.now() + 60_000).toISOString(),
        options: [{ key: "yes", label: "同意" }, { key: "no", label: "反对" }], allowChange: false });
      await service.vote({ raw: guest.cookie }, poll.id, { option: "no", note: "记录异议" });
      const voted = await event("ballot");
      await evaluate('window.color = "white"');
      // 让真实的 startTrackEgress 在主持人收回真实 Chrome 音轨之后调用。
      holdNextAudio = true;
      const shortTrack = await evaluate(`(async () => {
        const audio = new AudioContext();
        const tone = new OscillatorNode(audio, { frequency: 880 });
        const sink = audio.createMediaStreamDestination();
        tone.connect(sink); tone.start();
        const publication = await guest.localParticipant.publishTrack(sink.stream.getAudioTracks()[0], { source: lk.Track.Source.Microphone });
        return publication.trackSid;
      })()`);
      expect(typeof shortTrack).toBe("string");
      await waitFor(async () => holdNextAudio ? undefined : shortStart.promise, "缺少短发言发布 webhook");
      expect(await shortStart.promise).toBe(shortTrack);
      await Bun.sleep(1000);
      await service.moderation(host, meeting, { action: "withdraw", identity: target.id });
      const roomName = `ck-meeting-${room.id}`;
      await waitFor(async () => (await api.listParticipants(roomName)).some(({ tracks }) => tracks.some(({ sid }) => sid === shortTrack))
        ? undefined : true, "主持人收麦后 LiveKit 仍有短发言轨道");
      releaseShortStart.resolve();
      const shortResult = await waitFor(async () => (await egress.listEgress({ roomName })).find((item) =>
        item.request.case === "track" && item.request.value.trackId === shortTrack && item.status >= EgressStatus.EGRESS_COMPLETE),
      "短发言 Egress 未报告终态", 45_000);
      expect(shortResult.status).toBe(EgressStatus.EGRESS_FAILED);
      expect(shortResult.errorCode).toBe(404);
      expect(shortResult.error).toBe(`track ${shortTrack} not found`);
      expect(shortResult.fileResults.every(({ size, startedAt, duration }) => size === 0n && startedAt === 0n && duration === 0n)).toBe(true);
      await service.end(host, meeting);
      await jobs.resume();
      const scope = { workspace: database, meeting: evidenceHash(Buffer.from(meeting)).toString("hex") };
      const trustedRoot = (await vault.read(scope, "root.sha256"))!.toString("hex");
      const { token } = await archive.grant(database, meeting, host.subject);
      const tar = join(directory, "archive.tar");
      const writer = Bun.file(tar).writer();
      for await (const chunk of await archive.download(database, meeting, host.subject, token)) writer.write(chunk);
      await writer.end();
      expect(Bun.spawnSync(["tar", "-xf", tar, "-C", directory]).exitCode).toBe(0);
      expect(Bun.spawnSync(["python3", "../scripts/verify-meeting-evidence.py", directory, "--trusted-root", trustedRoot]).exitCode).toBe(0);
      const timeline = await Bun.file(join(directory, "timeline.json")).json() as { kind: string; payload: unknown }[];
      expect(timeline).toContainEqual(expect.objectContaining({
        kind: "track-recording-skipped", payload: expect.objectContaining({ track: shortTrack, reason: "ended-before-recording" }),
      }));
      const sample = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", join(directory, "archive.mp4"), "-an", "-vf",
        "crop=2:2:480:270,fps=25,scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
      expect(sample.exitCode).toBe(0);
      const start = Date.parse((await event("recording-started")).at);
      const predicates = [
        (r: number, g: number, b: number) => r > 150 && g < 60 && b < 60,
        (r: number, g: number, b: number) => r < 60 && g > 150 && b < 60,
        (r: number, g: number, b: number) => r < 60 && g < 60 && b > 150,
        (r: number, g: number, b: number) => r > 150 && g > 150 && b > 150,
      ];
      for (const [index, marker] of [screen, reconnect, allowed, voted].entries()) {
        let offset = 0;
        while (offset < sample.stdout.length && !predicates[index]!(sample.stdout[offset]!, sample.stdout[offset + 1]!, sample.stdout[offset + 2]!)) offset += 3;
        expect(offset).toBeLessThan(sample.stdout.length);
        const difference = Math.abs(start + (offset / 3) * 40 - Date.parse(marker.at));
        console.info(`M13 视频对齐 ${marker.kind}: ${difference} ms`);
        expect(difference).toBeLessThanOrEqual(2000);
      }
    } finally {
      releaseShortStart.resolve();
      browser?.close();
      if (roomId) await media.endRoster(database, roomId).catch(() => undefined);
      hook.stop(true);
      media.close();
      if (roomId) await rm(join(spool!, `ck-meeting-${roomId}`), { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    }
  }), 75_000);

test.skipIf(!binary)("真实 fork：破产债权模板建簿与数字开头十六进制 sheet ID 经预设及手动映射创建名册会议（JJI-NEW-004）",
  () => withFork(async ({ root, rootSession, owner, login, adminToken, url, gateway }) => {
    await login();
    await root.query("UPDATE resource_quota_plan:max SET max_sheets = 20;").collect();
    const packs = await loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims"] });
    for (const script of packs) await root.query(script.sql).collect();
    const [templates] = await owner.query("SELECT * FROM workbook_template WHERE key = 'bankruptcy-claims';").collect() as [Array<{
      id: RecordId;
      sheet_defs: Array<{ key: string; label: string; column_defs: unknown[] }>;
    }>];
    const tpl = templates[0]!;
    const creditorDef = tpl.sheet_defs.find((item) => item.key === "creditors")!;
    // 使用数字开头 16 位 hex ID，模拟浏览器 randomKey() 产出的带尖括号 RecordId（sheet:⟨1234567890abcdef⟩）
    await owner.query(`
      BEGIN TRANSACTION;
      DEFINE TABLE IF NOT EXISTS ent_06dce16018587b25_1234567890abcdef SCHEMALESS CHANGEFEED 7d ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      CREATE workbook:⟨06dce16018587b25⟩ CONTENT { name: "星海精密破产债权台账", template: $template };
      CREATE sheet:⟨1234567890abcdef⟩ CONTENT {
        workbook: workbook:⟨06dce16018587b25⟩,
        label: $label,
        table_name: "ent_06dce16018587b25_1234567890abcdef",
        column_defs: $columnDefs,
        template_sheet_key: "creditors"
      };
      CREATE ent_06dce16018587b25_1234567890abcdef:first SET creditor_name = "华东精密", identity_number = "91320100MA01HD001A";
      COMMIT TRANSACTION;
    `, {
      template: tpl.id,
      label: creditorDef.label,
      columnDefs: creditorDef.column_defs,
    }).collect();

    const callerToken = await adminToken();
    const service = new RosterMeetingService({
      getPepper: () => pepper,
      getSession: gateway.session.bind(gateway),
      readQuota: (db) => new SurrealNativeQuotaClient(root).info(db),
      resolveWorkspace: async () => ({ dbName: database }),
    });
    const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
      service,
      origin,
      workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }),
      openCallerSession: (token, options) => createCallerSession(token, { ...options, surrealUrl: url }),
      requireUser: () => async (c, next) => {
        c.set("user", { subject: "fixture-admin", rawToken: callerToken, raw: { db: database, ac: "admin", exp: Date.now() / 1000 + 60 } });
        await next();
      },
    }));

    const sheetId = "sheet:⟨1234567890abcdef⟩";
    const presetRes = await app.request(admin, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "第一次债权人会议（预设）",
        scheduled_at: new Date(Date.now() + 60_000).toISOString(),
        sheet_id: sheetId,
        preset_key: "creditor-meeting",
      }),
    });
    expect(presetRes.status).toBe(201);
    const presetMeeting = await presetRes.json() as { id: string; display_field: string; check_field?: string };
    expect(presetMeeting.display_field).toBe("creditor_name");
    expect(presetMeeting.check_field).toBe("identity_number");

    const manualRes = await app.request(admin, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "第一次债权人会议（手动映射）",
        scheduled_at: new Date(Date.now() + 120_000).toISOString(),
        sheet_id: sheetId,
        display_field: "creditor_name",
        check_field: "identity_number",
        check_mode: "suffix4",
        check_label: "证件号码",
        admission: "waiting",
        concurrency: "replace",
      }),
    });
    expect(manualRes.status).toBe(201);

    const listRes = await app.request(admin);
    expect(listRes.status).toBe(200);
    const { meetings } = await listRes.json() as { meetings: Array<{ id: string; title: string }> };
    expect(meetings.map((m) => m.title)).toContain("第一次债权人会议（预设）");
    expect(meetings.map((m) => m.title)).toContain("第一次债权人会议（手动映射）");

    const passRes = await app.request(`${admin}/${encodeURIComponent(presetMeeting.id)}/passes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ row_ids: ["ent_06dce16018587b25_1234567890abcdef:first"] }),
    });
    expect(passRes.status).toBe(200);
    expect(await passRes.text()).toContain("华东精密");
  }), 30_000);

test.skipIf(!binary)("真实 fork：三表归档、重整分组判定、决议分类、书面发言与尾号脱敏", () => withFork(async ({
  root, rootSession, owner, member, login, url, adminToken, verifyToken, gateway,
}) => {
  await login();
  // 1. 验证 creditor_announcement 支持 resolution 分类
  const [createdAnnouncement] = await owner.query<[Array<{ id: RecordId; category: string }>]>(
    `CREATE creditor_announcement CONTENT {
      title: "第一次债权人会议决议公告",
      category: "resolution",
      case_name: "某破产重整案",
      debtor_name: "某公司",
      body_markdown: "# 决议公告\n\n双过半通过。",
      status: "published",
      published_at: time::now()
    };`,
  ).collect();
  expect(createdAnnouncement[0]?.category).toBe("resolution");

  // 2. 创建第三张逐票明细归档表（9 个高价值业务列 + 2 个系统列 = 11 物理字段）
  await root.query(`
    UPDATE resource_quota_plan:max SET max_sheets = 10;
    UPSERT bankruptcy_case:current SET case_name = "重整计票测试", procedure_type = "reorganization";
    CREATE employee_claim:publicized SET employee_name = "合成职工", total_amount = 300, publicity_status = "publicized";
    CREATE employee_claim:draft SET employee_name = "合成草稿", total_amount = 5000;
    UPDATE test_roster:first SET reorg_group_summary = "有财产担保债权 800000；普通债权 400000；劳动债权 200";
    UPDATE test_roster:second SET reorg_group_summary = { ordinary: 100000 };
  `).collect();

  const media: NonNullable<ConstructorParameters<typeof RosterMeetingService>[0]["media"]> = {
    maxSeats: 16,
    startRoster: async (actor) => ({ id: "room-078", seats: 16, expiresAt: Date.now() + 60_000, host: actor.subject }),
    endRoster: async () => {},
    hasRosterRoom: () => true,
    rosterCredentials: async () => ({ url: "wss://sfu.test", token: "sfu-token", role: "listener", leaseExpiresAt: Date.now() + 60_000 }),
    dropRoster: async () => {},
    isRosterLocked: () => false,
    rosterFocus: () => "auto",
    raiseRosterHand: async () => {},
    rosterModeration: () => ({ locked: false, focus: "auto", participants: [] }),
    moderateRoster: async () => ({ locked: false, focus: "auto", participants: [] }),
    assertRosterHost: () => {},
  };
  const service = new RosterMeetingService({
    getPepper: () => pepper,
    getSession: gateway.session.bind(gateway),
    readQuota: async (db) => new SurrealNativeQuotaClient(await rootSession(db)).info(db),
    resolveWorkspace: async () => ({ dbName: database }),
    media,
  });
  const callerToken = await adminToken();
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    service,
    origin,
    workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }),
    openCallerSession: (token, options) => createCallerSession(token, { ...options, surrealUrl: url }),
    requireUser: () => async (c, next) => {
      const rawToken = (c.req.header("authorization") ?? "").slice(7) || callerToken;
      const { payload } = await verifyToken(rawToken);
      c.set("user", { subject: payload.sub!, raw: payload, rawToken });
      await next();
    },
  }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  try {
    const authHeaders = { authorization: `Bearer ${callerToken}`, "content-type": "application/json" };
    const createRes = await app.request(admin, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "三表归档联调会",
        scheduled_at: new Date().toISOString(),
        sheet_id: "sheet:roster",
        preset_key: "entry",
      }),
    });
    expect(createRes.status).toBe(201);
    const { id: meetingId } = await createRes.json() as { id: string };
    const room = `${admin}/${encodeURIComponent(meetingId)}`;

    expect((await app.request(room + "/start", { method: "POST", headers: authHeaders })).status).toBe(201);

    // 签发凭证并核验尾号脱敏（不泄露完整 check_value "A1234"）
    const csvRes = await app.request(room + "/passes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ row_ids: ["test_roster:first"] }),
    });
    expect(csvRes.status).toBe(200);
    const csvLine = (await csvRes.text()).trim().split("\r\n")[1]!;
    const [, code, link] = csvLine.split(",");
    const pass = new URLSearchParams(new URL(link!).hash.slice(1)).get("pass")!;

    const passesRes = await app.request(room + "/passes", { headers: authHeaders });
    const { passes } = await passesRes.json() as { passes: Array<{ identityHint?: string; id: string }> };
    expect(passes[0]?.identityHint).toBe("尾号 1234");
    expect(JSON.stringify(passes)).not.toContain("A1234");
    expect(JSON.stringify(passes)).not.toContain(pass);

    // 参会人核验进入等候室，检查 waiting 列表带尾号脱敏
    const verifyRes = await app.request(pub + "/verify", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ pass, code, check: "1234" }),
    });
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toMatchObject({ voterStanding: {
      threshold: "reorganization_grouped",
      groupSummary: { ordinary: 400_000, secured: 800_000, employee: 200 },
    } });
    const cookieHeader = verifyRes.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");

    const waitingRes = await app.request(room + "/waiting", { headers: authHeaders });
    const { waiting } = await waitingRes.json() as { waiting: Array<{ id: string; generation: number; identityHint?: string }> };
    expect(waiting[0]?.identityHint).toBe("尾号 1234");

    // 管理员建立 WS 订阅，准入参会人
    const tokenRes = await app.request(room + "/stream-token", { method: "POST", headers: authHeaders });
    const { streamToken } = await tokenRes.json() as { streamToken: string };
    type AdminFrame = Awaited<ReturnType<typeof service.streamLiveState>>["frame"];
    const adminWs = websocketProbe<AdminFrame>(server.url, `${room}/stream?token=${streamToken}`, { origin });
    await adminWs.next(0);

    expect((await app.request(`${room}/passes/${encodeURIComponent(waiting[0]!.id)}/admit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ generation: waiting[0]!.generation }),
    })).status).toBe(204);

    // 参会人发送书面发言/现场提问（无需接通 WebRTC），验证 WS 实时推送到管理端
    const beforeSubmitFrames = adminWs.frames.length;
    const stmtRes = await app.request(pub + "/statements", {
      method: "POST",
      headers: { origin, cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ kind: "question", content: "请问重整方案预计清偿比例？", requestId: crypto.randomUUID() }),
    });
    expect(stmtRes.status).toBe(201);
    const stmtFrame = await adminWs.next(beforeSubmitFrames);
    expect(stmtFrame).toMatchObject({
      type: "snapshot",
      state: {
        statements: [expect.objectContaining({
          kind: "question",
          attendee_name: "=示例",
          identity_hint: "尾号 1234",
          content: "请问重整方案预计清偿比例？",
        })],
      },
    });
    expect(JSON.stringify(stmtFrame)).not.toContain("A1234");
    expect(JSON.stringify(stmtFrame)).not.toContain(pass);

    const myStatements = await (await app.request(pub + "/statements", { headers: { cookie: cookieHeader } })).json();
    expect(myStatements.statements).toHaveLength(1);
    const hostStatements = await (await app.request(room + "/statements", { headers: authHeaders })).json();
    expect(hostStatements.statements).toHaveLength(1);

    // 验证 roster_meeting_statement 只追加、不可改删，非管理员不可直读
    expect(await member.query("SELECT * FROM roster_meeting_statement;")).toEqual([[]]);
    await expect(root.query("UPDATE roster_meeting_statement SET content = '篡改';").collect()).rejects.toThrow("readonly");
    await expect(root.query("DELETE roster_meeting_statement;").collect()).rejects.toThrow("append only");

    // 先绑定三表归档配置（含权重字段），再发起表决
    const gwSession = await gateway.session(database);
    await gwSession.query("UPDATE type::record($id) SET ballot_sheet = sheet:roster;", { id: meetingId });
    expect((await app.request(room + "/archive-config", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ weightField: "weight" }),
    })).status).toBe(200);
    expect(await (await app.request(room + "/archive-config", { headers: authHeaders })).json()).toMatchObject({
      attendanceSheet: "sheet:attendance",
      voteSheet: "sheet:votes",
      ballotSheet: "sheet:ballots",
      weightField: "weight",
    });

    // 发起表决并改票一次（形成 2 条逐票记录：revision 1 is_final=false, revision 2 is_final=true）
    const pollRes = await app.request(room + "/polls", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "核查债权表",
        deadline: new Date(Date.now() + 60_000).toISOString(),
        options: [{ key: "approve", label: "赞成" }, { key: "reject", label: "反对" }],
        allowChange: true,
      }),
    });
    expect(pollRes.status).toBe(201);
    const { id: pollId } = await pollRes.json() as { id: string };
    const offline = { approveCount: 2, approveAmount: 75, nonApproveCount: 1, nonApproveAmount: 25, reference: "职代会 1 号" };
    const votingSettings = { groups: { ordinary: { totalAmount: 600_000 } }, approveKeys: { [pollId]: "approve" },
      employeeOfflineBallots: { [pollId]: offline } };
    await owner.query("UPDATE type::record($id) SET voting_settings = $settings;", { id: meetingId, settings: votingSettings }).collect();
    const votingMigration = (await loadTemplateScripts()).find(({ version }) => version === 80)!;
    await root.query(votingMigration.sql).collect();
    const integrity = (await loadTemplateScripts()).find(({ version }) => version === 83)!;
    await root.query(integrity.sql).collect();
    const archiveNames = (await loadTemplateScripts()).find(({ version }) => version === 88)!;
    await root.query(archiveNames.sql).collect();
    const archiveTally = (await loadTemplateScripts()).find(({ version }) => version === 112)!;
    await root.query(archiveTally.sql).collect();
    await gwSession.query("UPDATE type::record($id) SET voting_settings = { threshold: 'special' };", { id: meetingId });
    expect(await member.query("UPDATE type::record($id) SET voting_settings = { threshold: 'ordinary' } RETURN VALUE id;",
      { id: meetingId }).collect()).toEqual([[]]);
    expect(await gwSession.query("SELECT id FROM employee_claim; SELECT id FROM bankruptcy_case;")).toEqual([[], []]);
    expect(await (await app.request(room + "/archive-config", { headers: authHeaders })).json()).toMatchObject({ votingSettings });
    const voterSession = await app.request(pub + "/session", { headers: { cookie: cookieHeader } });
    const { voterStanding } = await voterSession.json() as { voterStanding: VoterStanding };
    expect(voterStanding).toMatchObject({ votingWeight: 7.25, groupSummary: { ordinary: 400_000, secured: 800_000, employee: 200 } });
    expect(formatVoterStandingZh(voterStanding)).not.toContain("100,000");
    expect((await app.request(`${pub}/polls/${encodeURIComponent(pollId)}/vote`, {
      method: "POST", headers: { origin, cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ option: "reject", requestId: crypto.randomUUID() }),
    })).status).toBe(200);
    expect((await app.request(`${pub}/polls/${encodeURIComponent(pollId)}/vote`, {
      method: "POST", headers: { origin, cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ option: "approve", requestId: crypto.randomUUID() }),
    })).status).toBe(200);
    const drawText = spyOn(PDFDocument.prototype, "text");
    try {
      const pdf = await app.request(`${pub}/polls/${encodeURIComponent(pollId)}/receipt.pdf`, { headers: { cookie: cookieHeader } });
      expect(pdf.status).toBe(200);
      expect(new TextDecoder().decode((await pdf.bytes()).subarray(0, 5))).toBe("%PDF-");
      expect(drawText.mock.calls.map(([line]) => line)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^回执编号：VOT-/u), `表决模式与本户表决权口径：${formatVoterStandingZh(voterStanding)}`,
      ]));
      drawText.mockClear();
      const english = await app.request(`${pub}/polls/${encodeURIComponent(pollId)}/receipt.pdf?lang=en`, { headers: { cookie: cookieHeader } });
      expect(english.status).toBe(200);
      expect(english.headers.get("content-language")).toBe("en-US");
      expect(new TextDecoder().decode((await english.bytes()).subarray(0, 5))).toBe("%PDF-");
      expect(drawText.mock.calls.map(([line]) => line)).toEqual(expect.arrayContaining([
        "Personal meeting ballot receipt", expect.stringMatching(/^Receipt number: VOT-/u),
        expect.stringContaining("Secured creditors: 800,000"),
      ]));
    } finally { drawText.mockRestore(); }
    const hostVotes = await (await app.request(room + "/polls", { headers: authHeaders })).json();
    expect(hostVotes).toMatchObject({ polls: [{ ballots: [{ subject: "test_roster:first", option: "approve" }] }] });

    // 闭会时若归档命中配额上限，不阻塞结束会议（返回 204）；提升配额后重试归档写入三表
    await root.query(`DEFINE QUOTA ON DATABASE ${database}
      RULE ballot_cap FOR RECORD MATCH EXACT mtg_arch_test_ballots LIMIT 1;`).collect();
    expect((await app.request(room + "/end", { method: "POST", headers: authHeaders })).status).toBe(204);
    const closedLive = await (await app.request(room + "/live-state", { headers: authHeaders })).json();
    expect(closedLive.status).toBe("closed");
    const closedVerify = await app.request(pub + "/verify", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ pass, code, check: "1234" }),
    });
    expect(closedVerify.status).toBe(410);
    expect(await closedVerify.json()).toMatchObject({
      error: { code: "meeting_closed", message: "本场债权人会议已结束，请使用最新场次参会链接" },
    });

    const retryQuotaFail = await app.request(room + "/archive", { method: "POST", headers: authHeaders });
    expect(retryQuotaFail.status).toBe(409);

    await root.query(`DEFINE QUOTA OVERWRITE ON DATABASE ${database} EXPECT GENERATION 1
      RULE ballot_cap FOR RECORD MATCH EXACT mtg_arch_test_ballots LIMIT 20;`).collect();
    const archiveOk = await app.request(room + "/archive", { method: "POST", headers: authHeaders });
    expect(archiveOk.status).toBe(200);
    expect(await archiveOk.json()).toEqual({
      attendanceSheet: "sheet:attendance",
      voteSheet: "sheet:votes",
      ballotSheet: "sheet:ballots",
    });

    // 幂等重跑归档不重复写行
    expect((await app.request(room + "/archive", { method: "POST", headers: authHeaders })).status).toBe(200);
    const bareMeetingId = meetingId.replace(/^([^:]+):⟨(.+)⟩$/u, "$1:$2");
    const [voteRows] = await root.query<[Array<{ option: string; ballots: string; legal_result?: string }>]>(
      "SELECT option, ballots, legal_result FROM ent_test_votes WHERE meeting_id IN [$meeting, $bareMeeting] ORDER BY option;",
      { meeting: meetingId, bareMeeting: bareMeetingId },
    ).collect();
    expect(voteRows).toHaveLength(2);
    const [approved, rejected] = voteRows;
    expect(approved?.option).toBe("approve");
    expect(rejected?.legal_result).toBeUndefined();
    expect(JSON.parse(approved?.legal_result ?? "null")).toMatchObject({
      threshold: "reorganization_grouped",
      employeeOfflineBallot: offline,
      reorganizationGroups: {
        status: "all_passed",
        groups: [
          { key: "secured", totalAttendees: 1, approveAmount: 800_000 },
          { key: "employee", totalAttendees: 4, approveCount: 3, approveAmount: 275, totalAmount: 300, status: "passed" },
          { key: "ordinary", totalAttendees: 1, totalMembers: 2, approveAmount: 400_000, totalAmount: 600_000 },
        ],
      },
    });
    expect(JSON.parse(approved?.ballots ?? "null")).toMatchObject([
      { subject: "test_roster:first", reorgGroups: { secured: 800_000, employee: 200, ordinary: 400_000 } },
    ]);
    const [ballotRows] = await root.query<[Array<{
      meeting_id: string; poll_id: string; poll_title: string; attendee_name: string;
      identity_hint: string; option_label: string; weight: number; voted_at: unknown; is_final: boolean;
    }>]>(
      "SELECT * FROM mtg_arch_test_ballots WHERE meeting_id IN [$meeting, $bareMeeting] ORDER BY is_final;",
      { meeting: meetingId, bareMeeting: bareMeetingId },
    ).collect();
    expect(ballotRows).toHaveLength(2);
    const stripAngles = (id: string) => id.replace(/[⟨⟩]/gu, "");
    expect(ballotRows.map((row) => ({ ...row, meeting_id: stripAngles(row.meeting_id) }))).toEqual([
      expect.objectContaining({
        meeting_id: stripAngles(meetingId),
        poll_id: pollId,
        poll_title: "核查债权表",
        attendee_name: "=示例",
        identity_hint: "尾号 1234",
        option_label: "反对",
        weight: 7.25,
        is_final: false,
      }),
      expect.objectContaining({
        meeting_id: stripAngles(meetingId),
        poll_id: pollId,
        poll_title: "核查债权表",
        attendee_name: "=示例",
        identity_hint: "尾号 1234",
        option_label: "赞成",
        weight: 7.25,
        is_final: true,
      }),
    ]);

    const readPersonalPolls = async () => {
      const response = await app.request(pub + "/polls", { headers: { cookie: cookieHeader } });
      expect(response.status).toBe(200);
      return response.json();
    };
    const recorded = await readPersonalPolls();
    const receiptNo = recorded.polls[0].ballot.receiptNo;
    expect(recorded.polls).toEqual([expect.objectContaining({
      ballot: expect.objectContaining({ archivedCounted: true, receiptNo }),
    })]);

    await owner.query("UPDATE type::record($id) SET voting_settings = { threshold: 'ordinary' };", { id: meetingId }).collect();
    await root.query("UPDATE test_roster:first SET weight = 0dec;").collect();
    expect((await app.request(room + "/archive", { method: "POST", headers: authHeaders })).status).toBe(200);
    // 重新生成沿用首次归档的规则和权重，统计行和本人计票状态不变。
    expect((await root.query("SELECT option, ballots, legal_result FROM ent_test_votes WHERE meeting_id IN [$meeting, $bareMeeting] ORDER BY option;",
      { meeting: meetingId, bareMeeting: bareMeetingId }).collect())[0]).toEqual(voteRows);
    expect((await readPersonalPolls()).polls[0].ballot.archivedCounted).toBe(true);
    // 归档表标记为未计入时，回执如实显示。
    await root.query(`FOR $row IN (SELECT id, ballots FROM ent_test_votes WHERE option = 'approve') {
      UPDATE $row.id SET ballots = string::replace($row.ballots, '"reorgGroups":{', '"votingStatus":{"counted":false},"reorgGroups":{'); };`).collect();

    const closedPolls = await readPersonalPolls();
    expect(closedPolls.polls).toEqual([expect.objectContaining({
      ballot: expect.objectContaining({ archivedCounted: false, receiptNo }),
    })]);
    expect(JSON.stringify(closedPolls)).not.toContain("test_roster:");
    expect((await app.request(`${pub}/polls/${encodeURIComponent(pollId)}/receipt.pdf?lang=en`)).status).toBe(401);
    const rereadText = spyOn(PDFDocument.prototype, "text");
    try {
      for (const [language, explanation] of [
        ["zh", "工作区归档表目前标记为未计入有效票"],
        ["en", "The workspace archive table currently marks this ballot as excluded"],
      ] as const) {
        rereadText.mockClear();
        const pdf = await app.request(`${pub}/polls/${encodeURIComponent(pollId)}/receipt.pdf?lang=${language}`, {
          headers: { cookie: cookieHeader },
        });
        expect(pdf.status).toBe(200);
        const text = rereadText.mock.calls.map(([value]) => String(value)).join("\n");
        expect(text).toContain(receiptNo);
        expect(text).toContain(explanation);
        expect(text).toContain("400");
      }
    } finally { rereadText.mockRestore(); }
  } finally {
    server.stop(true);
  }
}, (root) => root.query(`
    UPDATE resource_quota_plan:max SET max_sheets = 10;
    DEFINE TABLE mtg_arch_test_ballots SCHEMALESS;
    CREATE sheet:ballots SET workbook = workbook:roster, label = "《会议逐票明细》", table_name = "mtg_arch_test_ballots",
      column_defs = [
        { key: "meeting_id", field_type: "text" },
        { key: "poll_id", field_type: "text" },
        { key: "poll_title", field_type: "text" },
        { key: "attendee_name", field_type: "text" },
        { key: "identity_hint", field_type: "text" },
        { key: "option_label", field_type: "text" },
        { key: "weight", field_type: "decimal" },
        { key: "voted_at", field_type: "date" },
        { key: "is_final", field_type: "checkbox" }
      ];
`).collect()), 30_000);

// The production fork is pinned by withFork. All identities/rows, media and
// recordings below are isolated fixtures; no provider or company endpoint.
test.skipIf(!binary).each(["paid", "trial", "refund", "chargeback", "automatic", "start-failure", "restored", "legacy-closed"] as const)(
  "真实 fork：名册会议可信开始、期限和持久收尾（%s）", (mode) => withFork(async ({ root, rootSession, owner, member, gateway, login, url, adminToken, verifyToken }) => {
    const { RosterSettlementStore } = await import("./roster-settlement");
    const system = await rootSession("_system");
    for (const file of ["065-hosted-commercial-product-plans.surql", "105-roster-meeting-settlement.surql", "108-roster-ballot-basis.surql"]) {
      await system.query(await readFile(new URL(`../../../shared/sql/system/${file}`, import.meta.url), "utf8")).collect();
    }
    await system.query(`CREATE billing_account:settlement SET account_key='settlement-fixture', name='Fixture', kind='team', status='active';
      CREATE quota_subscription:settlement SET billing_account=billing_account:settlement, source=$source, status=$status,
        revision=1, correlation_id='fixture', trial_start=$trialStart, trial_end=$trialEnd;
      CREATE quota_subscription_item:settlement SET workspace=workspace:fixture, subscription=quota_subscription:settlement,
        status='active', plan_revision=quota_plan_revision:max_v4, product_plan_revision=$plan,
        effective_from=time::now()-3d, effective_until=time::now()+1h, revision=1, correlation_id='fixture';`, {
      source: mode === "trial" ? "manual" : "contract", status: mode === "trial" ? "trialing" : "active",
      trialStart: mode === "trial" ? new DateTime(new Date(Date.now()-3*86400000)) : undefined,
      trialEnd: mode === "trial" ? new DateTime(new Date(Date.now()+3600000)) : undefined,
      plan: mode === "trial" ? undefined : new RecordId("product_plan_revision", "hosted_team_v1"),
    }).collect();
    const project = () => system.query(`BEGIN; ${workspaceWriteStateProjectionSql("workspace:fixture")} COMMIT;`).collect();
    await project();
    await login();
    const store = new RosterSettlementStore(async (sql, vars) => {
      const session = await root.forkSession();
      try { await session.use({ namespace: "main", database: "_system" }); return await session.query(sql, vars).collect(); }
      finally { await session.closeSession(); }
    });
    const objects = new Map<string, Uint8Array>();
    const vault = new EvidenceVault({
      async read(key) { return objects.get(key) ?? null; },
      async create(key, bytes) { if (objects.has(key)) return false; objects.set(key, bytes); return true; },
      async list(prefix) { return [...objects.keys()].filter(key => key.startsWith(prefix + "/")).map(key => key.slice(prefix.length + 1)); },
    }, deriveEvidenceWorkspaceKey(crypto.getRandomValues(new Uint8Array(32))));
    const query = gateway.session.bind(gateway);
    const evidence = new MeetingEvidenceArchive(vault, "fixture", 60, query);
    const media = new PrivateMeetingSfu({ privateUrl: "http://127.0.0.1:9", signalUrl: "https://meeting.test", key: "fixture", secret: crypto.randomUUID(), maxSeats: 10 }, {
      createRoom: async ({ name }) => new Room({ name }), listRooms: async () => [], deleteRoom: async () => {},
      removeParticipant: async () => {}, updateParticipant: async () => new ParticipantInfo(),
    }, Date.now, async () => {});
    let permitFinalize!: () => void;
    const readyToFinalize = new Promise<void>(resolve => { permitFinalize = resolve; });
    let service: RosterMeetingService;
    let workerFailedOnce = false;
    const makeJobs = () => evidence.finalization(async job => {
      await readyToFinalize;
      if (!workerFailedOnce) { workerFailedOnce = true; throw Error("fixture interrupted worker before finalization"); }
      await service.finalizeEvidence(job);
    });
    let jobs = makeJobs();
    const alerts: unknown[] = [];
    let recordingFailure = false;
    const writable = async () => {
      if (await isWorkspaceReadOnly(database, system)) throw new (await import("../http-error")).HttpError(409, "workspace-read-only", "Read only");
    };
    const createService = (legacy = false) => new RosterMeetingService({ getPepper: () => pepper, getSession: query,
      resolveWorkspace: async () => ({ dbName: database }), media, evidence, evidenceJobs: jobs,
      recording: { async ready() {}, async collect() {
        if (mode === "paid" && !recordingFailure) { recordingFailure = true; throw new Error("fixture recording temporarily unavailable"); }
        return { files: new Map([["sample.mp4", Buffer.from("Synthetic recording")]]), skipped: [] };
      } },
      settlement: legacy ? undefined : store, assertWorkspaceWritable: writable, readQuota: db => new SurrealNativeQuotaClient(root).info(db),
      companyAlert: async alert => { alerts.push(alert); }, requireEvidence: true });
    service = createService(mode === "legacy-closed");
    const makeApp = (roster: RosterMeetingService) => new Hono().onError(handleError).route("/", createMeetingRosterRoutes({ service: roster,
      evidence, origin, assertWorkspaceWritable: writable,
      workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }),
      openCallerSession: (token, options) => createCallerSession(token, { ...options, surrealUrl: url }),
      requireUser: () => async (c, next) => { const rawToken = (c.req.header("authorization") ?? "").slice(7);
        const { payload } = await verifyToken(rawToken); c.set("user", { subject: payload.sub!, raw: payload, rawToken }); await next(); },
    }));
    const app = makeApp(service).route("/", createMeetingSfuRoutes({ service: media,
      config: { NODE_ENV: "test", MEETING_SFU_PRIVATE_URL: "http://127.0.0.1:9", MEETING_SFU_SIGNAL_URL: "https://meeting.test", MEETING_SFU_KEY: "fixture", MEETING_SFU_SECRET: "synthetic", MEETING_SFU_MAX_SEATS: 10 },
      assertWorkspaceWritable: writable, existingRosterCredential: (actor, room) => service.existingHostCredential(actor, room),
      workspaceScope: createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }), checkTokenActivity: async () => true,
      requireUser: () => async (c, next) => { const rawToken = (c.req.header("authorization") ?? "").slice(7);
        const { payload } = await verifyToken(rawToken); c.set("user", { subject: payload.sub!, raw: payload, rawToken }); await next(); },
    }));
    const authHeaders = { authorization: `Bearer ${await adminToken()}`, "content-type": "application/json" };
    const request = (path: string, method = "POST", body?: unknown) => app.request(path, { method, headers: authHeaders,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const input = { title: "Fixture meeting", scheduled_at: new Date().toISOString(), sheet_id: "sheet:roster", display_field: "name", admission: "direct" };
    try {
      const created = await request(admin, "POST", input);
      expect(created.status).toBe(201);
      const meeting = (await created.json() as { id: string }).id;
      const path = `${admin}/${encodeURIComponent(meeting)}`;
      // Fixture-only setup of legitimate prebound archive targets.
      await root.query(`UPDATE type::record($meeting) SET attendance_sheet=sheet:attendance, vote_sheet=sheet:votes;`, { meeting }).collect();
      if (mode === "start-failure") {
        const fault = spyOn(store, "confirmStart").mockRejectedValueOnce(new Error("fixture control-plane start receipt failed"));
        const failed = await request(path + "/start");
        fault.mockRestore();
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({ error: { code: "meeting-settlement-unavailable" } });
        const receipt = await store.lookup(database, meeting);
        expect(receipt?.started_at).toBeUndefined();
        expect(receipt?.start_token).toBeUndefined();
        const [state] = await root.query<[ { room_id: string } ]>("SELECT room_id FROM ONLY type::record($meeting);", { meeting }).collect();
        expect(media.hasRosterRoom(database, state.room_id)).toBeFalse();
        expect(alerts).toHaveLength(1);
        // The failed room was actually retired; a fresh explicit start can
        // obtain a new protected receipt without duplicating the failed room.
        const retried = await request(path + "/start");
        expect(retried.status).toBe(201);
        const retryRoom = (await retried.json() as { id: string }).id;
        expect(retryRoom).not.toBe(state.room_id);
        const retryProof = await store.lookup(database, meeting);
        expect(retryProof?.started_at).toBeDefined();
        expect(retryProof?.room).toBe(retryRoom);
        expect(media.hasRosterRoom(database, retryRoom)).toBeTrue();
        expect(alerts).toHaveLength(1);
        return;
      }
      const started = await request(path + "/start");
      expect(started.status).toBe(201);
      const room = (await started.json() as { id: string }).id;
      const proof = await store.lookup(database, meeting);
      if (mode === "legacy-closed") {
        expect(proof).toBeUndefined();
        expect((await request(path + "/end")).status).toBe(204);
        permitFinalize(); await jobs.resume(); await jobs.resume();
        const original = await evidence.status(database, meeting);
        service = createService();
        const updated = makeApp(service);
        const closeAgain = () => updated.request(path + "/end", { method: "POST", headers: authHeaders });
        expect((await closeAgain()).status).toBe(204);
        expect(await store.lookup(database, meeting)).toBeUndefined();
        // A historical missing business projection must not claim complete or
        // produce another recording; the existing seal stays unchanged.
        await root.query("UPDATE type::record($meeting) SET archived_at=NONE;", { meeting }).collect();
        expect((await closeAgain()).status).toBe(202);
        const repair = await store.lookup(database, meeting);
        expect(repair?.closed_at).toBeDefined();
        expect(await jobs.isFinished({ kind: "roster", workspace: database, meeting })).toBeTrue();
        expect((await store.due()).some(row => row.meeting === meeting)).toBeTrue();
        await service.scanSettlement();
        const repaired = await store.lookup(database, meeting);
        expect(repaired?.completed_at).toBeDefined();
        expect(repaired?.archived_at).toBeDefined();
        expect((await closeAgain()).status).toBe(204);
        expect((await evidence.status(database, meeting)).root).toBe(original.root);
        expect((await evidence.events(database, meeting)).filter(event => event.kind === "recording-ended")).toHaveLength(1);
        return;
      }
      expect(proof?.started_at).toBeDefined();
      expect(proof?.room).toBe(room);
      const hostActor = { workspace: database, subject: "fixture-admin", name: "Fixture host", expiresAt: Date.now()+60_000, workspaceAdmin: true };
      if (mode === "paid" || mode === "automatic") {
        await system.query("CREATE user_workspace_index:coadmin SET subject='fixture-coadmin',db_name=$db,workspace=workspace:fixture,role='admin';", { db: database }).collect();
        await root.query("CREATE user:coadmin SET email='coadmin@example.test',subject='fixture-coadmin',kind='human',is_admin=true;").collect();
        expect(await createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" }).hasCurrentAdminScope({ subject: "fixture-coadmin", dbName: database })).toBeTrue();
        const hostToken = await media.credentials(hostActor, room, true);
        const hostIdentity = decodeJwt(hostToken.token).sub!;
        await media.observeRecording(WebhookEvent.fromJson({ event: "participant_joined", room: { name: `ck-meeting-${room}` },
          participant: { identity: hostIdentity, sid: "fixture-host" }, createdAt: String(Math.floor(Date.now()/1000)) }));
        const events = await evidence.events(database, meeting);
        expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "participant_joined", payload: expect.objectContaining({ subject: "fixture-admin", role: "host", room }) })]));
        const lease = await media.authorizeSignal(hostToken.token);
        expect(typeof lease).toBe("object");
        const detach = media.attachSignal(lease as import("./sfu").SignalLease, () => {});
        expect(detach).toBeDefined(); detach?.();
        if (mode === "paid") {
          await system.query("CREATE user_workspace_index:collab SET subject='fixture-collab',db_name=$db,workspace=workspace:fixture,role='participant';", { db: database }).collect();
          await root.query("CREATE user:collab SET email='collab@example.test',subject='fixture-collab',kind='human',is_admin=false;").collect();
          await media.invite(hostActor, room, "fixture-collab", "cohost");
          const cohost = await media.credentials({ ...hostActor, workspaceAdmin: false, subject: "fixture-collab" }, room, true);
          await media.observeRecording(WebhookEvent.fromJson({ event: "participant_joined", room: { name: `ck-meeting-${room}` },
            participant: { identity: decodeJwt(cohost.token).sub!, sid: "fixture-collab" }, createdAt: String(Math.floor(Date.now()/1000)) }));
          const cohostLease = await media.authorizeSignal(cohost.token);
          expect(typeof cohostLease).toBe("object");
          media.attachSignal(cohostLease as import("./sfu").SignalLease, () => {})?.();
        }
      }
      let activeCookie: { raw: string; meetingId: string } | undefined;
      let unusedCookie: { raw: string; meetingId: string } | undefined;
      let participantId: string | undefined;
      if (mode === "paid") {
        // A genuinely existing unrelated worksheet with compatible fields is
        // deliberately not a binding of this meeting.
        await root.query(`UPDATE resource_quota_plan:max SET max_sheets=20;
          LET $columns = SELECT VALUE column_defs FROM ONLY sheet:attendance;
          CREATE sheet:unrelated SET workbook=workbook:roster,label='Unbound fixture',table_name='ent_unrelated',column_defs=$columns;`).collect();
        const invitations = await service.issue(database, slug, meeting, ["test_roster:first", "test_roster:second"], "fixture-admin");
        const first = await service.verify({ pass: invitations[0]!.pass, code: invitations[0]!.code }, "fixture-a");
        const second = await service.verify({ pass: invitations[1]!.pass, code: invitations[1]!.code }, "fixture-b");
        activeCookie = { raw: first.cookie, meetingId: meeting };
        unusedCookie = { raw: second.cookie, meetingId: meeting };
        const credentials = await service.credentials(activeCookie, true);
        participantId = decodeJwt(credentials.token).sub!;
        expect(media.observeLiveKitPresence(WebhookEvent.fromJson({ event: "participant_joined", room: { name: `ck-meeting-${room}` },
          participant: { identity: participantId, sid: "fixture-presence" }, createdAt: String(Math.floor(Date.now()/1000)) }))).toBe(room);
        expect(await media.flushRosterEvents(room, 5000)).toBeTrue();
        expect((await system.query("SELECT generation FROM roster_meeting_settlement_attendee;").collect())[0]).toHaveLength(1);
        // Ordinary customer identities have no control-plane access.
        for (const caller of [owner, member]) {
          await expect(caller.query(`USE DB _system; UPDATE $receipt SET started_at=time::now();`, { receipt: proof!.id }).collect()).rejects.toThrow();
          await caller.use({ namespace: "main", database });
        }
        expect(String((await store.lookup(database, meeting))!.started_at)).toBe(String(proof!.started_at));
      }
      if (mode === "refund" || mode === "chargeback") {
        await system.query(`UPDATE quota_subscription_item:settlement SET status='ended', ended_reason=$reason, effective_until=time::now();`, { reason: mode }).collect();
      } else if (mode === "automatic") {
        // Protected historical fixture of elapsed time, not a wall-clock 24h wait.
        await system.query(`UPDATE $receipt SET started_at=time::now()-26h, next_check_at=time::now()-1s;
          UPDATE quota_subscription_item:settlement SET effective_until=time::now()-25h;`, { receipt: proof!.id }).collect();
      } else {
        const setEnd = mode === "trial" ? "UPDATE quota_subscription:settlement SET trial_end=time::now()+3s;" : "UPDATE quota_subscription_item:settlement SET effective_until=time::now()+3s;";
        await system.query(setEnd).collect();
      }
      await project();
      if (mode === "paid" || mode === "trial" || mode === "restored") await Bun.sleep(3300);
      expect(await isWorkspaceReadOnly(database, system)).toBeTrue();
      expect((await request(admin, "POST", input)).status).toBe(409);
      expect((await request(admin + "/roster_meeting:legacy/start")).status).toBe(409);
      expect((await request(admin + "/roster_meeting:legacy/end")).status).toBe(409);
      await system.query(`DEFINE DATABASE ws_other; CREATE workspace:other SET db_name='ws_other',slug='other-fixture',name='Other fixture',owner_subject='other-owner',status='active';`).collect();
      expect((await request(path.replace("/fixture/", "/other-fixture/") + "/end")).status).toBe(403);
      expect((await request(path + "/polls", "POST", { title: "new poll" })).status).toBe(409);
      if (mode === "paid" || mode === "automatic") {
        const credentialsPath = `/api/meeting/sfu/rooms/${room}/credentials`;
        const renewable = await request(credentialsPath, "POST", { consent: true });
        expect(renewable.status).toBe(mode === "paid" ? 200 : 409);
        const other = await app.request(credentialsPath, { method: "POST", headers: { ...authHeaders, authorization: `Bearer ${await adminToken("fixture-coadmin")}` }, body: JSON.stringify({ consent: true }) });
        expect(other.status).toBe(409);
        if (mode === "paid") {
          const collaborator = await app.request(credentialsPath, { method: "POST", headers: { ...authHeaders, authorization: `Bearer ${await adminToken("fixture-collab", "participant")}` }, body: JSON.stringify({ consent: true }) });
          expect(collaborator.status).toBe(200);
          expect(await collaborator.json()).toMatchObject({ role: "cohost" });
        } else {
          expect(await store.grace(database, meeting, room, undefined, new DateTime(new Date(Date.now()-26*3600000)))).toBeFalse();
        }
      }
      if (activeCookie && unusedCookie && participantId) {
        expect(await service.credentials(activeCookie, true)).toMatchObject({ token: expect.any(String) });
        await expect(service.credentials(unusedCookie, true)).rejects.toMatchObject({ code: "workspace-read-only" });
        media.observeLiveKitPresence(WebhookEvent.fromJson({ event: "participant_left", room: { name: `ck-meeting-${room}` },
          participant: { identity: participantId, sid: "fixture-presence" }, createdAt: String(Math.floor(Date.now()/1000)) }));
        expect(await media.flushRosterEvents(room, 5000)).toBeTrue();
      }
      if (mode === "refund" || mode === "chargeback") {
        expect((await request(path + "/end")).status).toBe(409);
        await service.scanSettlement();
        expect(await evidence.hasRoot(database, meeting)).toBeFalse();
        expect((await store.lookup(database, meeting))?.closed_at).toBeUndefined();
        expect((await root.query("SELECT VALUE status FROM ONLY type::record($meeting);", { meeting }).collect())[0]).toBe("open");
        return;
      }
      if (mode === "restored") {
        await system.query("UPDATE quota_subscription_item:settlement SET effective_until=time::now()+1h;").collect();
        await project(); expect(await isWorkspaceReadOnly(database, system)).toBeFalse();
      }
      if (mode === "paid") {
        const { env, overrideEnv } = await import("../env");
        const previous = { EXPIRED_WORKSPACE_VIEWER: env.EXPIRED_WORKSPACE_VIEWER,
          EXPIRED_WORKSPACE_VIEWER_SLUGS: env.EXPIRED_WORKSPACE_VIEWER_SLUGS, DEPLOYMENT_MODE: env.DEPLOYMENT_MODE };
        overrideEnv({ EXPIRED_WORKSPACE_VIEWER: "on", EXPIRED_WORKSPACE_VIEWER_SLUGS: slug, DEPLOYMENT_MODE: "saas" });
        try {
          const scope = createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" });
          await system.query(`CREATE resource_entitlement:fixture SET workspace=workspace:fixture, revision=1, source_type='retention',
            plan_revision=quota_plan_revision:max_v4,service_mode='retention',rules=[],source_digest='fixture',
            effective_at=time::now(),correlation_id='fixture';
            UPDATE workspace_quota_runtime:fixture SET service_mode = 'retention';`).collect();
          expect(await scope.resolveRenewalScope({ subject: "fixture-admin", dbName: database })).toMatchObject({
            kind: "active", scope: { db: database, ac: "admin", workspaceReadOnly: true },
          });
          authHeaders.authorization = `Bearer ${await adminToken("fixture-admin", "admin", "Viewer")}`;
          expect((await request(admin, "POST", input)).status).toBe(403);
          const viewerEnd = await request(path + "/end");
          expect(viewerEnd.status).toBe(202);
          expect((await request(path + "/live-state", "GET")).status).toBe(200);
        } finally {
          overrideEnv(previous);
          await system.query(`CREATE resource_entitlement:fixture_resumed SET workspace=workspace:fixture, revision=2, source_type='contract',
            plan_revision=quota_plan_revision:max_v4,service_mode='standard',rules=[],source_digest='fixture',
            effective_at=time::now(),correlation_id='fixture';
            UPDATE workspace:fixture SET desired_entitlement=resource_entitlement:fixture_resumed,applied_entitlement=resource_entitlement:fixture_resumed;
            UPDATE workspace_quota_runtime:fixture SET service_mode = 'standard';`).collect();
        }
      }
      if (mode === "automatic") {
        expect((await request(path + "/end")).status).toBe(409);
        // Exercise the production patrol entry point, not just a manual tick.
        // 发布重叠期两个后端同时巡检：同一场会议只产生一份关闭凭证与封存任务。
        const stops = [service, createService()].map(entry => entry.startSettlementPatrol());
        for (const stop of stops) {
          expect(stop).toBeDefined();
          await stop?.();
        }
      } else {
        const peer = makeApp(createService());
        const requests = await Promise.all([request(path + "/end"), peer.request(path + "/end", { method: "POST", headers: authHeaders })]);
        expect(requests.map(r => r.status)).toEqual([202, 202]);
      }
      const accepted = await store.lookup(database, meeting);
      expect(accepted?.closed_at).toBeDefined();
      expect((await (await request(path + "/live-state", "GET")).json()) as object).toMatchObject({ settlement_pending: true });
      expect(await evidence.hasRoot(database, meeting)).toBeFalse();
      if (mode === "paid") {
        const lease = await store.claim(accepted!);
        expect(lease).toBeDefined();
        await store.closeMeeting(accepted!, lease!);
        await expect(store.archive(accepted!, lease!, { mode: "write", meeting: TextCodec.parseRecordId(meeting),
          attendance: { id: new RecordId("sheet", "unrelated"), table: "ent_unrelated" },
          vote: { id: new RecordId("sheet", "votes"), table: "ent_test_votes" }, entries: [] }))
          .rejects.toMatchObject({ status: 409 });
        expect(await root.query("SELECT VALUE value FROM ent_unrelated;").collect()).toEqual([["fixture"]]);
        await store.fail(accepted!, lease!);
      }
      permitFinalize();
      await jobs.resume();
      expect(workerFailedOnce).toBeTrue();
      // New service resumes the existing durable job, not a new close intent.
      jobs = makeJobs(); service = createService();
      await jobs.resume();
      if (mode === "paid") {
        expect(recordingFailure).toBeTrue();
        expect((await store.lookup(database, meeting))?.completed_at).toBeUndefined();
        expect(alerts).toHaveLength(1);
        jobs = makeJobs(); service = createService();
        await jobs.resume();
      }
      const done = await store.lookup(database, meeting);
      expect(done?.completed_at).toBeDefined();
      expect(String(done?.closed_at)).toBe(String(accepted?.closed_at));
      expect(await evidence.hasRoot(database, meeting)).toBeTrue();
      expect(await evidence.status(database, meeting)).toMatchObject({ root: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect((await evidence.events(database, meeting)).filter(event => event.kind === "recording-ended")).toHaveLength(1);
      expect(await root.query(`SELECT status, archived_at, settlement_pending FROM ONLY type::record($meeting);`, { meeting }).collect())
        .toEqual([expect.objectContaining({ status: "closed", archived_at: expect.anything(), settlement_pending: false })]);
      expect((await root.query("SELECT VALUE id FROM ent_test_attendance WHERE type::record(meeting_id)=type::record($meeting);", { meeting }).collect())[0]).toHaveLength(3);
      expect((await request(path + "/end")).status).toBe(204);
      // Renewal restores ordinary service for a different meeting, never reopens this one.
      if (mode === "trial") await system.query("UPDATE quota_subscription:settlement SET trial_end=time::now()+1h;").collect();
      else await system.query("UPDATE quota_subscription_item:settlement SET effective_until=time::now()+1h;").collect();
      await project();
      if (mode === "paid") {
        const restored = await createWorkspaceScopeModule({ getDbSession: rootSession, namespace: "main" })
          .resolveRenewalScope({ subject: "fixture-admin", dbName: database });
        expect(restored).toMatchObject({ kind: "active", scope: { db: database, ac: "admin" } });
        authHeaders.authorization = `Bearer ${await adminToken()}`;
      }
      expect((await request(admin, "POST", input)).status).toBe(201);
      expect((await request(path + "/start")).status).toBe(409);
      expect(alerts).toHaveLength(mode === "paid" ? 1 : 0);
    } finally { permitFinalize(); await jobs.resume(); media.close(); }
  }), 30_000,
);

/** 到期续投夹具：真实迁移、真实权限和真实网关，媒体与录制为合成物。 */
async function withBallotFixture(fork: ForkFixture, run: (fixture: Awaited<ReturnType<typeof ballotFixture>>) => Promise<void>) {
  const fixture = await ballotFixture(fork);
  try { await run(fixture); } finally { fixture.media.close(); }
}

async function ballotFixture({ root, rootSession, gateway }: ForkFixture) {
  const { RosterSettlementStore } = await import("./roster-settlement");
  const { HttpError } = await import("../http-error");
  const system = await rootSession("_system");
  for (const file of ["054-hosted-workspace-retention.surql", "065-hosted-commercial-product-plans.surql", "105-roster-meeting-settlement.surql", "106-roster-ballot-snapshot.surql",
    "107-roster-ballot-alert.surql", "108-roster-ballot-basis.surql", "109-workspace-upgrade-hold.surql"]) {
    await system.query(await readFile(new URL(`../../../shared/sql/system/${file}`, import.meta.url), "utf8")).collect();
  }
  await system.query(`CREATE quota_subscription:ballot SET billing_account=billing_account:ballot, source='contract', status='active',
      revision=1, correlation_id='fixture';
    CREATE quota_subscription_item:ballot SET workspace=workspace:fixture, subscription=quota_subscription:ballot, status='active',
      plan_revision=quota_plan_revision:max_v4, product_plan_revision=product_plan_revision:hosted_team_v1,
      effective_from=time::now()-3d, effective_until=time::now()+1h, revision=1, correlation_id='fixture';`).collect();
  const project = () => system.query(`BEGIN; ${workspaceWriteStateProjectionSql("workspace:fixture")} COMMIT;`).collect();
  await project();
  const setUntil = async (until: string) => {
    await system.query(`UPDATE quota_subscription_item:ballot SET effective_until = ${until};`).collect();
    await project();
  };
  const store = new RosterSettlementStore(async (sql, vars) => {
    const session = await root.forkSession();
    try { await session.use({ namespace: "main", database: "_system" }); return await session.query(sql, vars).collect(); }
    finally { await session.closeSession(); }
  });
  const objects = new Map<string, Uint8Array>();
  const vault = new EvidenceVault({
    async read(key) { return objects.get(key) ?? null; },
    async create(key, bytes) { if (objects.has(key)) return false; objects.set(key, bytes); return true; },
    async remove(key) { objects.delete(key); },
    async list(prefix) { return [...objects.keys()].filter(key => key.startsWith(prefix + "/")).map(key => key.slice(prefix.length + 1)); },
  }, deriveEvidenceWorkspaceKey(crypto.getRandomValues(new Uint8Array(32))));
  const query = gateway.session.bind(gateway);
  const evidence = new MeetingEvidenceArchive(vault, "fixture", 60, query, Date.now, undefined, (workspace) => workspaceHeld(workspace, system), async () => {});
  const media = new PrivateMeetingSfu({ privateUrl: "http://127.0.0.1:9", signalUrl: "https://meeting.test", key: "fixture", secret: crypto.randomUUID(), maxSeats: 60 }, {
    createRoom: async ({ name }) => new Room({ name }), listRooms: async () => [], deleteRoom: async () => {},
    removeParticipant: async () => {}, updateParticipant: async () => new ParticipantInfo(),
  }, Date.now, async () => {});
  let service: RosterMeetingService;
  const jobs = evidence.finalization(job => service.finalizeEvidence(job));
  service = new RosterMeetingService({ getPepper: () => pepper, getSession: query, resolveWorkspace: async () => ({ dbName: database }),
    media, evidence, evidenceJobs: jobs, settlement: store, readQuota: db => new SurrealNativeQuotaClient(root).info(db),
    recording: { async ready() {}, async collect() { return { files: new Map([["sample.mp4", Buffer.from("Synthetic recording")]]), skipped: [] }; } },
    assertWorkspaceWritable: async () => {
      if (await isWorkspaceReadOnly(database, system, "meeting")) throw new HttpError(409, "workspace-read-only", "Read only");
    }, companyAlert: async () => {} });
  const actor: SfuActor = { workspace: database, subject: "fixture-admin", name: "Fixture host", expiresAt: Date.now() + 3600_000, workspaceAdmin: true };
  let source = 0;
  const meeting = async (admission: "direct" | "waiting" = "direct") => {
    const id = new RecordId("roster_meeting", crypto.randomUUID().replaceAll("-", ""));
    await root.query(`CREATE $id SET title='续投夹具', roster_sheet=sheet:roster, scheduled_at=time::now(), display_field='name', check_field='check',
      check_mode='full', admission=$admission, created_by='fixture-admin', vote_weight_key='weight', attendance_sheet=sheet:attendance, vote_sheet=sheet:votes;`,
    { id, admission }).collect();
    await service.start(actor, String(id));
    return String(id);
  };
  const invite = async (meetingId: string, row: string) => {
    const [invitation] = await service.issue(database, slug, meetingId, [`test_roster:${row}`], "fixture-admin");
    const [[check]] = await root.query<[[string]]>("SELECT VALUE check FROM type::record($id);", { id: `test_roster:${row}` }).collect();
    const enter = async () => {
      const result = await service.verify({ pass: invitation!.pass, code: invitation!.code, check }, `fixture-${++source}`);
      return { state: result.state, cookie: { raw: result.cookie, meetingId } };
    };
    return { enter };
  };
  const publish = (meetingId: string, title = "是否通过", allowChange = false, deadline = Date.now() + 1800_000) => service.openPoll(actor, meetingId, {
    title, options: [{ key: "yes", label: "同意" }, { key: "no", label: "不同意" }], allowChange, deadline: new Date(deadline).toISOString(),
  });
  const ballots = async (poll: string) => (await root.query<[Array<{ choice: string; weight: unknown; revision: number }>]>(
    "SELECT choice, weight, revision, at FROM roster_meeting_ballot WHERE poll = type::record($poll) ORDER BY at;", { poll }).collect())[0];
  return { root, system, store, evidence, jobs, media, service, actor, query, meeting, invite, publish, ballots, setUntil, project };
}
const refuses = (code: string) => expect.objectContaining({ code });

test.skipIf(!binary)("真实 fork：工作区升级暂停期间，进行中的会议照常入会、投票、改票、发新表决和归档，成员不能写", () => withFork(fork => withBallotFixture(fork, async ({
  root, system, evidence, jobs, service, actor, meeting, invite, publish, ballots,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter(), late = await invite(id, "second");
  const poll = await publish(id, "是否通过", true);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  const clock = () => system.query("SELECT * FROM quota_subscription_item; SELECT * FROM quota_subscription;").collect();
  const billing = JSON.stringify(await clock());

  await system.query("UPDATE workspace:fixture SET upgrade_hold = { version: 1, target: 2, reason: 'fixture', since: time::now() };").collect();
  await root.query("UPSERT workspace_write_state:upgrade CONTENT { hosted: true, writable_until: NONE };").collect();
  expect(await isWorkspaceReadOnly(database, system)).toBeTrue();
  expect(await isWorkspaceReadOnly(database, system, "meeting")).toBeFalse();
  expect(await fork.root.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([false]);

  // 改票、暂停后才入会的人、暂停后才发的表决都入库。
  await service.vote(a.cookie, poll.id, { option: "no" });
  const b = await late.enter();
  await service.vote(b.cookie, poll.id, { option: "yes" });
  const second = await publish(id, "暂停期间发布");
  await service.vote(b.cookie, second.id, { option: "yes" });
  expect((await ballots(poll.id)).map(row => row.choice)).toEqual(["yes", "no", "yes"]);
  expect((await ballots(second.id)).map(row => row.choice)).toEqual(["yes"]);
  await service.end(actor, id);
  await jobs.resume();
  expect((await evidence.events(database, id)).filter(event => event.kind === "ballot")).toHaveLength(4);
  expect(JSON.stringify(await clock())).toBe(billing);
})), 30_000);

test.skipIf(!binary)("真实 fork：到期续投只接受到期前确定的资格和内容，续费后归档只有一份结果", () => withFork(fork => withBallotFixture(fork, async ({
  root, system, store, evidence, jobs, service, actor, query, meeting, invite, publish, ballots, setUntil,
}) => {
  await root.query(`FOR $i IN ['d','e','f','g'] { CREATE type::record('test_roster', $i) SET name = $i, check = string::concat('B', $i), weight = 3dec; };`).collect();
  const id = await meeting(), other = await meeting();
  const voters = {} as Record<string, Awaited<ReturnType<typeof invite>>>;
  for (const row of ["first", "second", "third", "d", "e", "f"]) voters[row] = await invite(id, row);
  const a = await voters.first!.enter(), b = await voters.second!.enter(), c = await voters.third!.enter();
  const e = await voters.e!.enter(), f = await voters.f!.enter();
  const elsewhere = await (await invite(other, "first")).enter();
  const poll = await publish(id, "是否通过", true), locked = await publish(id, "不可更改"), foreign = await publish(other);
  await service.vote(a.cookie, locked.id, { option: "yes" });

  // 没有变化时不写入；一人债权额变化只改写所在分组。
  const revision = async () => (await store.ballots["run"](
    "SELECT VALUE revision FROM roster_meeting_ballot_snapshot WHERE meeting = $meeting;", { meeting: id }) as [[number]])[0][0];
  const before = await revision();
  expect(await store.ballots.capture(database, id)).toBe("unchanged");
  expect(await revision()).toBe(before);
  const parts = async () => new Map((await root.query<[Array<{ id: RecordId; digest: string }>]>(
    "SELECT id, digest FROM roster_meeting_ballot_snapshot_part WHERE meeting = type::record($id);", { id }).collect())[0].map(row => [String(row.id), row.digest]));
  const partsBefore = await parts();
  await root.query("UPDATE test_roster:second SET weight = 12.5dec;").collect();
  expect(await store.ballots.capture(database, id)).toBe("written");
  const partsAfter = await parts();
  expect([...partsAfter].filter(([key, digest]) => partsBefore.get(key) !== digest)).toHaveLength(1);
  // 系统库只有编号、时间和摘要。先去掉时间，免得「12.5 秒」被当成权重 12.5。
  const control = JSON.stringify(await system.query("SELECT * FROM roster_meeting_ballot_snapshot; SELECT * FROM roster_meeting_ballot_voter;").collect())
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, "");
  for (const personal of ["示例", "A1234", "A5678", "12.5"]) expect(control).not.toContain(personal);

  // 到期前撤销一人、移出名册一人。
  const [[revoked]] = await root.query<[[RecordId]]>("SELECT VALUE id FROM roster_meeting_pass WHERE meeting = type::record($id) AND roster_row = test_roster:e;", { id }).collect();
  await service.revoke(database, id, String(revoked), "fixture-admin");
  await root.query("DELETE test_roster:f;").collect();
  await store.ballots.capture(database, id);

  await setUntil("time::now()");
  expect(await store.ballots.capture(database, id)).toBe("skipped");
  // 有资格的人可以投，权重取快照值；重复提交只有一票；不可更改的表决仍不可更改。
  const requestId = crypto.randomUUID();
  const repeated = await Promise.all([1, 2, 3].map(() => service.vote(b.cookie, poll.id, { option: "yes", requestId })));
  expect(new Set(repeated.map(({ receiptNo }) => receiptNo)).size).toBe(1);
  expect((await ballots(poll.id)).map(row => [row.choice, String(row.weight)])).toEqual([["yes", "12.5"]]);
  await expect(service.vote(a.cookie, locked.id, { option: "no" })).rejects.toEqual(refuses("meeting-ballot-locked"));
  await expect(service.vote(a.cookie, poll.id, { option: "other" })).rejects.toEqual(refuses("meeting-ballot-option-invalid"));

  // 资格反例：撤销、移出名册、到期后才入会、未登记、别的会议、别的工作区、到期后新增名册行。
  await expect(service.vote(e.cookie, poll.id, { option: "yes" })).rejects.toEqual(refuses("meeting-roster-denied"));
  await expect(service.vote(f.cookie, poll.id, { option: "yes" })).rejects.toEqual(refuses("meeting-roster-denied"));
  await expect(voters.d!.enter()).rejects.toEqual(refuses("meeting-roster-conflict"));
  await expect(service.vote(elsewhere.cookie, poll.id, { option: "yes" })).rejects.toEqual(refuses("meeting-poll-not-found"));
  await expect(service.vote(a.cookie, foreign.id, { option: "yes" })).rejects.toEqual(refuses("meeting-poll-not-found"));
  const pass = async (row: string) => (await root.query<[Array<{ id: RecordId; lease_generation: number }>]>(
    "SELECT id, lease_generation FROM roster_meeting_pass WHERE meeting = type::record($id) AND roster_row = type::record($row);", { id, row: `test_roster:${row}` }).collect())[0][0]!;
  const direct = async (row: string, scope = { database, meeting: id }, subject = row) => {
    const { id: passId, lease_generation } = await pass(row);
    const pollId = new StringRecordId(poll.id) as unknown as RecordId;
    return store.ballots.cast(scope.database, scope.meeting, { meeting: TextCodec.parseRecordId(scope.meeting), pass: passId, generation: lease_generation,
      poll: pollId, subject: new RecordId("test_roster", subject), name: row, choice: "yes", request: false,
      head: new RecordId("roster_meeting_ballot_head", crypto.randomUUID()), ballot: new RecordId("roster_meeting_ballot", crypto.randomUUID()) });
  };
  await expect(direct("first", { database, meeting: other })).rejects.toEqual(refuses("meeting-ballot-snapshot-missing"));
  await expect(direct("first", { database: "ws_other", meeting: id })).rejects.toEqual(refuses("workspace-read-only"));
  await expect(direct("f")).rejects.toEqual(refuses("meeting-ballot-not-listed"));
  await expect(direct("first", undefined, "third")).rejects.toEqual(refuses("meeting-roster-denied"));
  await root.query("UPDATE type::record($pass) SET lease_state='admitted', lease_generation=1, lease_expires_at=time::now()+1h;", { pass: String((await pass("d")).id) }).collect();
  await expect(direct("d")).rejects.toEqual(refuses("meeting-ballot-not-admitted"));
  const lateVoter = `UPSERT type::record('roster_meeting_ballot_voter', $key) SET workspace=workspace:fixture, database=$database, meeting=$id, pass=$pass, admitted_at=time::now();`;
  const { recordDigest } = await import("./roster-votes");
  const latePass = String((await pass("d")).id);
  await system.query(lateVoter, { key: recordDigest(database, id, latePass), database, id, pass: latePass }).collect();
  await expect(direct("d")).rejects.toEqual(refuses("meeting-ballot-not-admitted"));
  await root.query("CREATE test_roster:late SET name='晚加入', check='B-late', weight=9dec;").collect();
  await expect(direct("first", undefined, "late")).rejects.toMatchObject({ code: expect.stringMatching(/^meeting-ballot-(not-listed|content-changed)$/u) });

  // 篡改反例：每项改动都要拒绝，恢复原值后可以继续。
  await root.query(`DEFINE FIELD OVERWRITE deadline ON roster_meeting_poll TYPE datetime; DEFINE FIELD OVERWRITE options ON roster_meeting_poll TYPE array<object>;
    DEFINE FIELD OVERWRITE title ON roster_meeting_poll TYPE string; DEFINE FIELD OVERWRITE allow_change ON roster_meeting_poll TYPE bool;`).collect();
  const tampers = [
    ["type::record($poll)", "title = '改题'", "meeting-ballot-content-changed"],
    ["type::record($poll)", "options[0].label = '反对'", "meeting-ballot-content-changed"],
    ["type::record($poll)", "options = array::push(options, { key: 'other', label: '其他' })", "meeting-ballot-content-changed"],
    ["type::record($poll)", "deadline = deadline + 1h", "meeting-ballot-content-changed"],
    ["type::record($poll)", "allow_change = false", "meeting-ballot-content-changed"],
    ["type::record($id)", "voting_settings = { threshold: 'special' }", "meeting-ballot-content-changed"],
    ["type::record($id)", "vote_weight_key = 'check'", "meeting-ballot-content-changed"],
    ["test_roster:first", "weight = 700dec", "meeting-ballot-voter-changed"],
    ["test_roster:first", "check = 'A0000'", "meeting-ballot-voter-changed"],
    ["test_roster:first", "name = '他人'", "meeting-ballot-voter-changed"],
    ["(SELECT VALUE id FROM roster_meeting_ballot_snapshot WHERE meeting = type::record($id))", "content = string::replace(content, '同意', '赞成')", "meeting-ballot-content-changed"],
    ["(SELECT VALUE id FROM roster_meeting_ballot_snapshot_part WHERE meeting = type::record($id))", "content = string::replace(content, '7.25', '725')", "meeting-ballot-content-changed"],
  ] as const;
  for (const [target, change, code] of tampers) {
    const [original] = await root.query<[Array<Record<string, unknown> & { id: RecordId }>]>(`SELECT * FROM ${target};`, { poll: poll.id, id }).collect();
    await root.query(`UPDATE ${target} SET ${change};`, { poll: poll.id, id }).collect();
    await expect(service.vote(a.cookie, poll.id, { option: "yes" }), change).rejects.toEqual(refuses(code));
    for (const row of original) {
      const [field] = change.split(/[ [=]/u);
      await root.query(`UPDATE $row SET ${field} = $value;`, { row: row.id, value: row[field!] }).collect();
    }
  }
  expect(await ballots(poll.id)).toHaveLength(1);
  // 同一凭证的会话过期后可以重新核验，仍只用于已发布的表决。
  const again = await voters.first!.enter();
  expect(again.state).toBe("admitted");
  await expect(service.vote(a.cookie, poll.id, { option: "yes" })).rejects.toEqual(refuses("meeting-roster-denied"));
  await service.vote(again.cookie, poll.id, { option: "no" });
  await service.vote(again.cookie, poll.id, { option: "yes" });
  expect((await ballots(poll.id)).map(row => [row.choice, String(row.weight), row.revision])).toEqual([["yes", "12.5", 1], ["no", "7.25", 1], ["yes", "7.25", 2]]);

  // 其他写入仍被拒绝。
  await expect(service.submitStatement(again.cookie, { kind: "question", content: "到期后发言" })).rejects.toEqual(refuses("workspace-read-only"));
  await expect(service.raiseHand(again.cookie)).rejects.toEqual(refuses("workspace-read-only"));
  await expect(service.openPoll(actor, id, { title: "到期后新表决", options: [{ key: "yes", label: "是" }, { key: "no", label: "否" }],
    allowChange: false, deadline: new Date(Date.now() + 60_000).toISOString() })).rejects.toThrow();
  await service.issue(database, slug, id, ["test_roster:g"], "fixture-admin").catch(() => undefined);
  const gatewayDb = await query(database);
  await gatewayDb.query("UPDATE type::record($id) SET room_id = 'changed';", { id }).catch(() => undefined);
  await gatewayDb.query("CREATE roster_meeting_ballot SET meeting=type::record($id), poll=type::record($poll), subject=test_roster:d, name='d', choice='yes', weight=1dec, revision=1, at=time::now();", { id, poll: poll.id }).catch(() => undefined);
  await expect(gatewayDb.query("SELECT * FROM roster_meeting_ballot_snapshot;")).resolves.toEqual([[]]);
  expect(await root.query(`RETURN array::len((SELECT id FROM roster_meeting_poll WHERE meeting = type::record($id)));
    RETURN array::len((SELECT id FROM roster_meeting_pass WHERE meeting = type::record($id) AND roster_row = test_roster:g));
    RETURN array::len((SELECT id FROM roster_meeting_ballot WHERE subject = test_roster:d));
    SELECT VALUE room_id = 'changed' FROM type::record($id);`, { id }).collect()).toEqual([2, 0, 0, [false]]);

  // 续费后恢复普通规则，已投的票保留；正常结束并归档，只有一份结果。
  await setUntil("time::now()+1h");
  await service.vote(c.cookie, poll.id, { option: "no" });
  expect(await store.ballots.capture(database, id)).toBe("written");
  await service.end(actor, id);
  await jobs.resume();
  await jobs.resume();
  const receipt = await store.lookup(database, id);
  expect(receipt?.completed_at).toBeDefined();
  expect(await evidence.hasRoot(database, id)).toBeTrue();
  const [archived] = await root.query<[Array<{ option: string; ballots: string }>]>(
    "SELECT option, ballots FROM ent_test_votes WHERE type::record(meeting_id) = type::record($id) AND poll_id = $poll ORDER BY option;", { id, poll: poll.id }).collect();
  expect(archived.map(row => [row.option, (JSON.parse(row.ballots) as unknown[]).length])).toEqual([["no", 1], ["yes", 2]]);
})), 60_000);

test.skipIf(!binary)("真实 fork：到期瞬间、刷新竞争、表决截止和 24 小时边界", () => withFork(fork => withBallotFixture(fork, async ({
  root, system, store, service, meeting, invite, publish, ballots, setUntil,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter(), b = await (await invite(id, "second")).enter();
  const poll = await publish(id, "跨越到期", true), short = await publish(id, "先截止", true, Date.now() + 9_000);
  // 跨越到期时持续投票，同时不断改债权额并刷新快照。
  await setUntil("time::now()+1500ms");
  const cutoff = Date.now() + 1500;
  const outcomes: string[] = [];
  const voting = (async () => {
    for (let index = 0; Date.now() < cutoff + 1200; index++) {
      const option = index % 2 ? "yes" : "no";
      await service.vote(a.cookie, poll.id, { option, requestId: crypto.randomUUID() }).then(
        result => { expect(result.option).toBe(option); outcomes.push("saved"); }, (error: { code?: string }) => outcomes.push(error.code ?? "unknown"));
    }
  })();
  const refreshing = (async () => {
    const seen = new Set<string>();
    for (let weight = 20; Date.now() < cutoff + 800; weight++) {
      if (Date.now() < cutoff - 200) await root.query("UPDATE test_roster:second SET weight = $weight;", { weight }).collect();
      for (const result of await Promise.all([store.ballots.capture(database, id), store.ballots.capture(database, id)].map(p => p.catch((error: { code?: string }) => error.code ?? "unknown")))) seen.add(result);
    }
    return seen;
  })();
  await voting;
  const refreshed = await refreshing;
  expect(outcomes.filter(value => value !== "saved")).toEqual([]);
  expect(refreshed.has("written")).toBeTrue();
  expect([...refreshed].every(value => ["written", "unchanged", "skipped", "workspace-read-only", "meeting-ballot-conflict"].includes(value))).toBeTrue();
  const cast = await ballots(poll.id);
  expect(cast).toHaveLength(outcomes.length);
  expect(cast.map(row => row.revision)).toEqual(cast.map((_, index) => index + 1));
  // 竞争结束后快照自洽：另一位债权人仍能按到期前的债权额投票。
  await service.vote(b.cookie, poll.id, { option: "yes" });
  await service.vote(b.cookie, short.id, { option: "yes" });
  await Bun.sleep(Math.max(0, Date.parse(short.deadline!) - Date.now() + 50));
  await expect(service.vote(a.cookie, short.id, { option: "yes" })).rejects.toEqual(refuses("meeting-poll-closed"));

  // 24 小时边界：合成更早的发布与登记时间，不等待真实一天。
  await setUntil("time::now()+1h");
  await root.query("DEFINE FIELD OVERWRITE created_at ON roster_meeting_poll TYPE datetime; UPDATE type::record($poll) SET created_at = time::now()-30h;", { poll: poll.id }).collect();
  expect(await store.ballots.capture(database, id)).toBe("written");
  await system.query(`UPDATE roster_meeting_ballot_snapshot SET captured_at = time::now()-30h; UPDATE roster_meeting_ballot_voter SET admitted_at = time::now()-30h;
    UPDATE roster_meeting_settlement SET started_at = time::now()-31h;`).collect();
  await setUntil("time::now()-24h+3s");
  await service.vote(a.cookie, poll.id, { option: "yes", requestId: crypto.randomUUID() });
  await Bun.sleep(3_100);
  const count = (await ballots(poll.id)).length;
  await expect(service.vote(a.cookie, poll.id, { option: "no" })).rejects.toEqual(refuses("meeting-poll-closed"));
  expect(await ballots(poll.id)).toHaveLength(count);
  // 快照晚于到期时刻时不可用。
  await setUntil("time::now()-23h");
  await system.query("UPDATE roster_meeting_ballot_snapshot SET captured_at = time::now()-22h;").collect();
  await expect(service.vote(a.cookie, poll.id, { option: "no" })).rejects.toEqual(refuses("meeting-ballot-snapshot-missing"));
})), 60_000);

test.skipIf(!binary)("真实 fork：续投按案件审定债权核对，审定结论改变后拒绝", () => withFork(fork => withBallotFixture(fork, async ({
  root, store, service, meeting, invite, publish, ballots, setUntil,
}) => {
  // 夹具只取审定结果，不走申报流程；一人按身份号匹配，一人按名册行匹配。
  await root.query(`REMOVE EVENT claim_decision_publish ON claim_decision; REMOVE EVENT claim_decision_immutable ON claim_decision;
    DEFINE FIELD OVERWRITE published_by ON claim_decision TYPE option<string>; DEFINE FIELD OVERWRITE roster_id ON claim_submission TYPE record;
    CREATE claim_submission:identity SET roster_id=creditor_roster:elsewhere, identity_code=' a1234 ', status='submitted', claim_items=[{ nature:'ordinary', principal:100 }];
    CREATE claim_submission:direct SET roster_id=test_roster:second, identity_code='X', status='submitted';
    CREATE claim_decision:identity SET submission_id=claim_submission:identity, version=1, confirmed_principal=100, confirmed_interest=0, confirmed_penalty=0, unconfirmed_amount=0, reason='夹具';
    CREATE claim_decision:direct SET submission_id=claim_submission:direct, version=1, confirmed_principal=50.5, confirmed_interest=0, confirmed_penalty=0, unconfirmed_amount=0, reason='夹具';`).collect();
  const id = await meeting();
  const [a, b, c] = [await (await invite(id, "first")).enter(), await (await invite(id, "second")).enter(), await (await invite(id, "third")).enter()];
  const poll = await publish(id, "审定口径", true);
  await setUntil("time::now()");
  for (const { cookie } of [a, b, c]) await service.vote(cookie, poll.id, { option: "yes" });
  expect(await ballots(poll.id)).toHaveLength(3);
  for (const target of ["identity", "direct"]) {
    await root.query(`CREATE claim_decision SET submission_id=type::record('claim_submission', $target), version=2, confirmed_principal=9000,
      confirmed_interest=0, confirmed_penalty=0, unconfirmed_amount=0, reason='夹具改判';`, { target }).collect();
  }
  for (const { cookie } of [a, b]) await expect(service.vote(cookie, poll.id, { option: "no" })).rejects.toEqual(refuses("meeting-ballot-voter-changed"));
  await service.vote(c.cookie, poll.id, { option: "no" });
  expect(await store.ballots.capture(database, id)).toBe("skipped");
})), 30_000);

test.skipIf(!binary).each(["refund", "chargeback"] as const)("真实 fork：%s 停用的工作区不能续投", (reason) => withFork(fork => withBallotFixture(fork, async ({
  system, service, project, meeting, invite, publish, ballots,
}) => {
  const id = await meeting();
  const voter = await invite(id, "first");
  const { cookie } = await voter.enter();
  const poll = await publish(id);
  await system.query("UPDATE quota_subscription_item:ballot SET status='ended', ended_reason=$reason, effective_until=time::now();", { reason }).collect();
  await project();
  await expect(service.vote(cookie, poll.id, { option: "yes" })).rejects.toEqual(refuses("workspace-read-only"));
  await expect(voter.enter()).rejects.toEqual(refuses("meeting-roster-conflict"));
  expect(await ballots(poll.id)).toHaveLength(0);
})), 30_000);

test.skipIf(!binary)("真实 fork：等候入场、旧后端发布的表决由巡检补采，未采集则拒绝", () => withFork(fork => withBallotFixture(fork, async ({
  root, store, service, query, meeting, invite, ballots, setUntil,
}) => {
  const id = await meeting("waiting");
  const first = await invite(id, "first"), second = await invite(id, "second");
  const a = await first.enter(), b = await second.enter();
  expect(a.state).toBe("waiting");
  const [passes] = await root.query<[Array<{ id: RecordId; lease_generation: number; roster_row: RecordId }>]>(
    "SELECT id, lease_generation, roster_row FROM roster_meeting_pass WHERE meeting = type::record($id) ORDER BY roster_row;", { id }).collect();
  await service.decide(database, id, String(passes[0]!.id), passes[0]!.lease_generation, "admit", "fixture-admin");
  // 旧后端只写表决，不写快照。
  const old = await publishPoll(await query(database), { id: TextCodec.parseRecordId(id), vote_weight_key: "weight" }, {
    title: "旧后端发布", options: [{ key: "yes", label: "同意" }, { key: "no", label: "不同意" }], allowChange: false, deadline: new Date(Date.now() + 600_000).toISOString(),
  });
  await setUntil("time::now()");
  await expect(service.vote(a.cookie, old.id, { option: "yes" })).rejects.toEqual(refuses("meeting-ballot-snapshot-missing"));
  await setUntil("time::now()+1h");
  // 模拟到期前更换为新后端：登记缺失时由巡检连同快照一起补上。
  await store.ballots["run"]("DELETE roster_meeting_ballot_voter;");
  await service.scanBallotSnapshots();
  await setUntil("time::now()");
  await expect(service.vote(b.cookie, old.id, { option: "yes" })).rejects.toBeDefined();
  // 已入场的人重新核验后无需再次等候；仍在等候的人不能入场。
  await expect(second.enter()).rejects.toEqual(refuses("meeting-roster-conflict"));
  const again = await first.enter();
  expect(again.state).toBe("admitted");
  await service.vote(again.cookie, old.id, { option: "yes" });
  expect(await ballots(old.id)).toHaveLength(1);
})), 30_000);

test.skipIf(!binary)("真实 fork：一万人名册采集、刷新与按快照归档", () => withFork(fork => withBallotFixture(fork, async ({
  root, store, service, jobs, actor, meeting, invite, publish, ballots, setUntil,
}) => {
  await root.query("DELETE test_roster:third;").collect();
  for (let start = 0; start < 9_998; start += 1_000) {
    await root.query("INSERT INTO test_roster $rows RETURN NONE;", { rows: Array.from({ length: Math.min(1_000, 9_998 - start) }, (_, index) => ({
      id: new RecordId("test_roster", `n${start + index}`), name: `合成债权人${start + index}`, check: `C${start + index}`, weight: start + index,
    })) }).collect();
  }
  const id = await meeting();
  const { cookie } = await (await invite(id, "first")).enter();
  const timed = async <T>(run: () => Promise<T>) => { const at = performance.now(); const value = await run(); return { value, ms: Math.round(performance.now() - at) }; };
  const poll = await timed(() => publish(id));
  const unchanged = await timed(() => store.ballots.capture(database, id));
  await root.query("UPDATE test_roster:n5000 SET weight = 1;").collect();
  const one = await timed(() => store.ballots.capture(database, id));
  await root.query("UPDATE test_roster SET weight = 2 WHERE id != test_roster:first RETURN NONE;").collect();
  const all = await timed(() => store.ballots.capture(database, id));
  expect([unchanged.value, one.value, all.value]).toEqual(["unchanged", "written", "written"]);
  await setUntil("time::now()");
  const vote = await timed(() => service.vote(cookie, poll.value.id, { option: "yes" }));
  expect(await ballots(poll.value.id)).toHaveLength(1);
  console.info("[ballot-snapshot] 10000 voters ms", { publishAndCapture: poll.ms, unchanged: unchanged.ms, oneChanged: one.ms, allChanged: all.ms, voteAfterExpiry: vote.ms });
  await setUntil("time::now()+1h");
  await root.query("UPDATE test_roster SET weight = 3 RETURN NONE;").collect();
  const read = await timed(() => store.ballots.frozen(database, id));
  expect(read.value[0]!.voters).toHaveLength(10_000);
  const archive = await timed(async () => { await service.end(actor, id); await jobs.resume(); });
  const archived = await archivedVotes(root, poll.value.id);
  expect(archived.tally).toEqual({ yes: [1, 7.25], no: [0, 0] });
  expect(archived.notice).toMatchObject({ kind: "snapshot_changed", differenceTotal: 10_000 });
  expect(archived.notice!.differences).toHaveLength(5_000);
  expect(archived.notice!.differences[0]).toMatchObject({ subject: "test_roster:first", recorded: 7.25 });
  const changes = { voters: Array.from({ length: 500 }, (_, index) => ({ action: "change" as const, subject: `test_roster:n${index}`, weight: 5 })) };
  const preview = await timed(() => service.previewCorrection(actor, id, { baseVersion: 1, changes }));
  const corrected = await timed(() => service.correctResult(actor, id, { baseVersion: 1, changes, reason: "大名册更正", digest: preview.value.digest }));
  expect((await archivedVotes(root, poll.value.id)).notice).toMatchObject({ kind: "corrected_snapshot" });
  const reread = await timed(() => service.votingBasis(database, id));
  expect(reread.value.archived!.voters).toHaveLength(10_000);
  console.info("[ballot-basis] 10000 voters ms", { readBasis: read.ms, endAndArchive: archive.ms, previewCorrection: preview.ms, correct: corrected.ms, readCorrected: reread.ms });
})), 90_000);

test.skipIf(!binary)("真实 fork：表决快照巡检断库后恢复、到期前缺快照升级告警、重启后去重并通知恢复", () => withFork(fork => withBallotFixture(fork, async ({
  root, store, query, meeting, setUntil,
}) => {
  const { RosterBallotMonitor } = await import("./roster-ballot-monitor");
  const { RosterSettlementStore } = await import("./roster-settlement");
  let down = false;
  const switched = new RosterSettlementStore(async (sql, vars) => {
    if (down) throw new Error("connection closed");
    return store.ballots["run"](sql, vars);
  });
  const sent: Array<{ key: string; severity: string; detail?: Readonly<Record<string, unknown>> }> = [];
  const boot = () => new RosterBallotMonitor(switched.ballots, switched.ballotAlerts, async (alert) => { sent.push(alert); });
  const saved = async () => (await switched.ballotAlerts.load()).map(({ kind }) => kind).sort();
  let monitor = boot();
  const id = await meeting();
  await monitor.scan();
  expect(sent).toEqual([]);

  // 整库断开：连续失败三次只告警一次，恢复后通知一次。
  down = true;
  for (let round = 0; round < 5; round++) await expect(monitor.scan()).rejects.toThrow("connection closed");
  expect(sent.map(({ key }) => key)).toEqual(["roster-ballot-snapshot-loop"]);
  down = false;
  await monitor.scan();
  expect(sent.map(({ key }) => key)).toEqual(["roster-ballot-snapshot-loop", "roster-ballot-snapshot-loop:recovered"]);
  expect(await saved()).toEqual([]);
  sent.length = 0;

  // 旧后端发布的表决没有快照，且工作区迁移落后、无法采集：30 分钟内按最高级别告警。
  await publishPoll(await query(database), { id: TextCodec.parseRecordId(id), vote_weight_key: "weight" }, {
    title: "旧后端发布", options: [{ key: "yes", label: "同意" }, { key: "no", label: "不同意" }], allowChange: false, deadline: new Date(Date.now() + 3600_000).toISOString(),
  });
  const [[version]] = await root.query<[[number]]>("SELECT VALUE version FROM schema_version:current;").collect();
  const migrated = (value: number) => root.query("UPDATE schema_version:current SET version = $value;", { value }).collect();
  await migrated(109);
  expect(await store.ballots.capture(database, id)).toBe("unready");
  expect(await store.ballots.coverage(database, id)).toBe("missing");
  await setUntil("time::now()+2h");
  monitor = boot();
  await expect(monitor.scan()).rejects.toThrow("表决快照未能采集");
  expect(sent).toEqual([]);
  await setUntil("time::now()+20m");
  await expect(monitor.scan()).rejects.toThrow("表决快照未能采集");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ severity: "critical", detail: { workspace: database, meeting: id, expiresAt: expect.any(String), reason: "meeting-ballot-snapshot-unready" } });
  expect(JSON.stringify(sent)).not.toContain("示例");
  expect(await saved()).toEqual(["missing"]);

  // 后端重启后同一问题不重复告警；快照补上后通知恢复。
  monitor = boot();
  await expect(monitor.scan()).rejects.toThrow("表决快照未能采集");
  expect(sent).toHaveLength(1);
  await migrated(version!);
  await monitor.scan();
  expect(sent.map(({ severity }) => severity)).toEqual(["critical", "info"]);
  expect(await store.ballots.coverage(database, id)).toBe("covered");
  expect(await saved()).toEqual([]);
  // 到期后已有快照仍可用，不告警。
  await setUntil("time::now()");
  await boot().scan();
  expect(await store.ballots.coverage(database, id)).toBe("covered");
  expect(sent).toHaveLength(2);
})), 60_000);

type ArchivedVote = { id: RecordId; option: string; count: number; weight: number; ballots: string; legal_result?: string };
async function archivedVotes(root: Surreal, poll: string) {
  const [found] = await root.query<[ArchivedVote[]]>("SELECT * FROM ent_test_votes WHERE poll_id = $poll ORDER BY option;", { poll }).collect();
  const legal = JSON.parse(found.find(({ legal_result }) => legal_result)!.legal_result!) as { tallyNotice?: TallyNotice; results: Array<{ key: string; weight: number }> };
  return { rows: found, notice: legal.tallyNotice, tally: Object.fromEntries(found.map(({ option, count, weight }) => [option, [count, weight]])) };
}
const setWeight = (root: Surreal, row: string, weight: number) =>
  root.query("UPDATE type::record('test_roster', $row) SET weight = <decimal>$weight;", { row, weight }).collect();

test.skipIf(!binary)("真实 fork：到期后投票再续费改额，结束前后改额都按到期前快照归档，重复归档只有一份", () => withFork(fork => withBallotFixture(fork, async ({
  root, store, service, jobs, actor, meeting, invite, publish, setUntil,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter(), b = await (await invite(id, "second")).enter();
  const poll = await publish(id);
  await setUntil("time::now()");
  expect(await store.ballots.frozen(database, id)).toEqual([]);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  expect(await store.ballots.frozen(database, id)).toHaveLength(1);

  await setUntil("time::now()+1h");
  await setWeight(root, "first", 99);
  // 续费后的刷新改写普通快照，不改动已保留的计票依据。
  expect(await store.ballots.capture(database, id)).toBe("written");
  await root.query("CREATE test_roster:late SET name='续费后加入', check='B-late', weight=3dec;").collect();
  const late = await (await invite(id, "late")).enter();
  await service.vote(b.cookie, poll.id, { option: "yes" });
  await service.vote(late.cookie, poll.id, { option: "no" });
  const { frozen } = await service.votingBasis(database, id);
  expect(frozen).toHaveLength(1);
  expect(frozen[0]!.voters.find(({ subject }) => subject === "test_roster:first")?.votingWeight).toBe("7.25");
  expect(JSON.stringify(frozen)).not.toContain("identity");
  // 续费后发布的议题不在快照中，仍按当前数据计票。
  const after = await publish(id, "续费后发布");
  await service.vote(a.cookie, after.id, { option: "yes" });

  await service.end(actor, id);
  await setWeight(root, "first", 500);
  await jobs.resume();
  const archived = await archivedVotes(root, poll.id);
  expect(archived.tally).toEqual({ yes: [2, 18.75], no: [1, 3] });
  expect(archived.notice).toMatchObject({ kind: "snapshot_changed", tallyNoticeText: "计票按到期前快照，之后债权数据有变更" });
  expect(archived.notice!.differences).toContainEqual({ subject: "test_roster:first", name: "=示例", recorded: 7.25, counted: { weight: 7.25 }, current: { weight: 500 } });
  expect((await archivedVotes(root, after.id)).tally).toEqual({ yes: [1, 500], no: [0, 0] });

  await setWeight(root, "first", 900);
  await service.archive(actor, id);
  await jobs.resume();
  const again = await archivedVotes(root, poll.id);
  expect(again.rows.map(({ id: row }) => String(row))).toEqual(archived.rows.map(({ id: row }) => String(row)));
  expect(again.tally).toEqual(archived.tally);

  // 保留的依据被改动时停止计票，不静默改用当前数据。
  await root.query("UPDATE roster_meeting_ballot_basis_part SET content = string::replace(content, '7.25', '725');").collect();
  const { RosterSettlementStore } = await import("./roster-settlement");
  await expect(new RosterSettlementStore(store.ballots["run"]).ballots.frozen(database, id)).rejects.toEqual(refuses("meeting-ballot-basis-changed"));
})), 60_000);

test.skipIf(!binary)("真实 fork：审定债权在到期投票后改判，归档仍按到期前审定额", () => withFork(fork => withBallotFixture(fork, async ({
  root, service, jobs, actor, meeting, invite, publish, setUntil,
}) => {
  await root.query(`REMOVE EVENT claim_decision_publish ON claim_decision; REMOVE EVENT claim_decision_immutable ON claim_decision;
    DEFINE FIELD OVERWRITE published_by ON claim_decision TYPE option<string>; DEFINE FIELD OVERWRITE roster_id ON claim_submission TYPE record;
    CREATE claim_submission:direct SET roster_id=test_roster:first, identity_code='X', status='submitted';
    CREATE claim_submission:other SET roster_id=test_roster:second, identity_code='Y', status='submitted';
    CREATE claim_decision:direct SET submission_id=claim_submission:direct, version=1, confirmed_principal=50.5, confirmed_interest=0, confirmed_penalty=0, unconfirmed_amount=0, reason='夹具';
    CREATE claim_decision:other SET submission_id=claim_submission:other, version=1, confirmed_principal=20, confirmed_interest=0, confirmed_penalty=0, unconfirmed_amount=0, reason='夹具';`).collect();
  const id = await meeting(), plain = await meeting();
  const a = await (await invite(id, "first")).enter(), b = await (await invite(id, "second")).enter();
  const c = await (await invite(plain, "first")).enter();
  const poll = await publish(id), other = await publish(plain);
  await service.vote(c.cookie, other.id, { option: "yes" });
  await setUntil("time::now()");
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await service.vote(b.cookie, poll.id, { option: "no" });
  await setUntil("time::now()+1h");
  await root.query(`CREATE claim_decision SET submission_id=claim_submission:direct, version=2, confirmed_principal=9000,
    confirmed_interest=0, confirmed_penalty=0, unconfirmed_amount=0, reason='夹具改判';`).collect();
  for (const meetingId of [id, plain]) await service.end(actor, meetingId);
  // 前一场触发的排空可能已在进行，再排空一轮以覆盖后入队的会议。
  await jobs.resume();
  await jobs.resume();
  const frozen = await archivedVotes(root, poll.id);
  expect(frozen.tally).toEqual({ yes: [1, 50.5], no: [1, 20] });
  expect(frozen.notice).toMatchObject({ kind: "snapshot_changed" });
  expect(frozen.notice!.differences.find(({ subject }) => subject === "test_roster:first"))
    .toMatchObject({ recorded: 7.25, counted: { weight: 50.5 }, current: { weight: 9000 } });
  // 没有人在到期后投票的会议沿用当前审定额，只附说明。
  const current = await archivedVotes(root, other.id);
  expect(current.tally).toEqual({ yes: [1, 9000], no: [0, 0] });
  expect(current.notice).toMatchObject({ kind: "weight_changed", differences: [{ subject: "test_roster:first", recorded: 7.25, counted: { weight: 9000 } }] });
})), 60_000);

test.skipIf(!binary)("真实 fork：到期后数据改动再到期满 24 小时自动归档，仍按到期前快照", () => withFork(fork => withBallotFixture(fork, async ({
  root, system, store, service, jobs, meeting, invite, publish, setUntil,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter();
  const poll = await publish(id);
  // 合成更早的开始、发布和登记时间，不等待真实一天。
  await root.query("DEFINE FIELD OVERWRITE created_at ON roster_meeting_poll TYPE datetime; UPDATE type::record($poll) SET created_at = time::now()-30h;", { poll: poll.id }).collect();
  expect(await store.ballots.capture(database, id)).toBe("written");
  await system.query(`UPDATE roster_meeting_ballot_snapshot SET captured_at = time::now()-30h; UPDATE roster_meeting_ballot_voter SET admitted_at = time::now()-30h;
    UPDATE roster_meeting_settlement SET started_at = time::now()-31h;`).collect();
  await setUntil("time::now()-24h+3s");
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await fork.login();
  await fork.owner.query("UPDATE test_roster:first SET weight = 13dec;").collect();
  expect((await root.query("SELECT VALUE <string>weight FROM ONLY test_roster:first;").collect())[0]).toBe("13");
  await Bun.sleep(3_100);
  await system.query("UPDATE roster_meeting_settlement SET next_check_at = time::now();").collect();
  await service.scanSettlement();
  await jobs.resume();
  expect((await store.lookup(database, id))?.completed_at).toBeDefined();
  const archived = await archivedVotes(root, poll.id);
  expect(archived.tally).toEqual({ yes: [1, 7.25], no: [0, 0] });
  expect(archived.notice).toMatchObject({ kind: "snapshot_changed", differences: [{ subject: "test_roster:first", recorded: 7.25, counted: { weight: 7.25 }, current: { weight: 13 } }] });
})), 60_000);

test.skipIf(!binary)("真实 fork：多次到期和续费，每次都保留依据，按最后一次有人投票的快照计票", () => withFork(fork => withBallotFixture(fork, async ({
  root, system, store, service, jobs, query, actor, meeting, invite, publish, setUntil,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter(), b = await (await invite(id, "second")).enter(), c = await (await invite(id, "third")).enter();
  const poll = await publish(id);
  const weights = async () => (await store.ballots.frozen(database, id)).map(({ voters }) => String(voters.find(({ subject }) => subject === "test_roster:first")?.votingWeight));
  await setUntil("time::now()");
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await setUntil("time::now()+1h");
  await setWeight(root, "first", 10);
  await store.ballots.capture(database, id);
  await setUntil("time::now()");
  await service.vote(b.cookie, poll.id, { option: "yes" });
  expect(await weights()).toEqual(["7.25", "10"]);
  // 第三次到期没有人投票：依据照样保留，但不用于计票。
  await setUntil("time::now()+1h");
  await setWeight(root, "first", 20);
  await store.ballots.capture(database, id);
  await setUntil("time::now()");
  expect(await store.ballots.preserve(database, id)).toBe(false);
  expect(await store.ballots.preserve(database, id)).toBe(false);
  expect((await system.query("RETURN array::len((SELECT id FROM roster_meeting_ballot_basis));").collect())[0]).toBe(3);
  expect(await weights()).toEqual(["7.25", "10"]);
  // 第四次到期时内容变回第一次的样子，仍没有人投票：不能取代第二次的依据。
  await setUntil("time::now()+1h");
  await setWeight(root, "first", 7.25);
  await store.ballots.capture(database, id);
  await setUntil("time::now()");
  expect(await store.ballots.preserve(database, id)).toBe(false);
  expect((await system.query("RETURN array::len((SELECT id FROM roster_meeting_ballot_basis));").collect())[0]).toBe(3);
  expect(await weights()).toEqual(["7.25", "10"]);
  await setUntil("time::now()+1h");
  await setWeight(root, "first", 40);
  await service.vote(c.cookie, poll.id, { option: "no" });
  await service.end(actor, id);
  await jobs.resume();
  const archived = await archivedVotes(root, poll.id);
  expect(archived.tally.yes).toEqual([2, 21.5]);
  expect(archived.notice!.differences.find(({ subject }) => subject === "test_roster:first"))
    .toEqual({ subject: "test_roster:first", name: "=示例", recorded: 7.25, counted: { weight: 10 }, current: { weight: 40 } });

  // 旧版后端接受的到期后投票没有登记，由巡检补登。
  const legacy = await meeting();
  const voter = await (await invite(legacy, "first")).enter();
  const old = await publish(legacy, "旧后端收票");
  await setUntil("time::now()");
  expect(await store.ballots.preserve(database, legacy)).toBe(false);
  await service.vote(voter.cookie, old.id, { option: "yes" });
  await system.query("UPDATE roster_meeting_ballot_basis SET used_at = NONE WHERE meeting = $legacy;", { legacy }).collect();
  await service.scanBallotSnapshots();
  expect(await store.ballots.frozen(database, legacy)).toHaveLength(1);
  expect(await (await query(database)).query("SELECT * FROM roster_meeting_ballot_basis;")).toEqual([[]]);
})), 60_000);

test.skipIf(!binary)("真实 fork：没有到期后投票的会议口径不变；权重变化只加说明；已归档的旧会议不变", () => withFork(fork => withBallotFixture(fork, async ({
  root, store, service, jobs, actor, meeting, invite, publish, setUntil,
}) => {
  const same = await meeting(), changed = await meeting();
  const [steady, moved] = [await (await invite(same, "second")).enter(), await (await invite(changed, "first")).enter()];
  const unchangedPoll = await publish(same), changedPoll = await publish(changed);
  await service.vote(steady.cookie, unchangedPoll.id, { option: "yes" });
  await service.vote(moved.cookie, changedPoll.id, { option: "yes" });
  await setWeight(root, "first", 99);
  for (const id of [same, changed]) await service.end(actor, id);
  // 前一场触发的排空可能已在进行，再排空一轮以覆盖后入队的会议。
  await jobs.resume();
  await jobs.resume();
  const before = await archivedVotes(root, unchangedPoll.id);
  expect(before.notice).toBeUndefined();
  expect(before.tally).toEqual({ yes: [1, 11.5], no: [0, 0] });
  const noted = await archivedVotes(root, changedPoll.id);
  expect(noted.tally).toEqual({ yes: [1, 99], no: [0, 0] });
  expect(noted.notice).toEqual({ kind: "weight_changed", tallyNoticeText: "计票权重与投票时记录的权重不同，计票结果未作改动",
    differences: [{ subject: "test_roster:first", name: "=示例", recorded: 7.25, counted: { weight: 99 }, current: { weight: 99 } }] });

  // 归档完成后，债权变化、到期、续费和巡检都不改写旧归档。
  await setWeight(root, "second", 1000);
  await setUntil("time::now()");
  await service.scanBallotSnapshots();
  await setUntil("time::now()+1h");
  await service.scanBallotSnapshots();
  await jobs.resume();
  expect((await archivedVotes(root, unchangedPoll.id)).rows).toEqual(before.rows);
  expect(await store.ballots.frozen(database, same)).toEqual([]);
  expect(await service.archiveConfig(database, same)).toMatchObject({ archived: true });
})), 60_000);

async function archiveRows(root: Surreal, meeting: string) {
  const [votes, attendance] = await root.query<[unknown[], unknown[]]>(
    "SELECT * FROM ent_test_votes WHERE type::record(meeting_id) = type::record($meeting) ORDER BY id; SELECT * FROM ent_test_attendance WHERE type::record(meeting_id) = type::record($meeting) ORDER BY id;", { meeting }).collect();
  return { votes, attendance };
}
/** 旧版本的归档没有保存计票依据。 */
const dropArchivedBasis = (root: Surreal) => root.query(`REMOVE EVENT roster_meeting_tally_immutable ON TABLE roster_meeting_tally;
  REMOVE EVENT roster_meeting_tally_part_immutable ON TABLE roster_meeting_tally_part; DELETE roster_meeting_tally; DELETE roster_meeting_tally_part;`).collect();
const savedTallies = async (root: Surreal, meeting: string) => (await root.query<[unknown[], unknown[]]>(
  "SELECT digest FROM roster_meeting_tally WHERE meeting = type::record($meeting); SELECT VALUE id FROM roster_meeting_tally_part WHERE meeting = type::record($meeting);", { meeting }).collect());

test.skipIf(!binary)("真实 fork：归档后改债权额和计票设置再重新生成，结果、出席和回执都不变", () => withFork(fork => withBallotFixture(fork, async ({
  root, service, jobs, actor, evidence, meeting, invite, publish,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter(), b = await (await invite(id, "second")).enter();
  const poll = await publish(id);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await service.vote(b.cookie, poll.id, { option: "no" });
  // 会议进行中生成的归档只是阶段结果，不固定。
  await service.archive(actor, id);
  expect((await savedTallies(root, id))[0]).toEqual([]);
  expect(await service.archiveConfig(database, id)).not.toHaveProperty("archived");
  // 投票后、归档前的改额：归档附说明，也写入存证包。
  await setWeight(root, "first", 20);
  await service.end(actor, id);
  await jobs.resume();

  const first = await archiveRows(root, id);
  const receiptBefore = await service.voteReceipt(a.cookie, poll.id);
  expect(receiptBefore).toMatchObject({ archivedCounted: true, voterStanding: { votingWeight: 20 } });
  const basis = await service.votingBasis(database, id);
  expect(basis.archived).toMatchObject({ version: 1, hasWeightField: true });
  expect(JSON.stringify(basis)).not.toContain("A1234");
  const notices = await evidence.pendingArtifact(database, id, "tally-notices.json");
  expect(JSON.parse(notices!.toString("utf8"))).toMatchObject({ tallyNotices: [{ poll: poll.id, kind: "weight_changed",
    differences: [{ subject: "test_roster:first", recorded: 7.25, counted: { weight: 20 } }] }] });
  const sealed = await evidence.status(database, id);

  await setWeight(root, "first", 5000);
  await root.query(`UPDATE type::record($id) SET vote_weight_key = NONE, voting_settings = { threshold: 'special', totalUnsecuredWeight: 1, approveKeys: $keys };
    CREATE test_roster:newcomer SET name = '归档后新增', check = 'B-new', weight = 8888dec; DELETE test_roster:second;
    CREATE roster_meeting_event SET meeting = type::record($id), subject = test_roster:third, name = '晚到流水', kind = 'joined', connection = 'late',
      pass = (SELECT VALUE id FROM roster_meeting_pass WHERE meeting = type::record($id) LIMIT 1)[0], at = time::now() - 1h;`,
  { id, keys: { [poll.id]: "no" } }).collect();
  // 连续和并发点击。
  await service.archive(actor, id);
  await Promise.all([service.archive(actor, id), service.archive(actor, id)]);
  const again = await archiveRows(root, id);
  expect(again.votes).toEqual(first.votes);
  expect(again.attendance.map((row) => (row as { subject_id: string; attended: boolean })).map(({ subject_id, attended }) => [subject_id, attended]))
    .toEqual(first.attendance.map((row) => (row as { subject_id: string; attended: boolean })).map(({ subject_id, attended }) => [subject_id, attended]));
  expect(await service.voteReceipt(a.cookie, poll.id)).toEqual(receiptBefore);
  expect(await service.archiveConfig(database, id)).toMatchObject({ archived: true });
  expect((await savedTallies(root, id))[0]).toHaveLength(1);
  expect(await evidence.status(database, id)).toEqual(sealed);

  // 归档表被改坏时可按固定依据恢复；依据被改动时停止。
  expect(first.votes).toHaveLength(2);
  const [damaged] = await root.query<[unknown[]]>("UPDATE ent_test_votes SET count = 99, weight = 99 WHERE poll_id = $poll;", { poll: poll.id }).collect();
  expect(damaged).toHaveLength(2);
  await service.archive(actor, id);
  expect((await archiveRows(root, id)).votes).toEqual(first.votes);
  await expect(root.query("DELETE roster_meeting_tally;").collect()).rejects.toThrow("append only");
  await root.query("REMOVE EVENT roster_meeting_tally_part_immutable ON TABLE roster_meeting_tally_part;").collect();
  await root.query("UPDATE roster_meeting_tally_part SET content = string::replace(content, '20', '21') WHERE meeting = type::record($id);", { id }).collect();
  await expect(service.archive(actor, id)).rejects.toEqual(refuses("meeting-archive-basis-changed"));
  expect((await archiveRows(root, id)).votes).toEqual(first.votes);
})), 60_000);

test.skipIf(!binary)("真实 fork：首次归档中断不算已归档，可按原规则重试", () => withFork(fork => withBallotFixture(fork, async ({
  root, service, jobs, actor, meeting, invite, publish,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter();
  const poll = await publish(id);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  // 写到一半失败：最后一步拒绝保存依据，整笔归档必须一起回滚。
  await root.query("DEFINE EVENT fixture_break ON TABLE roster_meeting_tally_part WHEN $event = 'CREATE' THEN { THROW 'fixture-interrupted'; };").collect();
  await service.end(actor, id);
  await jobs.resume();
  expect(await archiveRows(root, id)).toEqual({ votes: [], attendance: [] });
  expect(await savedTallies(root, id)).toEqual([[], []]);
  expect(await service.archiveConfig(database, id)).not.toHaveProperty("archived");
  await expect(service.archive(actor, id)).rejects.toBeDefined();
  expect(await savedTallies(root, id)).toEqual([[], []]);
  // 尚未归档，重试按当时的数据和规则计票。
  await setWeight(root, "first", 30);
  await root.query("REMOVE EVENT fixture_break ON TABLE roster_meeting_tally_part;").collect();
  await Promise.all([service.archive(actor, id), service.archive(actor, id)]);
  expect((await archivedVotes(root, poll.id)).tally).toEqual({ yes: [1, 30], no: [0, 0] });
  expect((await savedTallies(root, id))[0]).toHaveLength(1);
  await setWeight(root, "first", 31);
  await service.archive(actor, id);
  await jobs.resume();
  expect((await archivedVotes(root, poll.id)).tally).toEqual({ yes: [1, 30], no: [0, 0] });
})), 60_000);

test.skipIf(!binary)("真实 fork：旧格式归档重新生成时原样保留，统计行缺失则拒绝补算", () => withFork(fork => withBallotFixture(fork, async ({
  root, service, jobs, actor, meeting, invite, publish,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter();
  const poll = await publish(id);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await service.end(actor, id);
  await jobs.resume();
  await dropArchivedBasis(root);
  const before = await archiveRows(root, id);
  expect(before.votes).toHaveLength(2);
  await setWeight(root, "first", 5000);
  await service.archive(actor, id);
  await Promise.all([service.archive(actor, id), service.archive(actor, id)]);
  expect(await archiveRows(root, id)).toEqual(before);
  expect(await savedTallies(root, id)).toEqual([[], []]);
  expect((await service.voteReceipt(a.cookie, poll.id)).archivedCounted).toBe(true);
  const [removed] = await root.query<[unknown[]]>("DELETE ent_test_votes WHERE poll_id = $poll AND option = 'no' RETURN BEFORE;", { poll: poll.id }).collect();
  expect(removed).toHaveLength(1);
  await expect(service.archive(actor, id)).rejects.toEqual(refuses("meeting-archive-incomplete"));
})), 60_000);

type CorrectionInput = Parameters<RosterMeetingService["previewCorrection"]>[2];
const savedCorrections = async (root: Surreal, meeting: string) => (await root.query<[Array<{ version: number; digest: string }>]>(
  "SELECT version, digest FROM roster_meeting_correction WHERE meeting = type::record($meeting) ORDER BY version;", { meeting }).collect())[0];
async function correct(service: RosterMeetingService, actor: SfuActor, meeting: string, input: CorrectionInput, reason = "内部原因：复核笔录") {
  const { digest } = await service.previewCorrection(actor, meeting, input);
  return service.correctResult(actor, meeting, { ...input, reason, digest });
}

test.skipIf(!binary)("真实 fork：更正先预览、确认后才生效；回执只显示已更正和时间；旧版本保留，原存证包不变", () => withFork(fork => withBallotFixture(fork, async ({
  root, system, service, jobs, actor, evidence, query, meeting, invite, publish, ballots,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter(), b = await (await invite(id, "second")).enter();
  const poll = await publish(id);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await service.vote(b.cookie, poll.id, { option: "no" });
  const weigh = (subject: string, weight: number) => ({ voters: [{ action: "change" as const, subject: `test_roster:${subject}`, weight }] });
  // 会议未结束时不能更正。
  await expect(service.previewCorrection(actor, id, { baseVersion: 1, changes: weigh("first", 30) })).rejects.toEqual(refuses("meeting-correction-not-archived"));
  await service.end(actor, id);
  await jobs.resume();
  const original = await archiveRows(root, id), originalTally = await savedTallies(root, id);
  const sealed = await evidence.status(database, id);
  const packed = await evidence.pendingArtifact(database, id, "tally-notices.json");
  const votesBefore = await ballots(poll.id);
  expect((await service.voteReceipt(a.cookie, poll.id)).correctedAt).toBeFalsy();

  // 归档后名册改动不进入更正，只采用管理员逐项填写的内容。
  await setWeight(root, "second", 9999);
  const input = { baseVersion: 1, changes: { voters: [...weigh("first", 30).voters, { action: "add" as const, name: "补登人员", weight: 5, attended: true }] } };
  const preview = await service.previewCorrection(actor, id, input);
  expect(preview.polls).toMatchObject([{ id: poll.id,
    before: { outcome: "failed", basis: { approveWeight: 7.25, totalUnsecuredWeight: 18.75, totalAttendees: 2 } },
    after: { outcome: "failed", basis: { approveWeight: 30, totalUnsecuredWeight: 46.5, totalAttendees: 3 } } }]);
  expect(await archiveRows(root, id)).toEqual(original);
  expect(await savedCorrections(root, id)).toEqual([]);
  // 确认的内容与预览不一致时不生效。
  await expect(service.correctResult(actor, id, { baseVersion: 1, changes: weigh("first", 31), reason: "x", digest: preview.digest }))
    .rejects.toEqual(refuses("meeting-correction-preview-changed"));

  const saved = await service.correctResult(actor, id, { ...input, reason: "内部原因：复核笔录", digest: preview.digest });
  expect(saved.version).toBe(2);
  const corrected = await archivedVotes(root, poll.id);
  expect(corrected.tally).toEqual({ yes: [1, 30], no: [1, 11.5] });
  expect(corrected.notice).toMatchObject({ kind: "corrected", tallyNoticeText: "结果已更正", correctedAt: saved.correctedAt });
  // 更正沿用同一组归档行，仅新增补登人员的签到行；选票一字未动。
  const rowIds = (rows: unknown[]) => rows.map((row) => String((row as { id: RecordId }).id));
  const after = await archiveRows(root, id);
  expect(rowIds(after.votes)).toEqual(rowIds(original.votes));
  expect(after.attendance).toHaveLength(original.attendance.length + 1);
  expect(after.attendance).toContainEqual(expect.objectContaining({ subject_id: "correction:2:2", name: "补登人员", attended: true }));
  expect(await ballots(poll.id)).toEqual(votesBefore);

  // 回执和参会端：最新版口径、已更正、更正时间，没有更正人和原因。
  const receipt = await service.voteReceipt(a.cookie, poll.id);
  expect(receipt).toMatchObject({ correctedAt: saved.correctedAt, voterStanding: { votingWeight: 30 }, label: "同意", archivedCounted: true });
  const session = await service.session(a.cookie, true);
  expect(session.polls).toMatchObject([{ correctedAt: saved.correctedAt }]);
  for (const shown of [receipt, session]) for (const secret of ["复核笔录", "Fixture host", "fixture-admin"]) expect(JSON.stringify(shown)).not.toContain(secret);

  // 旧版本可查，不能改也不能删；归档重新生成沿用最新版本。
  await service.archive(actor, id);
  await Promise.all([service.archive(actor, id), service.archive(actor, id)]);
  expect((await archivedVotes(root, poll.id)).rows).toEqual(corrected.rows);
  expect(await savedTallies(root, id)).toEqual(originalTally);
  const second = await correct(service, actor, id, { baseVersion: 2, changes: { voters: [{ action: "remove", subject: "test_roster:second" }] } }, "第二次");
  expect(second.version).toBe(3);
  expect((await archivedVotes(root, poll.id)).tally).toEqual({ yes: [1, 30], no: [0, 0] });
  expect(await service.voteReceipt(b.cookie, poll.id)).toMatchObject({ archivedCounted: false, voterStanding: undefined, label: "不同意" });
  await jobs.resume();
  await jobs.resume();
  const versions = await service.corrections(database, id);
  expect(versions).toMatchObject([
    { version: 2, reason: "内部原因：复核笔录", correctedByName: "Fixture host", correctedBy: "fixture-admin", evidence: { recorded: true, root: sealed.root }, polls: preview.polls },
    { version: 3, reason: "第二次", evidence: { recorded: true, root: sealed.root }, polls: [{ before: preview.polls[0]!.after }] },
  ]);
  for (const change of ["UPDATE roster_meeting_correction SET reason = '篡改';", "DELETE roster_meeting_correction;", "DELETE roster_meeting_tally;"]) {
    await expect(root.query(change).collect()).rejects.toThrow("append only");
  }
  expect(await (await query(database)).query("SELECT * FROM roster_meeting_correction;")).toEqual([[]]);

  // 原存证包和可信根不变，更正另存并写明对应的原包与版本。
  expect(await evidence.status(database, id)).toEqual(sealed);
  expect(await evidence.pendingArtifact(database, id, "tally-notices.json")).toEqual(packed);
  expect(await service.correctionEvidence(database, id, 2)).toMatchObject({ version: 2, digest: (await savedCorrections(root, id))[0]!.digest,
    originalPackage: { root: sealed.root, sealedAt: sealed.sealedAt, tallyVersion: 1 },
    correction: { basedOnVersion: 1, baseDigest: (originalTally[0] as Array<{ digest: string }>)[0]!.digest, reason: "内部原因：复核笔录" } });
  await expect(service.correctionEvidence(database, id, 4)).rejects.toEqual(refuses("meeting-correction-record-missing"));

  // 工作区保全期间存证包和更正记录都不能删；解除后一并删除，数据库内的版本仍可查。
  const hold = (enabled: boolean) => system.query("UPDATE workspace SET hosted_retention_hold = $enabled WHERE db_name = $database;", { enabled, database }).collect();
  const confirm = async () => (await evidence.deletionConfirmation(database, id, "fixture-admin")).confirmation;
  const confirmation = await confirm();
  await hold(true);
  await expect(evidence.deleteSealed(database, id, "fixture-admin", confirmation)).rejects.toEqual(refuses("meeting-evidence-held"));
  expect(await service.corrections(database, id)).toEqual(versions);
  await hold(false);
  await evidence.deleteSealed(database, id, "fixture-admin", await confirm());
  await expect(service.correctionEvidence(database, id, 2)).rejects.toEqual(refuses("meeting-evidence-deleted"));
  expect(await service.corrections(database, id)).toEqual(versions.map((version) => ({ ...version, evidence: { recorded: false, deletion: "complete" } })));
})), 60_000);

test.skipIf(!binary)("真实 fork：并发或基于旧版本的更正被拒绝；到期、退款停用不能更正，续费后可以", () => withFork(fork => withBallotFixture(fork, async ({
  root, system, service, jobs, actor, query, meeting, invite, publish, setUntil, project,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter();
  const poll = await publish(id);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await service.end(actor, id);
  await jobs.resume();
  const weigh = (weight: number) => ({ voters: [{ action: "change" as const, subject: "test_roster:first", weight }] });
  const attempts = await Promise.all([21, 22, 23].map(async (weight) => {
    const input = { baseVersion: 1, changes: weigh(weight) };
    return { ...input, reason: `并发 ${weight}`, digest: (await service.previewCorrection(actor, id, input)).digest };
  }));
  // 两个后端实例同时提交，由数据库裁决。
  const peer = new RosterMeetingService({ getPepper: () => pepper, getSession: query, resolveWorkspace: async () => ({ dbName: database }), readQuota: db => new SurrealNativeQuotaClient(root).info(db) });
  const results = await Promise.allSettled([service.correctResult(actor, id, attempts[0]!), peer.correctResult(actor, id, attempts[1]!), service.correctResult(actor, id, attempts[2]!),
    service.archive(actor, id)]);
  const corrections = results.slice(0, 3);
  expect(corrections.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  for (const result of corrections) if (result.status === "rejected") expect(result.reason).toEqual(refuses("meeting-correction-stale"));
  expect(results[3]!.status).toBe("fulfilled");
  const [kept] = await savedCorrections(root, id);
  const winner = [21, 22, 23][corrections.findIndex(({ status }) => status === "fulfilled")]!;
  expect((await archivedVotes(root, poll.id)).tally.yes).toEqual([1, winner]);
  await expect(service.previewCorrection(actor, id, { baseVersion: 1, changes: weigh(50) })).rejects.toEqual(refuses("meeting-correction-stale"));

  // 不认识更正的旧版后端用首次归档的依据重写时，由数据库拒绝。
  const [[tally]] = await savedTallies(root, id) as [[{ digest: string }], unknown[]];
  const old = await callRosterGateway(await query(database), "archive", { meeting: new StringRecordId(id), mode: "write", entries: [], subjects: [],
    attendance: { id: new RecordId("sheet", "attendance"), table: "ent_test_attendance" }, vote: { id: new RecordId("sheet", "votes"), table: "ent_test_votes" }, tally: { digest: tally!.digest, parts: [] } });
  expect(old.status).toBe(409);

  const input = { baseVersion: 2, changes: weigh(60) };
  const { digest } = await service.previewCorrection(actor, id, input);
  const denied = async () => {
    await expect(service.previewCorrection(actor, id, input)).rejects.toEqual(refuses("workspace-read-only"));
    await expect(service.correctResult(actor, id, { ...input, reason: "停用期间", digest })).rejects.toEqual(refuses("workspace-read-only"));
    // 绕过后端检查时，数据库在同一事务内仍会拒绝。
    await expect(peer.correctResult(actor, id, { ...input, reason: "停用期间", digest })).rejects.toEqual(refuses("workspace-read-only"));
    expect(await savedCorrections(root, id)).toEqual([kept!]);
  };
  await setUntil("time::now()");
  await denied();
  expect(await service.corrections(database, id)).toHaveLength(1);
  await setUntil("time::now()+1h");
  // 退款、拒付停用，之后恢复订阅。
  for (const reason of ["refund", "chargeback"]) {
    await system.query("UPDATE quota_subscription_item:ballot SET status='ended', ended_reason=$reason, effective_until=time::now();", { reason }).collect();
    await project();
    await denied();
    await system.query("UPDATE quota_subscription_item:ballot SET status='active', ended_reason=NONE;").collect();
    await setUntil("time::now()+1h");
  }
  expect((await service.correctResult(actor, id, { ...input, reason: "续费后", digest })).version).toBe(3);
  expect((await archivedVotes(root, poll.id)).tally.yes).toEqual([1, 60]);
})), 60_000);

test.skipIf(!binary)("真实 fork：按到期前快照计票的会议可更正并注明偏离；封存前的更正在封存后补存", () => withFork(fork => withBallotFixture(fork, async ({
  root, service, jobs, actor, evidence, meeting, invite, publish, setUntil,
}) => {
  const id = await meeting();
  const a = await (await invite(id, "first")).enter(), b = await (await invite(id, "second")).enter();
  const poll = await publish(id);
  await setUntil("time::now()");
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await setUntil("time::now()+1h");
  await setWeight(root, "first", 99);
  await service.vote(b.cookie, poll.id, { option: "no" });
  await root.query("UPDATE type::record($id) SET status = 'closed', ended_at = time::now();", { id }).collect();
  await service.archive(actor, id);
  expect((await archivedVotes(root, poll.id)).tally).toEqual({ yes: [1, 7.25], no: [1, 11.5] });
  expect(await evidence.hasRoot(database, id)).toBe(false);
  await correct(service, actor, id, { baseVersion: 1, changes: { voters: [{ action: "change", subject: "test_roster:second", weight: 2 }] } });
  const corrected = await archivedVotes(root, poll.id);
  // 只改了第二人；第一人仍为到期前的权重。
  expect(corrected.tally).toEqual({ yes: [1, 7.25], no: [1, 2] });
  expect(corrected.notice).toMatchObject({ kind: "corrected_snapshot", tallyNoticeText: "结果已更正，已偏离到期前快照" });
  expect(corrected.notice!.capturedAt).toBeDefined();
  const basis = await service.votingBasis(database, id);
  expect(basis.frozen[0]!.voters.find(({ subject }) => subject === "test_roster:second")!.votingWeight).toBe("2");
  expect(basis.archived!.correction).toMatchObject({ version: 2 });
  await jobs.resume();
  expect((await service.corrections(database, id))[0]!.evidence).toEqual({ recorded: false });

  await service.queueEvidence(database, id);
  await jobs.resume();
  await jobs.resume();
  const { root: sealedRoot } = await evidence.status(database, id);
  expect((await service.corrections(database, id))[0]!.evidence).toEqual({ recorded: true, root: sealedRoot });
  // 原包固定为首次归档的结果。
  const notices = JSON.parse((await evidence.pendingArtifact(database, id, "tally-notices.json"))!.toString("utf8")) as { tallyNotices: TallyNotice[] };
  expect(notices.tallyNotices).toMatchObject([{ kind: "snapshot_changed", differences: expect.arrayContaining([expect.objectContaining({ subject: "test_roster:first", counted: { weight: 7.25 } })]) }]);
})), 60_000);

test.skipIf(!binary)("真实 fork：只有管理员能更正，原因必填，不接受投票选择；线下票只能补录到分组表决；旧格式归档拒绝更正", () => withFork(fork => withBallotFixture(fork, async ({
  root, service, jobs, actor, meeting, invite, publish,
}) => {
  const id = await meeting();
  await root.query("UPDATE test_roster:first SET reorg_group_summary = '普通债权: 10'; UPDATE test_roster:second SET reorg_group_summary = '职工债权: 8';").collect();
  const a = await (await invite(id, "first")).enter();
  const poll = await publish(id);
  await service.vote(a.cookie, poll.id, { option: "yes" });
  await service.end(actor, id);
  await jobs.resume();

  let role: "admin" | "participant" = "admin";
  const app = new Hono<AppBindings>().onError(handleError).route("/", createMeetingRosterRoutes({ service, origin,
    workspaceScope: { hasCurrentAdminScope: async () => role === "admin" } as unknown as Parameters<typeof createMeetingRosterRoutes>[0]["workspaceScope"],
    requireUser: () => async (c, next) => { c.set("user", { subject: "route-admin", rawToken: "fixture", raw: { db: database, ac: role, name: "路由管理员", exp: Date.now() / 1000 + 600 } } as never); await next(); },
  }));
  const base = `${admin}/${encodeURIComponent(id)}/corrections`;
  const post = (path: string, body: unknown) => app.request(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const weigh = { voters: [{ action: "change", subject: "test_roster:first", weight: 30 }] };
  role = "participant";
  for (const response of [await app.request(base), await post("/preview", { baseVersion: 1, changes: weigh }), await post("", { baseVersion: 1, changes: weigh, reason: "x", digest: "0".repeat(64) })]) {
    expect(response.status).toBe(403);
  }
  role = "admin";
  const previewed = await (await post("/preview", { baseVersion: 1, changes: weigh })).json() as { digest: string };
  for (const body of [{ baseVersion: 1, changes: weigh, digest: previewed.digest }, { baseVersion: 1, changes: weigh, reason: "  ", digest: previewed.digest },
    { baseVersion: 1, changes: { ...weigh, ballots: [{ subject: "test_roster:first", option: "no" }] }, reason: "x", digest: previewed.digest },
    { baseVersion: 1, changes: { voters: [{ ...weigh.voters[0], option: "no" }] }, reason: "x", digest: previewed.digest }]) {
    expect((await post("", body)).status).toBe(400);
  }
  expect(await savedCorrections(root, id)).toEqual([]);

  const offlineBallots = { [poll.id]: { approveCount: 1, approveAmount: 8, nonApproveCount: 0, nonApproveAmount: 0, reference: "职代会决议" } };
  const misplaced = await post("/preview", { baseVersion: 1, changes: { offlineBallots } });
  expect([misplaced.status, ((await misplaced.json()) as { error: { code: string } }).error.code]).toEqual([400, "meeting-correction-offline-not-allowed"]);
  // 首次归档按一般决议计票；更正为分组表决并补登份额后，才能补录职工组线下票。
  const changes = { rules: { threshold: "reorganization_grouped" }, offlineBallots,
    voters: [{ action: "change", subject: "test_roster:first", groups: { ordinary: 10 } }, { action: "change", subject: "test_roster:second", groups: { employee: 8 } }] };
  const grouped = await (await post("/preview", { baseVersion: 1, changes })).json() as { digest: string; polls: unknown[] };
  expect(grouped.polls).toMatchObject([{ after: { threshold: "reorganization_grouped", outcome: "passed", offline: { reference: "职代会决议" } } }]);
  expect((await post("", { baseVersion: 1, changes, reason: "补录", digest: grouped.digest })).status).toBe(201);
  expect((await archivedVotes(root, poll.id)).notice).toMatchObject({ kind: "corrected", offlineBackfilled: true });
  const stale = await post("", { baseVersion: 1, changes, reason: "补录", digest: grouped.digest });
  expect([stale.status, ((await stale.json()) as { error: { code: string } }).error.code]).toEqual([409, "meeting-correction-stale"]);
  expect(await (await app.request(base)).json()).toMatchObject({ versions: [{ version: 2, correctedByName: "路由管理员", offlineBackfilled: [poll.id] }] });
  expect((await app.request(`${base}/2/evidence`)).status).toBe(200);

  const legacy = await meeting();
  const voter = await (await invite(legacy, "first")).enter();
  const oldPoll = await publish(legacy);
  await service.vote(voter.cookie, oldPoll.id, { option: "yes" });
  await service.end(actor, legacy);
  await jobs.resume();
  await jobs.resume();
  await dropArchivedBasis(root);
  await expect(service.previewCorrection(actor, legacy, { baseVersion: 1, changes: { rules: { threshold: "special" } } })).rejects.toEqual(refuses("meeting-correction-unsupported"));
})), 60_000);
