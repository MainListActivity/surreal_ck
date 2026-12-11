// 真实 fork SurrealDB + 真实 InviteService/SurrealInviteAuditStore 上验证测试物料自助。
// 只替身外部依赖：IdP、建库器、产品权益与 AI 额度；登记、对账、续跑、清理与 reaper 全部真实执行。
// 逐条复现评审场景：续跑时 IdP 报复用、跨日续跑、建出用户后失败、同步窗完成后登记失败、
// 加入他人测试 workspace 后清理、清理后不复活、未登录成员（subject = NONE）不拖住 reaper。
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime, QueryError, StringRecordId, Surreal, jsonify } from "surrealdb";

import { createNativeMeetingBatchRunner, sweepNativeMeetingWorkspaces } from "../db/native-meeting-gc";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION } from "../env";
import { HttpIdpAdminClient } from "../invitations/idp-admin-client";
import { InviteService } from "../invitations/invite-service";
import { SurrealInviteAuditStore } from "../invitations/invite-store";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { stableSha256 } from "../quota/canonical";
import type { Queryable } from "../test-subjects/store";
import { runFailedTestKitInvitationReaper } from "../test-subjects/reaper";
import { TestKitService, type TestKitActor, type TestKitDeps } from "./service";
import { createWorkspaceCreator } from "../workspaces/create-workspace";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR } from "../workspaces/provisioning-conflict";

const RUN_INTEGRATION = process.env.RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const testTiKV = process.env.SURREAL_TEST_KIT_TIKV === "1";

const AGENT: TestKitActor = { subject: "agent-arch", kind: "agent", capabilities: ["test.provision"] };
const OTHER_AGENT: TestKitActor = { subject: "agent-other", kind: "agent", capabilities: ["test.provision"] };
const A = "7e183d2f-0000-4000-8000-00000000000a";
const DAY = 86_400_000;
const MAX_ACTIVE = 10;

let endpoint = "";
let workingDirectory = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let db: Surreal | undefined;

// ---- 外部依赖替身 ----
const idpUsers = new Map<string, { id: string; email: string; displayName: string; status: string }>();
const cancellationProofs = new Map<string, string>();
let assignBehaviour: "ok" | "hang" | "fail" | "conflict" = "ok";
let clockOffset = 0;

function rows(result: unknown): Record<string, unknown>[] {
  const value = Array.isArray(result) ? jsonify(result[0]) : undefined;
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  return typeof value === "object" && value !== null ? [value as Record<string, unknown>] : [];
}
const q = async (sql: string, params?: Record<string, unknown>) => rows(await db!.query(sql, params));
const queryClient = (): Queryable => ({ query: async (sql, params) => await db!.query(sql, params) });

const fakeIdp = {
  async ensureUser(input: { email: string; displayName: string; cancellationToken?: string }) {
    const email = input.email.toLowerCase();
    const existing = idpUsers.get(email);
    if (existing) return { user: existing, created: false, activationUrl: null };
    const user = { id: `sub-${email.split("+")[1]!.split("@")[0]}`, email, displayName: input.displayName, status: "pending" };
    idpUsers.set(email, user);
    if (input.cancellationToken) cancellationProofs.set(input.cancellationToken, email);
    return { user, created: true, activationUrl: `https://auth.example/activate/${user.id}` };
  },
  async findUserByEmail(email: string) { return idpUsers.get(email.toLowerCase()) ?? null; },
  setUserStatus(email: string, status: string) {
    const u = idpUsers.get(email.toLowerCase());
    if (u) u.status = status;
  },
  async disableUser(userId: string) {
    // 与 HttpIdpAdminClient.disableUser 语义一致：查无此人幂等成功（开户中断无物可禁）
    for (const u of idpUsers.values()) if (u.id === userId) { u.status = "disabled"; return; }
  },
  async cancelProvision(token: string) {
    const email = cancellationProofs.get(token);
    if (email) idpUsers.delete(email);
    cancellationProofs.delete(token);
  },
};

function inviteService(opts: Partial<Pick<ConstructorParameters<typeof InviteService>[0], "syncWindowMs" | "staleProcessingMs" | "workspaceCreator" | "idp">> = {}) {
  return new InviteService({
    idp: async () => fakeIdp as never,
    workspaceCreator: {
      async createWorkspace(input: { subject: string; email: string; slug: string; name: string }) {
        const taken = await q(`SELECT owner_subject FROM workspace WHERE slug = $slug;`, { slug: input.slug });
        if (taken.length > 0) return { kind: "slug-conflict" };
        const dbName = `ws_${input.slug.replaceAll("-", "_")}`;
        await db!.query(
          `CREATE workspace CONTENT { slug: $slug, name: $name, db_name: $dbName, owner_subject: $subject, status: "active" };
           INSERT INTO user_workspace_index { subject: $subject, email: $email, workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1), db_name: $dbName, role: "admin" };
           DEFINE DATABASE IF NOT EXISTS ${dbName};`,
          { slug: input.slug, name: input.name, dbName, subject: input.subject, email: input.email },
        );
        return { kind: "created", dbName };
      },
    } as never,
    products: {
      async assign(actor, input) {
        if (assignBehaviour === "hang") return await new Promise<never>(() => {});
        if (assignBehaviour === "fail") throw new Error("entitlement backend down");
        if (assignBehaviour === "conflict") {
          const store = new SurrealProductEntitlementStore(async () => ({
            async query(sql, params) {
              if (assignBehaviour === "conflict") {
                assignBehaviour = "ok";
                throw { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
              }
              return await db!.query(sql, params);
            },
          }));
          const [workspace] = await q("SELECT id FROM workspace WHERE slug = $slug;", { slug: input.workspaceSlug });
          expect(await store.insertAudit({
            actor: actor.subject, action: "assign", idempotencyKey: input.idempotencyKey,
            reason: input.reason, requestDigest: stableSha256(input.idempotencyKey),
            workspaceId: String(workspace?.id), entitlementId: null, productPlanRevisionId: null,
          })).toBe("ok");
        }
        return {} as never;
      },
    },
    allowance: {
      async balance() { return { buckets: [] } as never; },
      async grant() { return { bucket: null } as never; },
    },
    store: new SurrealInviteAuditStore(async () => queryClient() as never),
    defaultProductRevision: async () => "product_plan_revision:pro_trial",
    ...opts,
  });
}

function kit(invites: TestKitDeps["invites"] = inviteService(), getSystemDb: TestKitDeps["getSystemDb"] = async () => queryClient(), disableIdpUser: ((userId: string) => Promise<void>) | undefined, dropDatabaseOverride?: (name: string) => Promise<void>) {
  return new TestKitService({
    invites,
    members: {
      // 与真实 MemberManager 一致：预加入成员的索引行 subject 为 NONE，首次登录才按邮箱回填。
      async addMember(input) {
        await db!.query(
          `INSERT INTO user_workspace_index { subject: NONE, email: $email, workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1), db_name: (SELECT VALUE db_name FROM ONLY workspace WHERE slug = $slug LIMIT 1), role: "participant" };`,
          { email: input.email, slug: input.slug },
        );
        return { kind: "added" };
      },
    },
    getSystemDb,
    idpFindUser: async (email) => { const u = await fakeIdp.findUserByEmail(email); return u ? { id: u.id } : null; },
    reaperDeps: async () => ({
      systemDb: queryClient(),
      dropDatabase: dropDatabaseOverride ?? (async (name: string) => { await db!.query(`REMOVE DATABASE IF EXISTS ${name};`); }),
      cancelIdpProvision: fakeIdp.cancelProvision, disableIdpUser: disableIdpUser ?? fakeIdp.disableUser.bind(fakeIdp),
      log: () => {},
    }),
    emailPattern: "kit[+][a-z0-9-]+@example[.]com",
    maxActive: MAX_ACTIVE,
    now: () => new Date(Date.now() + clockOffset),
  });
}

const provisionArgs = (name: string) => ({ email: `kit+${name}@example.com`, displayName: name, workspaceSlug: `kit-${name}` });
const subjectRow = async (subject: string) => (await q(`SELECT origin, expires_at FROM test_subject WHERE subject = $subject;`, { subject }))[0];
const databases = async () => Object.keys(((await q(`INFO FOR NS;`))[0]?.databases ?? {}) as Record<string, unknown>);
const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: { code?: string }) => error.code ?? String(error));

describe("test kit on real fork SurrealDB with the real invite service", () => {
  beforeAll(async () => {
    if (!RUN_INTEGRATION) return;
    if (testTiKV) {
      const tikvHttp = process.env.SURREAL_TEST_KIT_TIKV_HTTP ?? "http://127.0.0.1:18000";
      const capability = await fetch(`${tikvHttp}/capabilities`, { redirect: "error" });
      if (!capability.ok) throw new Error("TiKV candidate is not reachable");
      const { storage } = await capability.json() as { storage?: { backend?: string; ready?: boolean } };
      if (storage?.backend !== "tikv" || storage.ready !== true) throw new Error("Expected a ready TiKV candidate");
      endpoint = tikvHttp.replace(/^http/, "ws");
    } else {
      workingDirectory = await mkdtemp(join(tmpdir(), "surreal-ck-test-kit-"));
      const port = await (async () => await new Promise<number>((resolve, reject) => {
        const listener = createServer();
        listener.once("error", reject);
        listener.listen(0, "127.0.0.1", () => {
          const address = listener.address();
          if (!address || typeof address === "string") { listener.close(); reject(new Error("no port")); return; }
          listener.close((error) => (error ? reject(error) : resolve(address.port)));
        });
      }))();
      endpoint = `ws://127.0.0.1:${port}`;
      server = Bun.spawn(
        [surrealBinary, "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`,
          "--user", "root", "--pass", "root", `rocksdb:${join(workingDirectory, "data")}`],
        { cwd: workingDirectory, stdout: "ignore", stderr: "inherit" },
      );
      for (let attempt = 0; ; attempt += 1) {
        const ready = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
          .then((response) => response.ok, () => false);
        if (ready) break;
        if (server.exitCode !== null || attempt === 29) throw new Error("RocksDB fixture did not start");
        await Bun.sleep(1000);
      }
    }
    db = new Surreal();
    await db.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" } });
    await db.use({ namespace: "main", database: "_system" });
    const migrationsUrl = new URL("../../../shared/sql/system/", import.meta.url);
    for (const migration of (await readdir(migrationsUrl)).filter((e) => /^\d{3}-.+\.surql$/u.test(e)).sort()) {
      await db.query(await readFile(new URL(migration, migrationsUrl), "utf8"));
    }
    // 运营登记的测试账号 A 与其测试 workspace（signal-test-1113 的形状）
    await db.query(`
      INSERT INTO workspace { id: workspace:a, slug: "signal-test-a", name: "A", db_name: "ws_signal_test_a", owner_subject: "${A}", status: "active", test_expires_at: <datetime>$exp };
      INSERT INTO user_workspace_index { subject: "${A}", email: "ops-a@example.com", workspace: workspace:a, db_name: "ws_signal_test_a", role: "admin" };
      INSERT INTO test_subject { subject: "${A}", email: "ops-a@example.com", expires_at: <datetime>$exp, origin: "ops" };
      DEFINE DATABASE ws_signal_test_a;
    `, { exp: new DateTime(new Date(Date.now() + 20 * DAY)) });
  }, 180_000);

  afterAll(async () => {
    try { await db?.close(); } catch { /* noop */ }
    if (server) {
      server.kill();
      await server.exited;
    }
    if (workingDirectory) await rm(workingDirectory, { recursive: true, force: true });
  });

  beforeEach(() => { assignBehaviour = "ok"; clockOffset = 0; });

  localTest("049：test.provision 能力可写入，开通行带清理标记字段", async () => {
    await db!.query(`
      INSERT INTO platform_operator { subject: "agent-arch", display_name: "测试物料 agent", status: "active", kind: "agent" };
      INSERT INTO platform_operator_capability { operator: (SELECT VALUE id FROM ONLY platform_operator WHERE subject = "agent-arch" LIMIT 1), capability: "test.provision", status: "active", granted_by_subject: "t" };
    `);
    expect((await q(`SELECT VALUE capability FROM platform_operator_capability;`)) as unknown[]).toContain("test.provision");
  });

  localTest("开通：登记 30 天测试主体、标记 workspace、一次性链接；同邮箱重复调用幂等", async () => {
    const invites = inviteService();
    const out = await kit({
      provision: invites.provision.bind(invites),
      get: invites.get.bind(invites),
      async collect(key, options) {
        expect(await invites.collect(key)).toBeNull();
        expect(await invites.resend({ subject: "operator", capabilities: ["subscription.manage"] }, key)).toBeNull();
        return invites.collect(key, options);
      },
    }).provision(AGENT, provisionArgs("b"));
    expect(out).toMatchObject({ status: "completed", subject: "sub-b", activationUrl: "https://auth.example/activate/sub-b" });
    expect((await subjectRow("sub-b"))?.origin).toBe("test-kit:agent-arch");
    expect((await q(`SELECT test_origin FROM workspace WHERE slug = "kit-b";`))[0]?.test_origin).toBe("test-kit:agent-arch");
    const again = await kit().provision(AGENT, provisionArgs("b")) as Record<string, unknown>;
    expect(again).toMatchObject({ status: "completed", subject: "sub-b", activationUrl: null });
    expect(await q(`SELECT * FROM ops_invitation WHERE email = "kit+b@example.com";`)).toHaveLength(1);
  });

  localTest("旧版开通中断：超过阈值后 status 收养已建出的用户", async () => {
    assignBehaviour = "hang";
    const first = await kit(inviteService({ syncWindowMs: 50 })).provision(AGENT, provisionArgs("stuck")) as Record<string, unknown>;
    expect(first.status).toBe("processing");
    expect((await kit().list(AGENT)).inFlight.map((r) => r.email)).toEqual(["kit+stuck@example.com"]);
    expect((await q(`SELECT VALUE idp_user_id FROM ops_invitation WHERE email = "kit+stuck@example.com";`))[0]).toBe("sub-stuck");
    await db!.query(`UPDATE ops_invitation SET test_kit_managed = NONE WHERE email = "kit+stuck@example.com";`);

    assignBehaviour = "ok";
    clockOffset = 2 * DAY;
    const out = await kit().status(AGENT, { email: "kit+stuck@example.com" }) as Record<string, unknown>;
    expect(out.status).toBe("failed");
    const created = (await q(`SELECT VALUE created_at FROM ops_invitation WHERE email = "kit+stuck@example.com";`))[0];
    const expires = (await subjectRow("sub-stuck"))?.expires_at;
    expect((await subjectRow("sub-stuck"))?.origin).toBe("test-kit:agent-arch");
    expect(Date.parse(String(expires)) - Date.parse(String(created))).toBe(30 * DAY);
    expect((await q(`SELECT test_expires_at FROM workspace WHERE slug = "kit-stuck";`))[0]?.test_expires_at).toBeTruthy();
    expect((await kit().list(AGENT)).inFlight).toEqual([]);
  });

  localTest("仍在运行的开通不因超过阈值而被清理，可以正常完成", async () => {
    let release: () => void = () => {};
    assignBehaviour = "ok";
    const slow = inviteService({ syncWindowMs: 50 });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // 让工作区创建卡在门上：先过同步窗返回 processing
    const original = (slow as unknown as { deps: { workspaceCreator: { createWorkspace: (i: unknown) => Promise<unknown> } } }).deps.workspaceCreator;
    const create = original.createWorkspace.bind(original);
    original.createWorkspace = async (input) => { await gate; return create(input); };
    expect((await kit(slow).provision(AGENT, provisionArgs("late")) as Record<string, unknown>).status).toBe("processing");

    clockOffset = 2 * DAY;
    await runFailedTestKitInvitationReaper({
      systemDb: queryClient(),
      dropDatabase: async () => { throw new Error("fixture cleanup must not run"); },
      cancelIdpProvision: fakeIdp.cancelProvision, disableIdpUser: fakeIdp.disableUser.bind(fakeIdp),
      now: () => new Date(Date.now() + clockOffset),
    });
    expect(await kit().status(AGENT, { email: "kit+late@example.com" })).toMatchObject({ status: "processing", activationUrl: null });
    expect(await subjectRow("sub-late")).toBeUndefined();

    release();
    for (let i = 0; i < 50 && (await q(`SELECT VALUE status FROM ops_invitation WHERE email = "kit+late@example.com";`))[0] !== "completed"; i += 1) await Bun.sleep(50);
    const after = await kit().status(AGENT, { email: "kit+late@example.com" }) as Record<string, unknown>;
    expect(after).toMatchObject({ status: "completed", activationUrl: "https://auth.example/activate/sub-late" });
    expect((await q(`SELECT test_expires_at FROM workspace WHERE slug = "kit-late";`))[0]?.test_expires_at).toBeTruthy();
  });

  localTest("进程重启遗留的过期处理中记录由 reaper 撤销，即使 IdP 用户 ID 未写回", async () => {
    const email = "kit+interrupted@example.com";
    const token = crypto.randomUUID();
    const key = `test-kit:${stableSha256(email).slice(0, 32)}`;
    const store = new SurrealInviteAuditStore(async () => queryClient() as never);
    await store.claim({
      execution: { id: crypto.randomUUID(), deadline: new Date(Date.now() - 1000) },
      recordId: `ops_invitation:${stableSha256(key).slice(0, 40)}`,
      idempotencyKey: key, operatorSubject: AGENT.subject, authorizedCapability: "subscription.manage",
      email, displayName: "Interrupted", workspaceSlug: "interrupted", workspaceName: "Interrupted",
      planKey: "trial", reason: "fixture", requestDigest: stableSha256("interrupted"), testKitCancellationToken: token,
    });
    await fakeIdp.ensureUser({ email, displayName: "Interrupted", cancellationToken: token });
    expect(await kit().status(AGENT, { email })).toMatchObject({ status: "processing", activationUrl: null });
    await runFailedTestKitInvitationReaper({
      systemDb: queryClient(), dropDatabase: async () => { throw new Error("no workspace to remove"); },
      cancelIdpProvision: fakeIdp.cancelProvision, disableIdpUser: fakeIdp.disableUser.bind(fakeIdp), now: () => new Date(Date.now() + DAY), log: () => {},
    });
    expect(await fakeIdp.findUserByEmail(email)).toBeNull();
    expect(await kit().status(AGENT, { email })).toMatchObject({ status: "failed", activationUrl: null });
  });

  localTest("旧 managed 邀请保留产物；仅经归属核验隔离后可用同一键重投", async () => {
    const approveSql = await readFile(new URL("../../../docs/runbooks/approve-legacy-test-kit-repair.surql", import.meta.url), "utf8");
    const reaper = () => runFailedTestKitInvitationReaper({
      systemDb: queryClient(),
      dropDatabase: async () => { throw new Error("legacy database must not be removed"); },
      cancelIdpProvision: fakeIdp.cancelProvision, disableIdpUser: fakeIdp.disableUser.bind(fakeIdp), log: () => {},
    });
    for (const name of ["legacy-processing", "legacy-interrupted", "legacy-idp-503", "legacy-slug-race", "legacy-expired"]) {
      const actor = name === "legacy-processing" || name === "legacy-interrupted"
        ? AGENT : { ...AGENT, subject: "agent-repair-faults" };
      const args = provisionArgs(name);
      const key = `test-kit:${stableSha256(args.email).slice(0, 32)}`;
      const recordId = `ops_invitation:${stableSha256(key).slice(0, 40)}`;
      const invite = new StringRecordId(recordId);
      const workspace = new StringRecordId(`workspace:${name.replaceAll("-", "_")}`);
      const token = crypto.randomUUID();
      const { user, activationUrl } = await fakeIdp.ensureUser({ ...args, cancellationToken: token });
      const original = args.workspaceSlug;
      const quarantine = `quarantine-${name}`;
      const database = `ws_old_${name.replaceAll("-", "_")}`;
      const interrupted = name === "legacy-interrupted";
      const reason = `test-kit: agent ${actor.subject} 自助开通测试账号`;
      const request = {
        ...args, workspaceName: args.displayName, planKey: "trial", productPlanRevisionId: null,
        quotaPlanRevisionId: DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION,
        aiAllowance: { amount: 100, expiresAt: new Date(Date.now() + 30 * DAY).toISOString(), label: "测试物料 AI 额度" },
        reason,
      };
      const digest = stableSha256(JSON.stringify(request));
      const approvals = { invite, workspace, key, operator: actor.subject, user: user.id,
        database, original, current: original, quarantine };
      await db!.query(`
        CREATE $invite CONTENT { idempotency_key: $key, operator_subject: $operator, authorized_capability: "subscription.manage",
          email: $email, display_name: $name, workspace_slug: $original, workspace_name: $name, plan_key: "trial",
          reason: $reason, request_digest: $digest, status: $status, error_code: $code, activation_url: $url,
          activation_url_issued: false, created_at: time::now() - 1d, processing_since: time::now() - 1d,
          test_kit_managed: true, test_kit_cancellation_token: $cancellation, idp_user_id: $user };
        CREATE $workspace CONTENT { slug: $original, name: $name, owner_subject: $user, db_name: $database,
          status: "provisioning", provisioning_stage: "reserved" };
        DEFINE DATABASE ${database};
      `, { ...approvals, email: args.email, name, digest, reason, cancellation: token, status: interrupted ? "failed" : "processing",
        code: interrupted ? "invite-interrupted" : undefined, url: interrupted ? undefined : activationUrl });
      const blocker = new StringRecordId("workspace:legacy_slug_blocker");
      let fault: "503" | "slug" | null = null;
      const idp = new HttpIdpAdminClient({
        baseUrl: "https://idp.example", provisionToken: "fixture-token", tenantSlug: "ck",
      }, async (url, init) => {
        const path = new URL(url).pathname;
        if (path === "/admin/tenants") return Response.json({ tenants: [{ id: "test", slug: "ck" }] });
        expect(path).toBe("/admin/tenants/test/users");
        expect(init?.method ?? "GET").toBe("GET");
        if (fault === "503") return Response.json({}, { status: 503 });
        if (fault === "slug") {
          fault = null;
          await db!.query(`CREATE $blocker CONTENT { slug: $original, name: "unrelated", owner_subject: $user,
            db_name: "ws_legacy_slug_blocker", status: "active", provisioning_operation: "another-operation" };`,
          { blocker, original, user: user.id });
        }
        return Response.json({ users: [{ ...user, display_name: user.displayName }] });
      });
      const svc = kit(inviteService({ idp: async () => idp }));
      if (interrupted) {
        // 旧 reaper 已清除链接，旧 runbook 也已隔离短名，但尚未记录邀请级批准。
        await db!.query("UPDATE $workspace SET slug = $quarantine;", approvals);
        await expect(svc.provision(actor, args)).resolves.toMatchObject({ status: "processing" });
      } else {
        await reaper();
        await expect(svc.status(actor, args)).rejects.toMatchObject({ code: INVITE_PROVISIONING_REPAIR, retryable: false });
        await expect(svc.provision(actor, args)).rejects.toMatchObject({ code: INVITE_PROVISIONING_REPAIR });
        expect(await q("SELECT activation_url, test_kit_purged_at FROM $invite;", { invite })).toEqual([{ activation_url: activationUrl }]);
      }
      const bindings = { ...approvals, current: interrupted ? quarantine : original };
      await expect(db!.query(approveSql, { ...bindings, user: "unrelated" }).collect()).rejects.toThrow();
      await db!.query(approveSql, bindings).collect();
      await reaper();
      expect(await fakeIdp.findUserByEmail(args.email)).toEqual(user);
      await expect(svc.provision(OTHER_AGENT, args)).rejects.toMatchObject({ code: "not_owned" });
      await expect(svc.provision(actor, { ...args, displayName: "changed" })).rejects.toMatchObject({ code: "invite-conflict" });
      const expectPreserved = async (code: string) => {
        expect(await q(`SELECT status, error_code, activation_url, repair_workspace, test_kit_cancellation_token
          FROM $invite;`, { invite })).toEqual([{
          status: "failed", error_code: code, activation_url: activationUrl,
          repair_workspace: String(workspace), test_kit_cancellation_token: token,
        }]);
        expect(await fakeIdp.findUserByEmail(args.email)).toEqual(user);
      };
      if (name === "legacy-idp-503") {
        fault = "503";
        await expect(svc.provision(actor, args)).rejects.toMatchObject({
          code: INVITE_PROVISIONING_CONFLICT, retryable: true, message: "身份系统暂不可用，请使用原请求重试",
        });
        await db!.query("UPDATE $invite SET completed_at = time::now() - 1d;", { invite });
        await reaper();
        await expectPreserved(INVITE_PROVISIONING_CONFLICT);
        fault = null;
      }
      if (name === "legacy-slug-race") {
        fault = "slug";
        const repair = { code: INVITE_PROVISIONING_REPAIR, retryable: false };
        await expect(svc.provision(actor, args)).rejects.toMatchObject(repair);
        await expect(svc.status(actor, args)).rejects.toMatchObject(repair);
        await expect(svc.provision(actor, args)).rejects.toMatchObject(repair);
        await reaper();
        await expectPreserved(INVITE_PROVISIONING_REPAIR);
        expect(await q("SELECT provisioning_operation FROM $blocker;", { blocker })).toEqual([{ provisioning_operation: "another-operation" }]);
        await db!.query("DELETE $blocker;", { blocker });
      }
      if (name === "legacy-expired") {
        const store = new SurrealInviteAuditStore(async () => queryClient() as never);
        const repairDigest = stableSha256(JSON.stringify({ ...request, aiAllowance: { ...request.aiAllowance, expiresAt: undefined } }));
        const expired = { id: crypto.randomUUID(), deadline: new Date(Date.now() - 1_000) };
        expect(await store.resumeConflict(recordId, actor.subject, expired, repairDigest)).toEqual({ cancellationToken: token, userId: user.id });
        await reaper();
        await expectPreserved(INVITE_PROVISIONING_REPAIR);
      }
      await expect(svc.provision(actor, args)).resolves.toMatchObject({
        status: "completed", subject: user.id, workspace: original, activationUrl: interrupted ? null : activationUrl,
      });
      expect(await q("SELECT request_digest, status FROM $invite;", { invite })).toEqual([{ request_digest: digest, status: "completed" }]);
      expect(await q("SELECT slug, db_name, provisioning_operation FROM $workspace;", { workspace })).toEqual([{ slug: quarantine, db_name: database }]);
      expect(await q("SELECT db_name FROM workspace WHERE slug = $original;", { original })).toEqual([{ db_name: `ws_${original.replaceAll("-", "_")}` }]);
      expect(await databases()).toContain(database);
    }
  }, 150_000);

  localTest("收养绝不按邮箱认领：本行没建出用户（未记 idp_user_id）时，之后别人建的同邮箱用户不会被登记", async () => {
    assignBehaviour = "hang";
    await kit(inviteService({ syncWindowMs: 50 })).provision(AGENT, provisionArgs("ghost"));
    await db!.query(`UPDATE ops_invitation SET idp_user_id = NONE, test_kit_managed = NONE WHERE email = "kit+ghost@example.com";`);
    idpUsers.set("kit+ghost@example.com", { id: "real-person", email: "kit+ghost@example.com", displayName: "x", status: "active" });
    assignBehaviour = "ok";
    clockOffset = 2 * DAY;
    await kit().list(AGENT);
    expect(await subjectRow("real-person")).toBeUndefined();
  });

  localTest("同一邮箱跨 agent：先占到行的 agent 拥有它，另一个 agent 拿 not_owned 且不触发任何开通", async () => {
    const before = (await q(`SELECT VALUE slug FROM workspace;`)).length;
    expect(await codeOf(kit().provision(OTHER_AGENT, { ...provisionArgs("b"), workspaceSlug: "kit-b-other" }))).toBe("not_owned");
    expect(await codeOf(kit().status(OTHER_AGENT, { email: "kit+b@example.com" }))).toBe("not_owned");
    expect((await q(`SELECT VALUE slug FROM workspace;`)).length).toBe(before);
  });

  localTest("权益写入遭遇 quota_conflict 后自动重试，不重复开出用户或工作区", async () => {
    assignBehaviour = "conflict";
    const svc = kit();
    expect(await svc.provision(AGENT, provisionArgs("conflict"))).toMatchObject({ status: "completed", subject: "sub-conflict" });
    expect(await q(`SELECT id FROM workspace WHERE owner_subject = "sub-conflict";`)).toHaveLength(1);
    expect(await q(`SELECT id FROM product_entitlement_audit WHERE workspace = (SELECT VALUE id FROM ONLY workspace WHERE owner_subject = "sub-conflict" LIMIT 1);`)).toHaveLength(1);
    expect(await svc.purge(AGENT, { subject: "sub-conflict", confirm: "purge sub-conflict" })).toMatchObject({ workspacesPurged: 1 });
    expect(await databases()).not.toContain("ws_kit_conflict");
  });

  localTest("employee_trigger 冲突会重试；耗尽后清理开通产物并允许原请求重新提交", async () => {
    await seedQuotaPlans({ getDbSession: async () => db!, namespace: "main" });
    for (const name of ["template-once", "template-exhausted"]) {
      const args = provisionArgs(name);
      const dbName = `ws_kit_${name.replaceAll("-", "_")}`;
      const connections: Surreal[] = [];
      let failures = name === "template-once" ? 1 : Infinity;
      let attempts = 0;
      const svc = kit(inviteService({ workspaceCreator: createWorkspaceCreator({
        namespace: "main",
        generateId: () => dbName.slice(3),
        loadTemplatePackScripts: async () => [],
        getDbSession: async database => {
          if (database === "_system") return queryClient();
          const workspace = new Surreal();
          connections.push(workspace);
          await workspace.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" }, namespace: "main", database });
          return {
            async query(sql, params) {
              if (sql.includes("DEFINE TABLE IF NOT EXISTS employee_trigger")) {
                attempts += 1;
                if (failures-- > 0) throw new QueryError({
                  kind: "Query",
                  message: "There was a problem with the key-value store: Transaction conflict: employee_trigger. This transaction can be retried",
                });
              }
              return await workspace.query(sql, params);
            },
          };
        },
      }) }));
      try {
        if (name === "template-exhausted") {
          await expect(svc.provision(AGENT, args)).rejects.toMatchObject({ code: INVITE_PROVISIONING_CONFLICT, retryable: true });
          expect(attempts).toBe(6);
          expect(await databases()).not.toContain(dbName);
          expect(await q("SELECT id FROM workspace WHERE slug = $slug;", { slug: args.workspaceSlug })).toEqual([]);
          expect(await q("SELECT id FROM quota_subscription WHERE id = type::record('quota_subscription', $key);", { key: `provision_${dbName}` })).toEqual([]);
          await expect(svc.status(AGENT, args)).rejects.toMatchObject({ code: INVITE_PROVISIONING_CONFLICT, retryable: true });
          failures = 0;
        }
        await expect(svc.provision(AGENT, args)).resolves.toMatchObject({ status: "completed", activationUrl: expect.any(String), subject: `sub-${name}` });
        // 成功路径不断言精确次数：CONCURRENTLY 后台索引构建期间后续批次写入偶发
        // 真实可重试冲突是设计内行为，重试吸收即正确；注入失败次数（2/7）是下限。
        expect(attempts).toBeGreaterThanOrEqual(name === "template-once" ? 2 : 7);
        expect(await databases()).toContain(dbName);
        expect(await svc.purge(AGENT, { subject: `sub-${name}`, confirm: `purge sub-${name}` })).toMatchObject({ workspacesPurged: 1 });
      } finally {
        await Promise.allSettled(connections.map(connection => connection.close()));
      }
    }
  }, 150_000);

  localTest("建出用户后失败：自动清理后才返回 failed，邮箱作废", async () => {
    assignBehaviour = "fail";
    const invites = inviteService();
    let unavailable = false;
    const svc = kit({
      async provision(...args) {
        const result = await invites.provision(...args);
        unavailable = true;
        return result;
      },
      get: invites.get.bind(invites),
      collect: invites.collect.bind(invites),
    }, async () => {
      if (unavailable) throw new Error("fixture read unavailable");
      return queryClient();
    });
    expect(await svc.provision(AGENT, provisionArgs("broken"))).toMatchObject({ status: "processing", activationUrl: null });
    unavailable = false;
    expect(await svc.status(AGENT, { email: "kit+broken@example.com" })).toMatchObject({ status: "failed", activationUrl: null });
    expect(await subjectRow("sub-broken")).toBeUndefined();
    expect(await fakeIdp.findUserByEmail("kit+broken@example.com")).toBeNull();
    expect(await q(`SELECT id FROM workspace WHERE slug = "kit-broken";`)).toEqual([]);
    expect(await databases()).not.toContain("ws_kit_broken");
    expect((await q(`SELECT activation_url, test_kit_purged_at, test_kit_cancellation_token FROM ops_invitation WHERE email = "kit+broken@example.com";`))[0]).toEqual({
      test_kit_purged_at: expect.any(String),
    });
    assignBehaviour = "ok";
    expect((await kit().provision(AGENT, provisionArgs("broken")) as Record<string, unknown>).status).toBe("failed");
  });

  localTest("同步窗之后失败且 agent 未轮询，reaper 重试清理，不改变其他账号", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const svc = kit(inviteService({ syncWindowMs: 20, ...{
      products: { async assign() { await gate; throw new Error("fixture failure"); } },
    } }));
    expect(await svc.provision(AGENT, provisionArgs("late-fail"))).toMatchObject({ status: "processing", activationUrl: null });
    release();
    for (let i = 0; i < 50 && (await q(`SELECT VALUE status FROM ops_invitation WHERE email = "kit+late-fail@example.com";`))[0] !== "failed"; i += 1) await Bun.sleep(20);
    expect(await databases()).toContain("ws_kit_late_fail");
    const deps = {
      systemDb: queryClient(),
      dropDatabase: async (name: string) => { await db!.query(`REMOVE DATABASE IF EXISTS ${name};`); },
      cancelIdpProvision: fakeIdp.cancelProvision, disableIdpUser: fakeIdp.disableUser.bind(fakeIdp),
      log: () => {},
    };
    await runFailedTestKitInvitationReaper({ ...deps, dropDatabase: async () => { throw new Error("fixture unavailable"); } });
    expect(await databases()).toContain("ws_kit_late_fail");
    expect(await codeOf(svc.purge(AGENT, { subject: "sub-late-fail", confirm: "purge sub-late-fail" }))).toBe("cleanup_pending");
    await runFailedTestKitInvitationReaper({ ...deps, cancelIdpProvision: async () => { throw new Error("IdP unavailable"); } });
    expect(await fakeIdp.findUserByEmail("kit+late-fail@example.com")).not.toBeNull();
    expect((await svc.list(AGENT)).inFlight).toContainEqual(expect.objectContaining({ email: "kit+late-fail@example.com" }));
    await runFailedTestKitInvitationReaper(deps);
    expect(await databases()).not.toContain("ws_kit_late_fail");
    expect(await databases()).toContain("ws_signal_test_a");
    expect(await subjectRow("sub-late-fail")).toBeUndefined();
    expect(await fakeIdp.findUserByEmail("kit+late-fail@example.com")).toBeNull();
    expect(await subjectRow(A)).toBeDefined();
    expect((await svc.list(AGENT)).inFlight.map((row) => row.email)).not.toContain("kit+late-fail@example.com");
    expect(await svc.status(AGENT, { email: "kit+late-fail@example.com" })).toMatchObject({ status: "failed", activationUrl: null });
  });

  localTest("同步窗内完成后登记失败：仍返回一次性链接，下次 list 补登记", async () => {
    await db!.query(`INSERT INTO platform_operator { subject: "sub-blocked", display_name: "x", status: "active", kind: "human" };`);
    const out = await kit().provision(AGENT, provisionArgs("blocked")) as Record<string, unknown>;
    expect(out).toMatchObject({ status: "completed", registered: false, activationUrl: "https://auth.example/activate/sub-blocked" });
    expect(await subjectRow("sub-blocked")).toBeUndefined();
    await db!.query(`DELETE platform_operator WHERE subject = "sub-blocked";`);
    expect((await kit().list(AGENT)).subjects.map((s) => s.subject)).toContain("sub-blocked");
  });

  localTest("加入运营账号 A 的 workspace（未登录 NONE 行）；清理 B 只删 B 的库，A 的库与成员保留", async () => {
    expect(await codeOf(kit().addMember(AGENT, { workspaceSlug: "signal-test-a", email: "kit+b@example.com", isAdmin: true }))).toBe("not_owned");
    expect(await kit().addMember(AGENT, { workspaceSlug: "signal-test-a", email: "kit+b@example.com" })).toMatchObject({ added: true });
    // B 未登录时 A 的 workspace 不因 NONE 行被当作外部成员
    expect(await codeOf(kit().addMember(OTHER_AGENT, { workspaceSlug: "kit-b", email: "kit+b@example.com" }))).toBe("not_owned");

    const out = await kit().purge(AGENT, { subject: "sub-b", confirm: "purge sub-b" });
    expect(out).toMatchObject({ workspacesPurged: 1, workspacesSkipped: 0 });
    expect(await databases()).toContain("ws_signal_test_a");
    expect(await databases()).not.toContain("ws_kit_b");
    expect(await q(`SELECT * FROM user_workspace_index WHERE workspace = workspace:a AND subject = NONE;`)).toEqual([]);
  });

  localTest("禁用 IdP 失败时 purge 中止且不删任何资源——轮换不留「仍能登录」的泄露主体", async () => {
    await kit().provision(AGENT, provisionArgs("nowrite"));
    expect(await databases()).toContain("ws_kit_nowrite");
    // 模拟生产 2026-12-10 实证：provision 服务主体缺 user.write scope，PATCH 禁用 403
    const failing = kit(inviteService(), undefined, async () => { throw new Error("IdP 禁用用户失败（403）"); });
    await expect(failing.purge(AGENT, { subject: "sub-nowrite", confirm: "purge sub-nowrite" })).rejects.toThrow("403");
    // 安全顺序：禁用失败时 workspace 库、workspace 行、主体行、清理标记全部原样保留，授权后重试可续
    expect(await databases()).toContain("ws_kit_nowrite");
    expect((await q(`SELECT VALUE slug FROM workspace WHERE slug = "kit-nowrite";`))[0]).toBe("kit-nowrite");
    expect(await subjectRow("sub-nowrite")).not.toBeNull();
    expect((await q(`SELECT VALUE test_kit_purged_at FROM ops_invitation WHERE email = "kit+nowrite@example.com";`))[0] ?? null).toBeNull();
    // 授权到位后重试：禁用生效 + 资源清掉，双断言成立
    const out = await kit().purge(AGENT, { subject: "sub-nowrite", confirm: "purge sub-nowrite" });
    expect(out).toMatchObject({ workspacesPurged: 1 });
    expect((await fakeIdp.findUserByEmail("kit+nowrite@example.com"))?.status).toBe("disabled");
    expect(await databases()).not.toContain("ws_kit_nowrite");
  });

  localTest("幂等 purge 路径回填禁用：历史半态主体（库已删但 IdP 仍 active）再次 purge 后禁用生效", async () => {
    await kit().provision(AGENT, provisionArgs("backfill"));
    await kit().purge(AGENT, { subject: "sub-backfill", confirm: "purge sub-backfill" });
    // 模拟历史半态：库已删、行已清，但 IdP 账号仍是 active（#767 前的 purge 结果）
    fakeIdp.setUserStatus("kit+backfill@example.com", "active");
    const out = await kit().purge(AGENT, { subject: "sub-backfill", confirm: "purge sub-backfill" });
    expect(out).toMatchObject({ alreadyPurged: true });
    expect((await fakeIdp.findUserByEmail("kit+backfill@example.com"))?.status).toBe("disabled");
  });

  localTest("禁用失败的租户级 404 与超时形态：purge 中止、不打清理标记、不删库", async () => {
    for (const [tag, message] of [
      ["tenant404", "IdP 禁用用户失败（404）——响应无法解析为 user_not_found，按租户级错误处理"],
      ["timeout", "IdP 禁用用户请求超时（30s）"],
    ] as const) {
      const slug = `chain${tag}`;
      await kit().provision(AGENT, provisionArgs(slug));
      expect(await databases()).toContain(`ws_kit_${slug}`);
      const failing = kit(inviteService(), undefined, async () => { throw new Error(message); });
      await expect(failing.purge(AGENT, { subject: `sub-${slug}`, confirm: `purge sub-${slug}` })).rejects.toThrow();
      // 全链断言：库、workspace 行、主体行、清理标记全部原样——两种失败形态都不前进
      expect(await databases()).toContain(`ws_kit_${slug}`);
      expect((await q(`SELECT VALUE slug FROM workspace WHERE slug = "kit-${slug}";`))[0]).toBe(`kit-${slug}`);
      expect(await subjectRow(`sub-${slug}`)).not.toBeNull();
      expect((await q(`SELECT VALUE test_kit_purged_at FROM ops_invitation WHERE email = "kit+${slug}@example.com";`))[0] ?? null).toBeNull();
      // 用健康的 kit 收尾 purge：不占用后续用例的名额
      await kit().purge(AGENT, { subject: `sub-${slug}`, confirm: `purge sub-${slug}` });
    }
  });

  

  localTest("幂等 purge 路径禁用失败即报错，不返回 alreadyPurged 假成功", async () => {
    await kit().provision(AGENT, provisionArgs("backfillfail"));
    await kit().purge(AGENT, { subject: "sub-backfillfail", confirm: "purge sub-backfillfail" });
    const failing = kit(inviteService(), undefined, async () => { throw new Error("IdP 禁用用户失败（403）"); });
    await expect(failing.purge(AGENT, { subject: "sub-backfillfail", confirm: "purge sub-backfillfail" })).rejects.toThrow("禁用失败");
  });

  

  

  

  localTest("清理：名下不可变控制面行随库一起删除，UPDATE 仍禁；重复 purge 返回幂等结果", async () => {
    await kit().provision(AGENT, provisionArgs("immut"));
    await db!.query(`
      CREATE quota_audit_event:immut_evt CONTENT {
        event_kind: "quota.test.fixture",
        workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = "kit-immut" LIMIT 1),
        actor_kind: "system",
        correlation_id: "corr-immut"
      };
      CREATE entitlement_operation:immut_op CONTENT {
        workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = "kit-immut" LIMIT 1),
        operation_kind: "workspace_provisioning",
        outcome: "succeeded",
        idempotency_key: "immut-op",
        actor_kind: "system",
        effective_at: time::now(),
        correlation_id: "corr-immut"
      };
    `);
    // 测试 workspace 名下的行：UPDATE 仍被不可变事件禁止
    const denied = await db!.query(`UPDATE quota_audit_event:immut_evt SET correlation_id = "mutated";`)
      .then(() => null, (e: Error) => e.message ?? String(e));
    expect(String(denied)).toContain("immutable-control-plane-record");

    // 复现 daec1e5f：清理前这些行的 DELETE 会抛错，使整个 purge 返回 internal error
    const out = await kit().purge(AGENT, { subject: "sub-immut", confirm: "purge sub-immut" });
    expect(out).toMatchObject({ subject: "sub-immut", workspacesPurged: 1, workspacesSkipped: 0 });
    expect(await q(`SELECT * FROM quota_audit_event WHERE id = quota_audit_event:immut_evt;`)).toEqual([]);
    expect(await q(`SELECT * FROM entitlement_operation WHERE id = entitlement_operation:immut_op;`)).toEqual([]);

    const again = await kit().purge(AGENT, { subject: "sub-immut", confirm: "purge sub-immut" });
    expect(again).toMatchObject({ subject: "sub-immut", alreadyPurged: true, workspacesPurged: 0, workspacesSkipped: 0 });

    // 非测试 workspace 的行照旧完全不可变
    await db!.query(`
      INSERT INTO workspace { id: workspace:real, slug: "real-ws", name: "real", db_name: "ws_real", owner_subject: "human-x", status: "active" };
      CREATE quota_audit_event:real_evt CONTENT { event_kind: "quota.test.fixture", workspace: workspace:real, actor_kind: "system", correlation_id: "corr-real" };
    `);
    const stillImmutable = await db!.query(`DELETE quota_audit_event:real_evt;`)
      .then(() => null, (e: Error) => e.message ?? String(e));
    expect(String(stillImmutable)).toContain("immutable-control-plane-record");
    await db!.query(`DELETE workspace WHERE id = workspace:real;`);
  });

  localTest("清理后不复活：list 不补登记，同邮箱再开通被拒", async () => {
    expect((await kit().list(AGENT)).subjects.map((s) => s.subject)).not.toContain("sub-b");
    expect(await subjectRow("sub-b")).toBeUndefined();
    // 开通行随库清理被删时由 IdP 查重拒绝；库被跳过、行仍在时由清理标记拒绝。两种都不会复活。
    expect(["purged", "email_in_use"]).toContain(await codeOf(kit().provision(AGENT, provisionArgs("b"))));
  });

  

  

  localTest("老板终裁：自动 TTL 对到期主体零破坏——只发一条聚合告警，手动 purge 负责清理", async () => {
    await kit().provision(AGENT, provisionArgs("quiet"));
    // 迟到建出的机器残留库：无期限（test_expires_at = NONE）
    await db!.query(`CREATE workspace CONTENT { slug: "kit-quiet-late", name: "late", db_name: "ws_kit_quiet_late", owner_subject: "sub-quiet", status: "active", test_origin: "test-kit:self" }; DEFINE DATABASE ws_kit_quiet_late;`);
    await db!.query(`UPDATE test_subject SET expires_at = time::now() - 1d WHERE subject = "sub-quiet";`);
    await db!.query(`UPDATE workspace SET test_expires_at = time::now() - 1d WHERE owner_subject = "sub-quiet" AND test_expires_at != NONE;`);
    const alerts: Array<{ key: string }> = [];
    const { runTestSubjectReaper } = await import("../test-subjects/reaper");
    const disabled: string[] = [];
    const droppedDbs: string[] = [];
    await runTestSubjectReaper({
      systemDb: queryClient(),
      dropDatabase: async (n) => { droppedDbs.push(n); },
      disableIdpUser: async (u) => { disabled.push(u); },
      alert: async (a) => { alerts.push({ key: a.key }); },
      log: () => {},
    });
    // 零破坏实证：库在、注册行在、未禁用、未删任何库；一条聚合告警已发出
    expect(await databases()).toContain("ws_kit_quiet_late");
    expect((await q(`SELECT * FROM workspace WHERE slug = "kit-quiet-late";`)).length).toBe(1);
    expect(disabled).toEqual([]);
    expect(droppedDbs).toEqual([]);
    expect(alerts.filter((a) => a.key === "test-subject-ttl-expired").length).toBe(1);
    // 手动 purge 负责收敛：资源清 + 主体行删
    await kit().purge(AGENT, { subject: "sub-quiet", confirm: "purge sub-quiet" });
    expect(await databases()).not.toContain("ws_kit_quiet_late");
    expect(await q(`SELECT * FROM workspace WHERE slug = "kit-quiet-late";`)).toEqual([]);
  });

  localTest("续期与手动 purge 互斥（老板终裁）：purge_in_progress 持久标记在，续期即拒；标记不自动过期", async () => {
    await kit().provision(AGENT, provisionArgs("fence"));
    // 模拟手动 purge 的第一步：持久标记打上（purge 中断/失败的残留形态）
    await db!.query(`UPDATE test_subject SET purge_in_progress = true WHERE subject = "sub-fence";`);
    // 续期必须明确拒绝——且不论过多久都拒（标记无租约无过期）
    await db!.query(`UPDATE test_subject SET expires_at = time::now() + 1h WHERE subject = "sub-fence";`);
    let refused: unknown = null;
    try {
      await kit().renew(AGENT, { subject: "sub-fence" });
    } catch (error) {
      refused = error;
    }
    expect(refused).not.toBeNull();
    expect((refused as { code?: string })?.code).toBe("purge_in_progress");
    // 标记仍在（未被续期副作用清除）
    const mark = await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-fence";`);
    expect(mark).toEqual([true]);
    // 主体与库未被延期（事务回滚——expires_at 仍是 1h 后而非 30 天）
    const exp = await q(`SELECT VALUE expires_at FROM test_subject WHERE subject = "sub-fence";`);
    expect(new Date(exp[0] as string).getTime()).toBeLessThan(Date.now() + 2 * 3600_000);
    // 收尾：完成 purge（标记随行消亡）
    await kit().purge(AGENT, { subject: "sub-fence", confirm: "purge sub-fence" });
  });


  localTest("续期与 purge 真实调用顺序二：续期成功在前，purge 照常推进，之后续期 not_found", async () => {
    await kit().provision(AGENT, provisionArgs("order2"));
    // 顺序二：先成功续期（未打标——条件 UPDATE 返回行非空，事务提交）
    const renewed = await kit().renew(AGENT, { subject: "sub-order2" });
    expect(renewed.subject).toBe("sub-order2");
    // 随后 purge 不受先前续期影响，照常推进到底
    const result = await kit().purge(AGENT, { subject: "sub-order2", confirm: "purge sub-order2" });
    expect(result).toMatchObject({ workspacesPurged: 1, workspacesSkipped: 0 });
    // purge 完成后主体行已删：续期 not_found（而非静默成功）
    expect(await codeOf(kit().renew(AGENT, { subject: "sub-order2" }))).toBe("not_found");
  });

  localTest("中止恢复（dot 复核）：零进度确认才清标——行在库在时 aborted，续期恢复可用", async () => {
    await kit().provision(AGENT, provisionArgs("abortok"));
    // 走真实 purge 的打标路径：purge 会在禁用后才开始删除——这里直接模拟打标+快照
    // （与 purge 首步同一语句），随后中止。
    await db!.query(
      `UPDATE test_subject SET purge_in_progress = true,
         purge_workspace_snapshot = (SELECT VALUE db_name FROM workspace WHERE owner_subject = $subject)
       WHERE subject = $subject AND purge_in_progress != true;`,
      { subject: "sub-abortok" },
    );
    const result = await kit().abortPurge(AGENT, { subject: "sub-abortok" });
    expect(result).toMatchObject({ aborted: true });
    // 标记与快照已清，续期恢复可用
    const mark = await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-abortok";`);
    expect(mark).toEqual([]);
    const renewed = await kit().renew(AGENT, { subject: "sub-abortok" });
    expect(renewed.subject).toBe("sub-abortok");
    await kit().purge(AGENT, { subject: "sub-abortok", confirm: "purge sub-abortok" });
  });

  localTest("中止恢复（dot 复核）：库已删即进度不可逆——禁止清标，只能继续清理", async () => {
    await kit().provision(AGENT, provisionArgs("abortno"));
    await db!.query(
      `UPDATE test_subject SET purge_in_progress = true,
         purge_workspace_snapshot = (SELECT VALUE db_name FROM workspace WHERE owner_subject = $subject)
       WHERE subject = $subject AND purge_in_progress != true;`,
      { subject: "sub-abortno" },
    );
    // 模拟 purge 中断在删库之后：物理库没了，行还在——进度不可逆/不确定
    await db!.query(`REMOVE DATABASE IF EXISTS ws_kit_abortno;`);
    const code = await codeOf(kit().abortPurge(AGENT, { subject: "sub-abortno" }));
    expect(code).toBe("abort_unsafe");
    // 标记必须还在（未被清）
    const mark = await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-abortno";`);
    expect(mark).toEqual([true]);
    // 唯一出路：继续清理到底（幂等）
    await kit().purge(AGENT, { subject: "sub-abortno", confirm: "purge sub-abortno" });
    const gone = await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-abortno";`);
    expect(gone).toEqual([]);
  });

  localTest("打标快照不被重试覆盖（dot 复核）：首份快照是进度判定的唯一依据", async () => {
    await kit().provision(AGENT, provisionArgs("snapkeep"));
    // 首次打标：快照写入
    await db!.query(
      `UPDATE test_subject SET purge_in_progress = true,
         purge_workspace_snapshot = (SELECT VALUE db_name FROM workspace WHERE owner_subject = $subject)
       WHERE subject = $subject AND purge_in_progress != true;`,
      { subject: "sub-snapkeep" },
    );
    const first = await q(`SELECT VALUE purge_workspace_snapshot FROM test_subject WHERE subject = "sub-snapkeep";`);
    expect(first[0]).toEqual(["ws_kit_snapkeep"]);
    // 模拟重试时世界已变（库行已少）：重跑同一打标语句——WHERE 守卫使重试零写入
    await db!.query(`DELETE workspace WHERE owner_subject = "sub-snapkeep";`);
    await db!.query(
      `UPDATE test_subject SET purge_in_progress = true,
         purge_workspace_snapshot = (SELECT VALUE db_name FROM workspace WHERE owner_subject = $subject)
       WHERE subject = $subject AND purge_in_progress != true;`,
      { subject: "sub-snapkeep" },
    );
    const second = await q(`SELECT VALUE purge_workspace_snapshot FROM test_subject WHERE subject = "sub-snapkeep";`);
    expect(second[0]).toEqual(["ws_kit_snapkeep"]);
    // 此时中止必须拒绝（行已缺）——快照没有被重试污染，判定有效
    expect(await codeOf(kit().abortPurge(AGENT, { subject: "sub-snapkeep" }))).toBe("abort_unsafe");
    // 收尾：行没了但 purge 幂等
    await kit().purge(AGENT, { subject: "sub-snapkeep", confirm: "purge sub-snapkeep" });
  });

  localTest("中止恢复（dot 复核）：带轮次的停滞残态——心跳陈旧+零进度，中止清标成功", async () => {
    await kit().provision(AGENT, provisionArgs("abortround"));
    // 手工落成带轮次+心跳的停滞残态（进程死亡形态）
    await db!.query(
      `UPDATE test_subject SET purge_in_progress = true,
         purge_round = "round-dead", purge_round_heartbeat = time::now() - 1h,
         purge_workspace_snapshot = (SELECT VALUE db_name FROM workspace WHERE owner_subject = $subject)
       WHERE subject = $subject AND purge_in_progress != true;`,
      { subject: "sub-abortround" },
    );
    const result = await kit().abortPurge(AGENT, { subject: "sub-abortround" });
    expect(result).toMatchObject({ aborted: true });
    // 轮次、心跳、快照一并清除
    const state = await q(`SELECT VALUE purge_round FROM test_subject WHERE subject = "sub-abortround";`);
    expect(state).toEqual([]);
    await kit().purge(AGENT, { subject: "sub-abortround", confirm: "purge sub-abortround" });
  });

  localTest("并发轮次互斥（dot 复核）：清理执行中，重试认领即拒 purge_round_active，原轮次不受扰", async () => {
    await kit().provision(AGENT, provisionArgs("conc1"));
    // 闸门式 dropDatabase：第一轮 purge 阻塞在删库步骤（真实执行中状态）
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const dropped = new Promise<void>((resolve) => { entered = resolve; });
    const blockingDrop = async (name: string) => {
      entered();
      await gate;
      await db!.query(`REMOVE DATABASE IF EXISTS ${name};`);
    };
    const first = kit(undefined, undefined, undefined, blockingDrop).purge(AGENT, { subject: "sub-conc1", confirm: "purge sub-conc1" });
    await dropped; // 第一轮已在删除进行中——轮次心跳新鲜
    // 真正并发的重试：认领处即拒，不得进入删除
    expect(await codeOf(kit().purge(AGENT, { subject: "sub-conc1", confirm: "purge sub-conc1" }))).toBe("purge_round_active");
    release();
    await first;
    const gone = await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-conc1";`);
    expect(gone).toEqual([]);
  });

  localTest("并发中止互斥（dot 复核）：活跃轮次心跳新鲜，中止即拒 abort_in_progress 且零写入", async () => {
    await kit().provision(AGENT, provisionArgs("conc2"));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    const blockingDrop = async (name: string) => {
      entered();
      await gate;
      await db!.query(`REMOVE DATABASE IF EXISTS ${name};`);
    };
    const first = kit(undefined, undefined, undefined, blockingDrop).purge(AGENT, { subject: "sub-conc2", confirm: "purge sub-conc2" });
    await enteredP;
    // 真正并发的中止：轮次在执行中——拒绝且标记保留
    expect(await codeOf(kit().abortPurge(AGENT, { subject: "sub-conc2" }))).toBe("abort_in_progress");
    const mark = await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-conc2";`);
    expect(mark).toEqual([true]);
    release();
    await first;
  });

  localTest("失败轮次立即可重试（dot 复核）：catch 停滞化心跳，重试不必等阈值即接管轮次", async () => {
    await kit().provision(AGENT, provisionArgs("conc3"));
    // 第一次 purge 在删库时炸掉——失败轮次；catch 应把心跳停滞化
    const failingDrop = async () => { throw new Error("db drop backend down"); };
    expect(await codeOf(kit(undefined, undefined, undefined, failingDrop).purge(AGENT, { subject: "sub-conc3", confirm: "purge sub-conc3" }))).not.toBeNull();
    // 立即重试（不等待 120s 阈值）：心跳已被失败路径停滞化，认领成功并清理到底
    const result = await kit().purge(AGENT, { subject: "sub-conc3", confirm: "purge sub-conc3" });
    expect(result).toMatchObject({ workspacesPurged: 1 });
    const gone = await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-conc3";`);
    expect(gone).toEqual([]);
  });

  localTest("轮次条件原子性（dot 复核）：核查后轮次被接管，中止的条件 UPDATE 零写入", async () => {
    await kit().provision(AGENT, provisionArgs("conc4"));
    // 手工落成停滞轮次 R1（模拟进程死亡后的残态）
    await db!.query(
      `UPDATE test_subject SET purge_in_progress = true,
         purge_round = "round-old", purge_round_heartbeat = time::now() - 1h,
         purge_workspace_snapshot = (SELECT VALUE db_name FROM workspace WHERE owner_subject = $subject)
       WHERE subject = $subject AND purge_in_progress != true;`,
      { subject: "sub-conc4" },
    );
    // 另一轮次已接管（R2，心跳新鲜）——此刻即便核查读到的是停滞态，带轮次条件的清标也
    // 必须零写入。这里直接验证端到端行为：abortPurge 读到 R2 新鲜心跳即拒。
    await db!.query(
      `UPDATE test_subject SET purge_round = "round-new", purge_round_heartbeat = time::now() WHERE subject = $subject;`,
      { subject: "sub-conc4" },
    );
    expect(await codeOf(kit().abortPurge(AGENT, { subject: "sub-conc4" }))).toBe("abort_in_progress");
    // 标记未被清——轮次条件守住了
    const mark = await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-conc4";`);
    expect(mark).toEqual([true]);
    // SQL 层面实证原子性：拿着旧轮次 R1 的快照状态发中止 UPDATE——条件不匹配零写入
    const cleared = await q(
      `UPDATE test_subject SET purge_in_progress = NONE
       WHERE subject = "sub-conc4" AND purge_in_progress = true
         AND purge_round = "round-old" RETURN AFTER;`,
    );
    expect(cleared).toEqual([]);
    const stillMarked = await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-conc4";`);
    expect(stillMarked).toEqual([true]);
    // 收尾：停滞化后轮次可被 purge 重试接管
    await db!.query(`UPDATE test_subject SET purge_round_heartbeat = time::now() - 1h WHERE subject = "sub-conc4";`);
    await kit().purge(AGENT, { subject: "sub-conc4", confirm: "purge sub-conc4" });
  });

  localTest("清理已被会议清扫列出的测试库后，迟到的清扫不会重建它", async () => {
    const service = kit();
    await service.provision(AGENT, provisionArgs("meeting-gc-race"));
    const database = "ws_kit_meeting_gc_race";
    const sweep = await db!.forkSession();
    const fixture = await db!.forkSession();
    const runBatch = createNativeMeetingBatchRunner(endpoint, () => sweep.accessToken);
    try {
      await fixture.use({ namespace: "main", database });
      await fixture.query(`
        DEFINE TABLE schema_version SCHEMALESS;
        CREATE schema_version:current SET version = 64;
        DEFINE FUNCTION fn::meeting_gc() { CREATE meeting_gc_probe:ran; RETURN false; };
      `);
      expect(await runBatch("main", database)).toBe(false);
      expect((await fixture.query<unknown[]>("SELECT * FROM meeting_gc_probe:ran;"))[0]).toHaveLength(1);
      await fixture.closeSession();

      const failures: string[] = [];
      await sweepNativeMeetingWorkspaces({
        use: (scope) => sweep.use(scope),
        async query(sql) {
          const list = await sweep.query<[string[]]>(sql);
          expect(list[0]).toContain(database);
          const result = await service.purge(AGENT, { subject: "sub-meeting-gc-race", confirm: "purge sub-meeting-gc-race" });
          expect(result).toMatchObject({ workspacesPurged: 1, workspacesSkipped: 0 });
          expect(await databases()).not.toContain(database);
          return list;
        },
      }, "main", (namespace, name) => name === database ? runBatch(namespace, name) : Promise.resolve(false),
      (name) => failures.push(name));
      expect(failures).toEqual([database]);
      expect(await databases()).not.toContain(database);
    } finally {
      await sweep.closeSession();
      if (fixture.isValid) await fixture.closeSession();
    }
  });

  localTest("开通中计入上限；已清理与他人账号不计入", async () => {
    const active = (await kit().list(AGENT));
    const open = active.subjects.filter((s) => !s.expired).length + active.inFlight.length;
    for (let n = open; n < MAX_ACTIVE; n += 1) await kit().provision(AGENT, provisionArgs(`fill${n}`));
    expect(await codeOf(kit().provision(AGENT, provisionArgs("over")))).toBe("limit_reached");
  });
});
