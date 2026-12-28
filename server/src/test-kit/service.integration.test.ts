// 真实 fork SurrealDB + 真实 InviteService/SurrealInviteAuditStore 上验证测试物料自助。
// 只替身外部依赖：IdP、建库器、产品权益与 AI 额度；登记、对账、续跑、清理与 reaper 全部真实执行。
// 逐条复现评审场景：续跑时 IdP 报复用、跨日续跑、建出用户后失败、同步窗完成后登记失败、
// 加入他人测试 workspace 后清理、清理后不复活、未登录成员（subject = NONE）不拖住 reaper。
import { classify, previewExpiry, protectionFingerprint, type ExpiryDeps } from "./expiry-plan";
import { runDailyTestKitExpiry } from "./expiry-job";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect } from "bun:test";
import { createServer } from "node:net";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { runMigrationSqlWithConflictRetry } from "../db/migration-sql-retry";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKSPACE_TEMPLATE_VERSION } from "@surreal-ck/shared/workspace-template";
import { createOpsInvitationSchema } from "@surreal-ck/shared";
import { DateTime, QueryError, StringRecordId, Surreal, jsonify } from "surrealdb";
import { ensurePlatformContentSchema } from "../content/schema";
import { AtomicConflictTimeout, isAtomicConflict } from "../db/atomic-conflict-retry";

import { createNativeMeetingBatchRunner, sweepNativeMeetingWorkspaces } from "../db/native-meeting-gc";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION } from "../env";
import { HttpIdpAdminClient, IdpAdminError } from "../invitations/idp-admin-client";
import { InviteService } from "../invitations/invite-service";
import { SurrealInviteAuditStore } from "../invitations/invite-store";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { stableSha256 } from "../quota/canonical";
import type { Queryable } from "../test-subjects/store";
import { purgeTestSubject, runFailedTestKitInvitationReaper } from "../test-subjects/reaper";
import { TestKitService, type TestKitActor, type TestKitDeps } from "./service";
import { runningTestKitProvisions, testKitInviteKey } from "./provision-state";
import { createWorkspaceCreator } from "../workspaces/create-workspace";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR } from "../workspaces/provisioning-conflict";
import { runProvisioningConvergence } from "../workspaces/provisioning-convergence";
import { sideSuite } from "../../test/side-suite";

const RUN_INTEGRATION = process.env.RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS === "1";
// 真实建库的续跑用例最慢，且只用自己的邮箱、工作区和库：在独立命名空间里与其余用例同时跑。
const suite = sideSuite({ file: import.meta.path, namespace: "test_kit_recovery", enabled: RUN_INTEGRATION, timeoutMs: 150_000 });
const localTest = suite.main;
const NAMESPACE = suite.inside ? "test_kit_recovery" : "main";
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
const workspaceSockets = new Set<Surreal>();

// ---- 外部依赖替身 ----
const idpUsers = new Map<string, { id: string; email: string; displayName: string; status: string }>();
const cancellationProofs = new Map<string, string>();
const cancellationAttempts = new Map<string, number>();
let assignBehaviour: "ok" | "fail" | "conflict" = "ok";
// 只挂起当前夹具。模拟中断完成后让真实 InviteService 收尾，不能把五分钟开通租约泄漏到下一用例。
function suspendAssignment(email: string) {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const gate = { key: testKitInviteKey(email), entered, finish };
  suspendedAssignment = gate;
  return entered.promise;
}
let suspendedAssignment: {
  key: string; entered: PromiseWithResolvers<void>; finish: PromiseWithResolvers<void>;
} | undefined;
let clockOffset = 0;

function rows(result: unknown): Record<string, unknown>[] {
  const value = Array.isArray(result) ? jsonify(result[0]) : undefined;
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  return typeof value === "object" && value !== null ? [value as Record<string, unknown>] : [];
}
const q = async (sql: string, params?: Record<string, unknown>) => rows(await db!.query(sql, params));
const wsRows = rows;
const queryClient = (): Queryable => ({ query: async (sql, params) => await db!.query(sql, params) });

const fakeIdp = {
  async ensureUser(input: { email: string; displayName: string; cancellationToken?: string }) {
    const email = input.email.toLowerCase();
    const existing = idpUsers.get(email);
    if (existing) return { user: existing, created: false, activationUrl: null };
    const user = { id: `sub-${email.split("+")[1]!.split("@")[0]}`, email, displayName: input.displayName, status: "provisioned" };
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
    cancellationAttempts.set(token, (cancellationAttempts.get(token) ?? 0) + 1);
    const email = cancellationProofs.get(token);
    if (email) {
      const user = idpUsers.get(email);
      if (user && user.status !== "provisioned") throw new IdpAdminError("idp-admin-cancellation-failed", "invalid_state", 409);
      idpUsers.delete(email);
    }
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
        const gate = suspendedAssignment;
        if (gate && input.idempotencyKey === gate.key + ":assign") {
          gate.entered.resolve();
          await gate.finish.promise;
          throw new Error("test fixture ended suspended assignment");
        }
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

async function openWsDb(dbName: string): Promise<Queryable> {
  const conn = new Surreal();
  // Register before connecting so a later select/setup error cannot lose the socket.
  workspaceSockets.add(conn);
  await conn.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" } });
  await conn.use({ namespace: NAMESPACE, database: dbName });
  return { query: async (sql, params) => await conn.query(sql, params) };
}

async function closeWorkspaceSockets() {
  const results = await Promise.allSettled(Array.from(workspaceSockets, async (conn) => {
    await conn.close();
    workspaceSockets.delete(conn);
  }));
  const failed = results.filter(result => result.status === "rejected").length;
  if (failed) throw new Error(`test-kit fixture failed to close ${failed} workspace socket(s)`);
}

function kit(invites: TestKitDeps["invites"] = inviteService(), getSystemDb: TestKitDeps["getSystemDb"] = async () => queryClient(), disableIdpUser: ((userId: string) => Promise<void>) | undefined, dropDatabaseOverride?: (name: string) => Promise<void>, workspaceDbOverride?: (dbName: string) => Promise<Queryable>, protectedEmails: readonly string[] = []) {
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
    idpFindUser: async (email) => { const u = await fakeIdp.findUserByEmail(email); return u ? { id: u.id, status: u.status } : null; },
    reaperDeps: async () => ({
      systemDb: queryClient(),
      dropDatabase: dropDatabaseOverride ?? (async (name: string) => { await db!.query(`REMOVE DATABASE IF EXISTS ${name};`); }),
      cancelIdpProvision: fakeIdp.cancelProvision, disableIdpUser: disableIdpUser ?? fakeIdp.disableUser.bind(fakeIdp),
      now: () => new Date(Date.now() + clockOffset),
      workspaceDb: workspaceDbOverride ?? openWsDb,
      log: () => {},
    }),
    emailPattern: "kit[+][a-z0-9-]+@example[.]com",
    maxActive: MAX_ACTIVE,
    protectedEmails,
    now: () => new Date(Date.now() + clockOffset),
  });
}

const provisionArgs = (name: string) => ({ email: `kit+${name}@example.com`, displayName: name, workspaceSlug: `kit-${name}` });
const subjectRow = async (subject: string) => (await q(`SELECT origin, expires_at FROM test_subject WHERE subject = $subject;`, { subject }))[0];
const databases = async () => Object.keys(((await q(`INFO FOR NS;`))[0]?.databases ?? {}) as Record<string, unknown>);
const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: { code?: string }) => error.code ?? String(error));

async function interruptedWithIdpUser(name: string, actor = AGENT) {
  const { email, workspaceSlug } = provisionArgs(name);
  const token = crypto.randomUUID();
  const { user } = await fakeIdp.ensureUser({ email, displayName: name, cancellationToken: token });
  const key = `test-kit:${stableSha256(email).slice(0, 32)}`;
  const recordId = `ops_invitation:${stableSha256(key).slice(0, 40)}`;
  const execution = { id: crypto.randomUUID(), deadline: new Date(Date.now() + 60_000) };
  const store = new SurrealInviteAuditStore(async () => queryClient() as never);
  await store.claim({
    execution, recordId, idempotencyKey: key, operatorSubject: actor.subject, authorizedCapability: "subscription.manage",
    email, displayName: name, workspaceSlug, workspaceName: name, planKey: "trial", reason: "fixture",
    requestDigest: stableSha256(name), testKitCancellationToken: token,
  });
  await store.saveActivationUrl(recordId, null, user.id, execution);
  const id = new StringRecordId(recordId);
  await q(`UPDATE $id SET processing_since = time::now() - 16m, execution_until = time::now() - 1s;`, { id });
  return { id, email, token, user, workspaceSlug };
}

async function recoverySnapshot(name: string, expiredRequest = false, testKit = true) {
  const args = provisionArgs(name);
  const key = testKit ? `test-kit:${stableSha256(args.email).slice(0, 32)}` : `ops-${name}`;
  const recordId = `ops_invitation:${stableSha256(key).slice(0, 40)}`;
  const id = new StringRecordId(recordId);
  const token = crypto.randomUUID();
  const { user, activationUrl } = await fakeIdp.ensureUser({ ...args, cancellationToken: testKit ? token : undefined });
  const input = {
    ...args, workspaceName: args.displayName, planKey: "trial",
    quotaPlanRevisionId: DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION,
    aiAllowance: { amount: 100, expiresAt: new Date(Date.now() + (expiredRequest ? -DAY : DAY)).toISOString(), label: "测试物料 AI 额度" },
    reason: "fixture", idempotencyKey: key,
  };
  const digest = stableSha256(JSON.stringify({
    email: input.email, displayName: input.displayName, workspaceSlug: input.workspaceSlug, workspaceName: input.workspaceName,
    planKey: input.planKey, productPlanRevisionId: null, quotaPlanRevisionId: input.quotaPlanRevisionId,
    aiAllowance: testKit ? { ...input.aiAllowance, expiresAt: undefined } : input.aiAllowance, reason: input.reason,
  }));
  const execution = { id: crypto.randomUUID(), deadline: new Date(Date.now() + 60_000) };
  const store = new SurrealInviteAuditStore(async () => queryClient());
  await store.claim({
    ...input, execution, recordId, operatorSubject: AGENT.subject, authorizedCapability: "subscription.manage",
    requestDigest: digest, testKitCancellationToken: testKit ? token : undefined, recoveryInput: input,
  });
  await store.saveActivationUrl(recordId, activationUrl, user.id, execution);
  await db!.query("UPDATE $id SET processing_since = time::now() - 16m, execution_until = time::now() - 1s;", { id });
  return { args, input, id, recordId, token, user };
}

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
    // 本机共享夹具持续执行 RPC。隔离实验中额外心跳与查询并行时出现 1002，保留真实断连失败。
    await db.connect(`${endpoint}/rpc`, { pingInterval: 0, authentication: { username: "root", password: "root" } });
    await db.use({ namespace: NAMESPACE, database: "_system" });
    await ensurePlatformContentSchema(db, { namespace: NAMESPACE });
    await db.use({ namespace: NAMESPACE, database: "_system" });
    const migrationsUrl = new URL("../../../shared/sql/system/", import.meta.url);
    for (const migration of (await readdir(migrationsUrl)).filter((e) => /^\d{3}-.+\.surql$/u.test(e)).sort()) {
      await runMigrationSqlWithConflictRetry(
        db, await readFile(new URL(migration, migrationsUrl), "utf8"), Number(migration.slice(0, 3)),
      );
    }
    // 运营登记的测试账号 A 与其测试 workspace（signal-test-1113 的形状）
    await db.query(`
      INSERT INTO workspace { id: workspace:a, slug: "signal-test-a", name: "A", db_name: "ws_signal_test_a", owner_subject: "${A}", status: "active", test_expires_at: <datetime>$exp };
      INSERT INTO user_workspace_index { subject: "${A}", email: "ops-a@example.com", workspace: workspace:a, db_name: "ws_signal_test_a", role: "admin" };
      INSERT INTO test_subject { subject: "${A}", email: "ops-a@example.com", expires_at: <datetime>$exp, origin: "ops" };
      CREATE billing_account:test_subject_a CONTENT { account_key: "personal:${A}", name: "A", kind: "personal", status: "active" };
      CREATE billing_account_member CONTENT { billing_account: billing_account:test_subject_a, subject: "${A}", role: "owner", status: "active" };
      DEFINE DATABASE ws_signal_test_a;
    `, { exp: new DateTime(new Date(Date.now() + 20 * DAY)) });
  }, 180_000);

  afterAll(async () => {
    try {
      // Safety net if a hook failed; still release the main fixture below.
      await closeWorkspaceSockets();
    } finally {
      try { await db?.close(); } catch { /* noop */ }
      if (server) {
        server.kill();
        await server.exited;
      }
      if (workingDirectory) await rm(workingDirectory, { recursive: true, force: true });
    }
  });

  beforeEach(() => { assignBehaviour = "ok"; clockOffset = 0; });

  afterEach(async () => {
    const gate = suspendedAssignment;
    try {
      if (!gate) return;
      gate.finish.resolve();
      // finally 先归还前台租约，再移除本键；不清空共享集合，也不等待别人的任务。
      const until = performance.now() + 10_000;
      while (runningTestKitProvisions.has(gate.key) && performance.now() < until) await Bun.sleep(10);
      expect(runningTestKitProvisions.has(gate.key)).toBe(false);
    } finally {
      suspendedAssignment = undefined;
      await closeWorkspaceSockets();
    }
  }, 15_000);

  async function prepareScrub(prefix: string) {
    const targetName = `member-cleanup-${prefix}`;
    const ownerNames = [`member-owner-a-${prefix}`, `member-owner-b-${prefix}`];
    for (const name of [...ownerNames, targetName]) {
      const result = await kit().provision(AGENT, provisionArgs(name));
      expect(result).toMatchObject({status:"completed"});
      const marker = await subjectRow(`sub-${name}`);
      expect(marker?.origin).toBe(TestKitService.originFor(AGENT.subject));
      expect(marker?.expires_at).toBeDefined();
      const [workspace] = await q("SELECT test_origin,test_expires_at FROM workspace WHERE slug=$slug;", {slug:`kit-${name}`});
      expect(workspace?.test_origin).toBe(TestKitService.originFor(AGENT.subject));
      expect(workspace?.test_expires_at).toBeDefined();
    }
    const subject = `sub-${targetName}`;
    const email = provisionArgs(targetName).email;
    const ownDb = `ws_kit_${targetName.replaceAll("-","_")}`;
    const ownerDbs: string[] = [];
    for (const name of ownerNames) {
      const slug = `kit-${name}`;
      expect(await kit().addMember(AGENT,{workspaceSlug:slug,email})).toMatchObject({added:true});
      await db!.query(`UPDATE user_workspace_index SET subject=$subject WHERE email=$email
          AND subject=NONE AND workspace IN (SELECT VALUE id FROM workspace WHERE slug=$slug);`,
        {subject,email,slug});
      const dbName = `ws_kit_${name.replaceAll("-","_")}`;
      ownerDbs.push(dbName);
      const ws = await openWsDb(dbName);
      await ws.query(`
        DEFINE TABLE user SCHEMALESS;
        CREATE user:owner SET subject=$owner,email=$ownerEmail,kind="human",is_admin=true,disabled_at=NONE;
        CREATE user:member SET subject=$subject,email=$email,kind="human",is_admin=false,disabled_at=NONE;
      `,{owner:`sub-${name}`,ownerEmail:provisionArgs(name).email,subject,email});
    }
    // Product orders durable workspace references, not names. Align the two chosen
    // independently verified fixture targets with that actual ordering.
    const ordered=await q("SELECT VALUE db_name FROM workspace WHERE db_name IN $names ORDER BY id;",{names:ownerDbs});
    ownerDbs.splice(0,ownerDbs.length,...ordered.map(String));
    const allowed = new Set(ownerDbs);
    const guardDrop = async (name: string) => {
      if (name !== ownDb) throw new Error("fixture attempted to drop another workspace");
      await db!.query(`REMOVE DATABASE IF EXISTS ${name};`);
    };
    const memberActive = async (name: string) => {
      if (!allowed.has(name)) throw new Error("fixture inspected an unregistered workspace");
      const ws = await openWsDb(name);
      const result = wsRows(await ws.query(`SELECT id FROM user WHERE subject=$subject AND disabled_at=NONE;`,{subject}));
      const owner = wsRows(await ws.query("SELECT id FROM user WHERE id=user:owner AND disabled_at=NONE;"));
      expect(owner).toHaveLength(1);
      return result.length === 1;
    };
    const indexCount = async () => (await q("SELECT id FROM user_workspace_index WHERE subject=$subject;",{subject})).length;
    const checkCompletion = async (result: unknown) => {
      expect(result).toMatchObject({workspacesPurged:0,workspacesSkipped:0,userRowsScrubbed:1,idpDisabled:true});
      expect(await subjectRow(subject)).toBeUndefined();
      expect(await indexCount()).toBe(0);
      expect(await databases()).not.toContain(ownDb);
      for(const name of ownerNames) expect(await subjectRow(`sub-${name}`)).toMatchObject({origin:TestKitService.originFor(AGENT.subject)});
      for(const name of ownerDbs) expect(await databases()).toContain(name);
      const [receipt] = await q("SELECT test_kit_purged_at,test_kit_member_cleanup_at FROM ops_invitation WHERE idp_user_id=$subject;",{subject});
      expect(receipt?.test_kit_purged_at).not.toBeNull();
      expect(receipt?.test_kit_purged_at).not.toBeUndefined();
      expect(receipt?.test_kit_member_cleanup_at).toBeDefined();
      const status = await codeOf(kit().status(AGENT,{email}));
      expect(status).toBe("purged");

    };
    const checkIncomplete=async()=>{
      const [record]=await q("SELECT purge_in_progress,purge_member_manifest,purge_attempt FROM test_subject WHERE subject=$subject;",{subject});
      expect(record?.purge_in_progress).toBe(true);
      expect((record?.purge_member_manifest as Array<{database:string}>).map(x=>x.database).sort()).toEqual(ownerDbs.slice().sort());
      expect(record?.purge_attempt??null).toBeNull();
      expect(await indexCount()).toBe(2);
      expect(await databases()).not.toContain(ownDb);
      expect(await q("SELECT id FROM ops_invitation WHERE idp_user_id=$subject AND (test_kit_purged_at!=NONE OR test_kit_member_cleanup_at!=NONE);",{subject})).toEqual([]);
      expect(await codeOf(kit().status(AGENT,{email}))).toBe("purge_in_progress");
      expect((await kit().list(AGENT)).subjects.find(row=>row.subject===subject)).toMatchObject({purgeInProgress:true});
    };
    return {targetName,ownerNames,ownerDbs,subject,email,ownDb,allowed,guardDrop,memberActive,indexCount,checkCompletion,checkIncomplete};
  }

  localTest("成员清理遇到单库拒绝时保留原范围并从中断处收尾", async () => {
    const f = await prepareScrub("event");
    const failedDb = f.ownerDbs[1]!;
    const firstDb = f.ownerDbs[0]!;
    const deniedWs = await openWsDb(failedDb);
    expect(await f.memberActive(firstDb)).toBe(true);
    expect(await f.memberActive(failedDb)).toBe(true);
    await deniedWs.query(`
      DEFINE EVENT fixture_scrub_refused ON TABLE user
        WHEN $event="UPDATE" AND $after.id=user:member AND $after.disabled_at!=NONE
        THEN { THROW "synthetic-member-scrub-rejected"; };
    `);
    let denied = 0;
    const scopedKit = kit(inviteService(),undefined,undefined,f.guardDrop,async name=>{
      if(!f.allowed.has(name)) throw new Error("fixture touched an unregistered workspace");
      const ws = await openWsDb(name);
      return { async query(sql,params) {
        try { return await ws.query(sql,params); }
        catch(error) {
          if(name===failedDb && sql.includes("UPDATE user SET disabled_at")) {
            expect(String(error)).toContain("synthetic-member-scrub-rejected");
            denied++;
          }
          throw error;
        }
      } };
    });
    const args={subject:f.subject,confirm:`purge ${f.subject}`};
    expect(await codeOf(scopedKit.purge(AGENT,args))).not.toBeNull();
    expect(denied).toBe(1);
    await f.checkIncomplete();
    expect(await f.memberActive(firstDb)).toBe(false);
    expect(await f.memberActive(failedDb)).toBe(true);
    expect(await codeOf(scopedKit.purge(AGENT,args))).not.toBeNull();
    expect(denied).toBe(2);
    await f.checkIncomplete();
    expect(await f.memberActive(failedDb)).toBe(true);
    // An already-recorded index can disappear while cleanup is paused. Resume
    // using the persisted original scope rather than rediscovering a smaller set.
    await q("DELETE user_workspace_index WHERE subject=$subject AND db_name=$dbname;",{subject:f.subject,dbname:failedDb});
    expect(await f.indexCount()).toBe(1);
    await deniedWs.query("REMOVE EVENT fixture_scrub_refused ON TABLE user;");
    const repaired = await scopedKit.purge(AGENT,args);
    await f.checkCompletion(repaired);
    expect(await f.memberActive(failedDb)).toBe(false);
    expect(await f.memberActive(firstDb)).toBe(false);
    expect(await scopedKit.purge(AGENT,args)).toMatchObject({alreadyPurged:true,userRowsScrubbed:0});
    // 只清理本诊断新建、已明确 test-kit 标记的所有者夹具；不使用任何现有账号。
    for(const name of f.ownerNames) await kit().purge(AGENT,{subject:`sub-${name}`,confirm:`purge sub-${name}`});
  },60_000);

  localTest("成员清理在真实提交冲突后重新核对原范围", async () => {
    const f = await prepareScrub("conflict");
    const failedDb = f.ownerDbs[1]!;
    const firstDb = f.ownerDbs[0]!;
    async function conn() {
      const c = new Surreal();
      workspaceSockets.add(c);
      await c.connect(`${endpoint}/rpc`,{authentication:{username:"root",password:"root"},namespace:NAMESPACE,database:failedDb});
      return c;
    }
    const competitor = await conn();
    let conflicts = 0;
    const scopedKit = kit(inviteService(),undefined,undefined,f.guardDrop,async name=>{
      if(!f.allowed.has(name)) throw new Error("fixture touched an unregistered workspace");
      if(name!==failedDb) return openWsDb(name);
      const ws = await conn();
      return {async query(sql,params) {
        if (!sql.includes("UPDATE user SET disabled_at")) return ws.query(sql,params).collect();
        const tx = await ws.beginTransaction();
        try {
          await tx.query(sql,params).collect();
          await competitor.query("UPDATE user:member SET updated_at=time::now();").collect();
          const error = await tx.commit().then(()=>undefined,(cause:unknown)=>cause);
          expect(isAtomicConflict(error)).toBe(true);
          conflicts++;
          throw error;
        } catch(error) {
          await tx.cancel().catch(()=>undefined);
          throw error;
        }
      }};
    });
    const args={subject:f.subject,confirm:`purge ${f.subject}`};
    expect(await codeOf(scopedKit.purge(AGENT,args))).not.toBeNull();
    expect(conflicts).toBe(1);
    await f.checkIncomplete();
    expect(await f.memberActive(firstDb)).toBe(false);
    expect(await f.memberActive(failedDb)).toBe(true);
    const fixed = await kit().purge(AGENT,args);
    await f.checkCompletion(fixed);
    expect(await f.memberActive(failedDb)).toBe(false);
    expect(await f.memberActive(firstDb)).toBe(false);
    expect(await kit().purge(AGENT,args)).toMatchObject({alreadyPurged:true,userRowsScrubbed:0});
    for(const name of f.ownerNames) await kit().purge(AGENT,{subject:`sub-${name}`,confirm:`purge sub-${name}`});
  },60_000);

  localTest("成员清理响应不明时不提前完成，再次读回已有结果", async () => {
    const f=await prepareScrub("receipt");
    const target=f.ownerDbs[1]!;
    let unknown=0;
    const wrapped=kit(inviteService(),undefined,undefined,f.guardDrop,async name=>{
      if(!f.allowed.has(name)) throw new Error("fixture outside registered scope");
      const ws=await openWsDb(name);
      return {async query(sql,params){
        const result=await ws.query(sql,params);
        if(name===target&&sql.includes("UPDATE user SET disabled_at")){
          unknown++;
          throw new Error("fixture response unavailable after committed update");
        }
        return result;
      }};
    });
    const args={subject:f.subject,confirm:`purge ${f.subject}`};
    expect(await codeOf(wrapped.purge(AGENT,args))).not.toBeNull();
    expect(unknown).toBe(1);
    await f.checkIncomplete();
    expect(await f.memberActive(f.ownerDbs[0]!)).toBe(false);
    expect(await f.memberActive(target)).toBe(false);
    expect(await kit().purge(AGENT,args)).toMatchObject({workspacesPurged:0,workspacesSkipped:0,userRowsScrubbed:0,idpDisabled:true});
    expect(await codeOf(kit().status(AGENT,{email:f.email}))).toBe("purged");
    expect((await q("SELECT id FROM ops_invitation WHERE idp_user_id=$subject AND test_kit_purged_at!=NONE AND test_kit_member_cleanup_at!=NONE;",{subject:f.subject}))).toHaveLength(1);
    for(const name of f.ownerNames) await kit().purge(AGENT,{subject:`sub-${name}`,confirm:`purge sub-${name}`});
  },60_000);

  localTest("049：test.provision 能力可写入，开通行带清理标记字段", async () => {
    await db!.query(`
      INSERT INTO platform_operator { subject: "agent-arch", display_name: "测试物料 agent", status: "active", kind: "agent" };
      INSERT INTO platform_operator_capability { operator: (SELECT VALUE id FROM ONLY platform_operator WHERE subject = "agent-arch" LIMIT 1), capability: "test.provision", status: "active", granted_by_subject: "t" };
    `);
    expect((await q(`SELECT VALUE capability FROM platform_operator_capability;`)) as unknown[]).toContain("test.provision");
  });

  localTest("只读盘点运营登记主体：显式 includeUnowned 才允许，输出脱敏元数据和计数", async () => {
    expect(await codeOf(kit().inspect(AGENT, { subject: A }))).toBe("not_owned");
    const out = await kit().inspect(AGENT, { subject: A.slice(0, 8), includeUnowned: true }) as Record<string, unknown>;
    expect(out).toMatchObject({
      subject: A,
      emailMasked: "op…@example.com",
      origin: "ops",
      ownership: "unowned_registry",
      billingAccounts: [{ accountKey: `personal:${A}`, kind: "personal", status: "active", memberRole: "owner", memberStatus: "active", memberCount: 1, subscriptionCount: 0, billingTransactionCount: 0, billingSubscriptionCount: 0, paddleCheckoutClaimCount: 0 }],
      memberships: [{ slug: "signal-test-a", role: "admin" }],
    });
    expect(out.workspaces).toMatchObject([{ slug: "signal-test-a", name: "A", memberCount: 1 }]);
    expect(JSON.stringify(out)).not.toContain("ops-a@example.com");
  });

  localTest("native-chat-test 受控清理：只收过期登记主体，支付/认领证据先挡住，成功后保留 IdP", async () => {
    const subject = "sub-nativepurge";
    const email = "native+signal@example.com";
    idpUsers.set(email, { id: subject, email, displayName: "native", status: "active" });
    const future = new DateTime(new Date(Date.now() + DAY));
    const past = new DateTime(new Date(Date.now() - 1000));
    await db!.query(`
      INSERT INTO workspace { id: workspace:nativepurge, slug: "native-purge", name: "Native purge", db_name: "ws_nativepurge", owner_subject: $subject, status: "active", test_origin: "native-chat-test", test_expires_at: <datetime>$future };
      INSERT INTO user_workspace_index { subject: $subject, email: $email, workspace: workspace:nativepurge, db_name: "ws_nativepurge", role: "admin" };
      INSERT INTO test_subject { subject: $subject, email: $email, expires_at: <datetime>$future, origin: "native-chat-test" };
      CREATE billing_account:nativepurge CONTENT { account_key: $accountKey, name: "Native", kind: "personal", status: "active" };
      CREATE billing_account_member CONTENT { billing_account: billing_account:nativepurge, subject: $subject, role: "owner", status: "active" };
      DEFINE DATABASE ws_nativepurge;
    `, { subject, email, future, accountKey: `personal:${subject}` });
    expect(await codeOf(kit().purgeNativeChatTest(AGENT, { subject, confirm: `purge ${subject}` }))).toBe("subject_not_expired");

    await db!.query(`UPDATE test_subject SET expires_at = <datetime>$past WHERE subject = $subject;`, { subject, past });
    await db!.query(`
      CREATE paddle_checkout_claim CONTENT {
        workspace: workspace:nativepurge, billing_account: billing_account:nativepurge,
        subject: $subject, customer_id: "ctm_test", expires_at: <datetime>$future
      };
    `, { subject, future });
    expect(await codeOf(kit().purgeNativeChatTest(AGENT, { subject, confirm: `purge ${subject}` }))).toBe("billing_evidence_present");
    expect(await databases()).toContain("ws_nativepurge");
    await db!.query(`DELETE paddle_checkout_claim WHERE billing_account = billing_account:nativepurge;`);

    const out = await kit().purgeNativeChatTest(AGENT, { subject, confirm: `purge ${subject}` }) as Record<string, unknown>;
    expect(out).toMatchObject({ subject, workspacesPurged: 1, workspacesSkipped: 0, idpDisabled: false, idpDisableReason: "preserved", idpPreserved: true, idpStatus: "active" });
    expect(await databases()).not.toContain("ws_nativepurge");
    expect(await subjectRow(subject)).toBeUndefined();
    expect(await q(`SELECT id FROM billing_account WHERE account_key = $key;`, { key: `personal:${subject}` })).toEqual([]);
    expect((await fakeIdp.findUserByEmail(email))?.status).toBe("active");
    expect(await q(`SELECT subject, action, email_domain FROM test_subject_purge_audit WHERE subject = $subject;`, { subject }))
      .toMatchObject([{ subject, action: "idp_user_preserved", email_domain: "example.com" }]);
  });

  async function seedQuotaChildren(slug: string) {
    await db!.query(`
      LET $target = (SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1);
      LET $op = type::record("quota_materialization_operation", $slug);
      CREATE $op SET workspace=$target, entitlement=resource_entitlement:fixture,
        projection=quota_policy_projection:fixture, status="succeeded", idempotency_key=$slug,
        request_id=$slug, correlation_id=$slug;
      FOR $n IN [1, 2] {
        CREATE quota_materialization_attempt SET operation=$op, attempt_number=$n, fencing_token=1,
          worker_id="fixture", outcome="succeeded", started_at=time::now(), completed_at=time::now(),
          duration_ms=1, correlation_id=$slug, causation_id=$slug;
      };
      LET $notice = type::record("quota_notification_outbox", $slug);
      CREATE $notice SET workspace=$target, alert_state=quota_alert_state:fixture, audience="workspace_admin",
        channel="in_app", dedupe_key=$slug, payload={}, correlation_id=$slug, causation_id=$slug;
      CREATE quota_notification_delivery SET notification=$notice, status="delivered";
    `, { slug });
  }
  const quotaRows = async (slug: string) => Promise.all([
    q("SELECT * FROM quota_materialization_operation WHERE id = type::record('quota_materialization_operation', $slug);", { slug }),
    q("SELECT * FROM quota_notification_outbox WHERE id = type::record('quota_notification_outbox', $slug);", { slug }),
    q("SELECT * FROM quota_materialization_attempt WHERE operation = type::record('quota_materialization_operation', $slug) ORDER BY attempt_number;", { slug }),
    q("SELECT * FROM quota_notification_delivery WHERE notification = type::record('quota_notification_outbox', $slug);", { slug }),
  ]);

  localTest("试用清理闭环：正式 purge 移除四张表且保留旁户资格", async () => {
    const subject = "sub-cleantrial";
    const service = kit();
    for (const name of ["cleantrial", "othertrial"]) {
      expect(await service.provision(AGENT, { ...provisionArgs(name), trialReady: true })).toMatchObject({ status: "completed" });
    }
    const params = { subject, personal: "personal:" + subject };
    await db!.query(`
      LET $account=(SELECT VALUE id FROM ONLY billing_account WHERE account_key=$personal LIMIT 1);
      LET $at=time::now();
      CREATE pro_trial_claim:cleantrial SET billing_account=$account, subject=$subject, name="Synthetic", slug="kit-cleantrial",
        request_key="cleantrial", started_at=$at, ends_at=$at+7d, offer={fixture:true}, state="active";
      CREATE pro_trial_slot:cleantrial SET billing_account=$account, current_claim=pro_trial_claim:cleantrial;
      CREATE pro_trial_job:cleantrial SET subject=$subject,account_key=$personal,request_key="cleantrial",
        offer_revision="fixture",name="Synthetic",slug="kit-cleantrial",state="succeeded";
    `,params).collect();
    const [bid] = await q("SELECT id FROM billing_account WHERE account_key=$personal;", params);
    await service.purge(AGENT, {subject, confirm:"purge " + subject});
    expect(await q("SELECT * FROM pro_trial_eligibility WHERE billing_account=$bid;", {bid:bid!.id})).toHaveLength(0);
    expect(await q("SELECT * FROM pro_trial_claim:cleantrial;")).toHaveLength(0);
    expect(await q("SELECT * FROM pro_trial_job:cleantrial;")).toHaveLength(0);
    expect(await q("SELECT * FROM pro_trial_slot:cleantrial;")).toHaveLength(0);
    expect(await q('SELECT * FROM pro_trial_eligibility WHERE billing_account.account_key="personal:sub-othertrial";')).toHaveLength(1);
    await service.purge(AGENT, {subject:"sub-othertrial", confirm:"purge sub-othertrial"});
  }, 30_000);

  localTest("跨 agent 到期：关闭零副作用、受保护/真实成员跳过、租约和公司告警", async () => {
    const start=new Date(Date.now()+10*DAY);
    const ids=["expiry-a","expiry-b","expiry-protected","expiry-unmarked","expiry-mixed","expiry-fails"];
    const marker=new Set(ids.filter(k=>k!=="expiry-unmarked"));
    let activeCalls:string[]=[]; const alarms:string[]=[]; const drops:string[]=[];
    const shard = async (name:string):Promise<Queryable> => ({query:async(sql,params)=>{
      const session=await db!.forkSession();
      try {await session.use({namespace:NAMESPACE,database:name}); return await session.query(sql,params);}
      finally {await session.closeSession();}
    }});
    for (const [i,s] of ids.entries()) {
      const slug=s==="expiry-protected" ? "qa-shared-hold" : "qa-"+s;
      const origin="test-kit:agent-"+String(i%2), name="ws_fixture_expiry_"+i;
      await db!.query("DEFINE DATABASE "+name+";");
      await (await shard(name)).query('DEFINE TABLE user SCHEMALESS; CREATE user:owner SET subject=$s, kind="human";',{s});
      await db!.query(`INSERT INTO test_subject {subject:$s,email:$email,origin:$origin,expires_at:time::now()-1h};
        CREATE workspace CONTENT {slug:$slug,name:"synthetic",db_name:$name,owner_subject:$s,status:"active",test_origin:$origin,test_expires_at:time::now()-1h};
        INSERT INTO user_workspace_index {subject:$s,email:$email,workspace:(SELECT VALUE id FROM ONLY workspace WHERE slug=$slug LIMIT 1),db_name:$name,role:"admin"};`,
        {s,origin,slug,name,email:"qa-"+s+"@qa.maplayer.top"});
    }
    await db!.query(`INSERT INTO user_workspace_index {subject:"other", workspace:(SELECT VALUE id FROM ONLY workspace WHERE slug="qa-expiry-mixed" LIMIT 1),
      db_name:"ws_fixture_expiry_4",role:"participant"};`);
    await (await shard("ws_fixture_expiry_4")).query('CREATE user:unknown SET subject="real-not-tagged";');
    const d: ExpiryDeps = {db:queryClient(), wsDb:shard,
      now:start, protectedSubjects:[],protectedEmails:[],protectedSlugs:["qa-shared-hold"],idp:async(s,w)=>{if(w) activeCalls.push(s);
        if(w && s==="expiry-fails") throw new Error("unavailable");return marker.has(s);}};
    const job={...d, enabled:false,dropDatabase:async(s:string)=>{if(!/^ws_fixture_expiry_\d+$/.test(s)) throw Error("unexpected test scope"); await db!.query("REMOVE DATABASE "+s+";"); drops.push(s);},alert:async(a:{key:string})=>{alarms.push(a.key);}};
    expect(await runDailyTestKitExpiry(job)).toEqual({state:"off"});
    // Exercise both absence and presence of the legacy optional reference table.
    expect(await classify(d,"expiry-a")).toMatchObject({mode:"eligible"});
    await db!.query("DEFINE TABLE IF NOT EXISTS quota_lifecycle_intent SCHEMALESS;");
    await db!.query(`CREATE quota_lifecycle_intent:fixture SET workspaces=(SELECT VALUE id FROM workspace WHERE slug IN ['qa-expiry-a','qa-expiry-b']);`);
    expect(await classify(d,"expiry-a")).toMatchObject({mode:"held",reason:"shared_quota_lifecycle"});
    await db!.query("DELETE quota_lifecycle_intent:fixture;");
    await db!.query(`CREATE paddle_checkout_claim:fixture SET workspace=(SELECT VALUE id FROM ONLY workspace WHERE slug="qa-expiry-a" LIMIT 1),
      billing_account=billing_account:other,subject="another",customer_id="test-fixture",expires_at=time::now()+1d;`);
    expect(await classify(d,"expiry-a")).toMatchObject({mode:"held",reason:"linked_billing_evidence"});
    await db!.query("DELETE paddle_checkout_claim:fixture;");
    const plan=await previewExpiry(d);
    expect(plan.rows.filter(r=>r.mode==="eligible").map(r=>r.subject)).toEqual(["expiry-a","expiry-b","expiry-fails"]);
    expect(plan.rows.find(r=>r.subject==="expiry-protected")?.reason).toBe("protected_fixture");
    expect(plan.rows.find(r=>r.subject==="expiry-unmarked")?.reason).toBe("idp_source_not_verified");
    expect(plan.rows.find(r=>r.subject==="expiry-mixed")?.mode).toBe("held");
    expect((await classify(d,"expiry-a")).mode).toBe("eligible");
    expect(plan.protectionSha256).toBe(protectionFingerprint(d));
    expect(plan.protectionSha256).not.toBe(protectionFingerprint({...d,protectedSlugs:[]}));
    expect(JSON.stringify(plan)).not.toContain("@");expect(alarms).toEqual([]);expect(drops).toEqual([]);expect(activeCalls).toEqual([]);
    expect(await q("SELECT id FROM test_kit_expiry_day;")).toEqual([]);
    // 缺到期标记的旧库待核对；标记齐全且独立归属的合成账号仍应正常清理。
    await db!.query("UPDATE workspace SET test_expires_at=NONE WHERE slug='qa-expiry-a';");
    await seedQuotaChildren("qa-expiry-a");
    await seedQuotaChildren("qa-expiry-b");
    const heldQuota=await quotaRows("qa-expiry-a");
    expect(heldQuota.map(group => group.length)).toEqual([1, 1, 2, 1]);
    expect((await quotaRows("qa-expiry-b")).map(group => group.length)).toEqual([1,1,2,1]);
    const pair=await Promise.all([runDailyTestKitExpiry({...job,enabled:true}),runDailyTestKitExpiry({...job,enabled:true})]);
    expect(pair.filter(x=>x.state==="already_ran")).toHaveLength(1);
    expect(pair.find(x=>x.state==="finished")).toMatchObject({processed:1,failed:1,markerWorkspacesSkipped:1,markerReview:{missingTestMarkerCount:1}});expect(activeCalls).toEqual(["expiry-b","expiry-fails"]);
    expect(await quotaRows("qa-expiry-a")).toEqual(heldQuota);
    expect(await quotaRows("qa-expiry-b")).toEqual([[], [], [], []]);
    expect(drops).toEqual(["ws_fixture_expiry_1"]);expect(alarms).toHaveLength(1);
    expect(await q('SELECT id FROM test_subject WHERE subject="expiry-a";')).toHaveLength(1);
    expect(await q('SELECT id FROM test_subject WHERE subject="expiry-b";')).toEqual([]);
    expect((await q('SELECT status,test_expires_at FROM workspace WHERE slug="qa-expiry-a";'))[0]).toEqual({status:"active"});
    expect(await q('SELECT id FROM test_subject WHERE subject="expiry-fails" AND expiry_claim!=NONE;')).toHaveLength(1);
    expect(await runDailyTestKitExpiry({...job,enabled:true})).toEqual({state:"already_ran"});
    activeCalls=[]; const tomorrow:ExpiryDeps={...d,now:new Date(start.getTime()+DAY),idp:async(s,w)=>{if(w)activeCalls.push(s);return marker.has(s);}};
    expect(await runDailyTestKitExpiry({...job,...tomorrow,enabled:true})).toMatchObject({processed:1,failed:0});
    expect(activeCalls).toEqual(["expiry-fails"]);
    expect(await databases()).toContain("ws_fixture_expiry_0");expect(await databases()).not.toContain("ws_fixture_expiry_1");expect(await databases()).toContain("ws_fixture_expiry_4");
    // An independent database models the legacy optional field; never alter the shared fixture's schema.
    const separate=await db!.forkSession();
    try {
      await db!.query("DEFINE DATABASE expiry_test_legacy;");
      await separate.use({namespace:NAMESPACE,database:"expiry_test_legacy"});
      const migrationsUrl=new URL("../../../shared/sql/system/",import.meta.url);
      for (const file of (await readdir(migrationsUrl)).filter(f=>/^\d{3}-.+\.surql$/.test(f)).sort())
        await runMigrationSqlWithConflictRetry(
          separate, await readFile(new URL(file, migrationsUrl), "utf8"), Number(file.slice(0, 3)),
        );
      await separate.query("DEFINE FIELD OVERWRITE expires_at ON test_subject TYPE option<datetime>;");
      await separate.query(`INSERT INTO test_subject {subject:"expiry-legacy", email:"qa-expiry-legacy@qa.maplayer.top", origin:"test-kit:legacy-agent"};`);
      marker.add("expiry-legacy");
      const isolated:ExpiryDeps={...tomorrow,db:{query:async(sql,p)=>await separate.query(sql,p)}};
      expect(await classify(isolated,"expiry-legacy")).toMatchObject({mode:"eligible",basis:"legacy_7d"});
      expect(rows(await separate.query('SELECT expires_at FROM test_subject WHERE subject="expiry-legacy";'))[0]?.expires_at).toBeUndefined();
      expect(await runDailyTestKitExpiry({...job,...isolated,enabled:true})).toMatchObject({failed:0,processed:1});
      expect(rows(await separate.query('SELECT id FROM test_subject WHERE subject="expiry-legacy";'))).toEqual([]);
    } finally { await separate.closeSession(); await db!.query("REMOVE DATABASE IF EXISTS expiry_test_legacy;"); }
  }, 150_000);

  localTest("所有者两库任一缺标：手动和独立到期全批保留，缺标计数不受展示过滤影响", async()=>{
    const namespace=`${NAMESPACE}_marker_review`;
    const separate=await db!.forkSession();
    const misses=["missing_expiry","missing_origin"] as const;
    const origin=TestKitService.originFor(AGENT.subject),drops:string[]=[],idpWrites:string[]=[];
    try {
      await db!.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`);
      await separate.use({namespace,database:"_system"});
      await separate.query("DEFINE DATABASE IF NOT EXISTS _system;");
      const migrationsUrl=new URL("../../../shared/sql/system/",import.meta.url);
      for(const file of (await readdir(migrationsUrl)).filter(f=>/^\d{3}-.+\.surql$/.test(f)).sort())
        await runMigrationSqlWithConflictRetry(separate,await readFile(new URL(file,migrationsUrl),"utf8"),Number(file.slice(0,3)));
      const local:Queryable={query:async(sql,params)=>await separate.query(sql,params)};
      for(const suffix of misses){
        const subject=`sub-marker-${suffix}`,slug=`qa-mark-${suffix.replaceAll("_","-")}`,good=`ws_marker_${suffix}_good`,held=`ws_marker_${suffix}_held`;
        const email=`qa-mark-${suffix.replaceAll("_","-")}@qa.maplayer.top`;
        await separate.query(`DEFINE DATABASE ${good}; DEFINE DATABASE ${held};
          CREATE test_subject CONTENT {subject:$subject,email:$email,origin:$origin,expires_at:time::now()-1d};
          CREATE workspace CONTENT {slug:$goodSlug,name:'Synthetic marker test',db_name:$good,owner_subject:$subject,status:'active',test_origin:$origin,test_expires_at:time::now()-1d};
          CREATE workspace CONTENT {slug:$heldSlug,name:'Synthetic marker test',db_name:$held,owner_subject:$subject,status:'active',${suffix==="missing_expiry"?"test_origin:$origin":"test_expires_at:time::now()-1d"}};
          FOR $w IN (SELECT id,db_name FROM workspace WHERE owner_subject=$subject) {INSERT INTO user_workspace_index {workspace:$w.id,db_name:$w.db_name,subject:$subject,email:$email,role:'admin'};};`,
          {subject,email,origin,good,held,goodSlug:`${slug}-good`,heldSlug:`${slug}-held`});
        for(const name of [good,held]){
          const ws=await separate.forkSession();try {await ws.use({namespace,database:name});await ws.query("DEFINE TABLE user SCHEMALESS; CREATE user:owner SET subject=$subject,kind='human';",{subject});}finally{await ws.closeSession();}
        }
      }
      const snap=async()=>JSON.stringify(jsonify(await separate.query(`SELECT * FROM test_subject ORDER BY subject;
        SELECT * FROM workspace ORDER BY slug; SELECT * FROM user_workspace_index ORDER BY id; RETURN (INFO FOR NS).databases;`)));
      const unchanged=await snap();
      const deps={systemDb:local,dropDatabase:async(name:string)=>{drops.push(name);throw Error("held fixture must not drop");},disableIdpUser:async(s:string)=>{idpWrites.push(s);throw Error("held fixture must not disable");}};
      for(const suffix of misses){
        const subject=`sub-marker-${suffix}`;
        expect(await purgeTestSubject(deps,subject)).toMatchObject({workspacesPurged:0,workspacesSkipped:2,physicalDropAttempts:0,userRowsScrubbed:0,idpDisabled:false,skipReason:"workspace_marker_unverified",markerReview:{missingTestMarkerCount:1,unregisteredOwnerCount:0,unverifiableOriginCount:0}});
        expect(await snap()).toBe(unchanged);
      }
      // Retain an actual durable, previously recognized synthetic manifest across a later hold.
      const subject="sub-marker-missing_expiry";
      await separate.query(`UPDATE test_subject SET purge_in_progress=true,purge_manifest=(SELECT <string>id AS ref,db_name AS database FROM workspace WHERE owner_subject=$subject),purge_member_manifest=[] WHERE subject=$subject;`,{subject});
      const withClaim=await snap();
      expect(await purgeTestSubject(deps,subject)).toMatchObject({workspacesPurged:0,workspacesSkipped:2,markerReview:{missingTestMarkerCount:1}});
      expect(await snap()).toBe(withClaim);
      const wsDb=async(name:string):Promise<Queryable>=>{throw Error(`held fixture must not open ${name}`);};
      const d:ExpiryDeps={db:local,wsDb,now:new Date(Date.now()+DAY),protectedEmails:[],protectedSubjects:[],idp:async(s,w)=>{if(w)idpWrites.push(s);return true;}};
      const preview=await previewExpiry(d);
      expect(preview.rows).toHaveLength(2);
      for(const row of preview.rows)expect(row).toMatchObject({mode:"held",reason:"workspace_marker_unverified",workspacesSkipped:2,markerReview:{missingTestMarkerCount:1}});
      expect(preview.rows.find(r=>r.subject==="sub-marker-missing_origin")?.workspaces).toHaveLength(1);
      expect(await runDailyTestKitExpiry({...d,enabled:true,dropDatabase:deps.dropDatabase,alert:async()=>{}})).toMatchObject({state:"finished",processed:0,failed:0,markerWorkspacesSkipped:4,markerReview:{missingTestMarkerCount:2}});
      expect(await snap()).toBe(withClaim);expect(drops).toEqual([]);expect(idpWrites).toEqual([]);
      for(const suffix of misses)for(const label of ["good","held"]){
        const ws=await separate.forkSession();try{await ws.use({namespace,database:`ws_marker_${suffix}_${label}`});expect(rows(await ws.query("SELECT id FROM user;"))).toHaveLength(1);}finally{await ws.closeSession();}
      }
      for(const mode of ["manual","expiry"] as const){
        const subject=`sub-marker-race-${mode}`,good=`ws_marker_race_${mode}_good`,held=`ws_marker_race_${mode}_held`;
        await separate.query(`DEFINE DATABASE ${good}; DEFINE DATABASE ${held};
          CREATE test_subject CONTENT {subject:$subject,email:$email,origin:$origin,expires_at:time::now()-1d};
          CREATE workspace CONTENT {slug:$goodSlug,name:'Synthetic marker race',db_name:$good,owner_subject:$subject,status:'active',test_origin:$origin,test_expires_at:time::now()-1d};
          CREATE workspace CONTENT {slug:$heldSlug,name:'Synthetic marker race',db_name:$held,owner_subject:$subject,status:'active',test_origin:$origin,test_expires_at:time::now()-1d};
          FOR $w IN (SELECT id,db_name FROM workspace WHERE owner_subject=$subject) {INSERT INTO user_workspace_index {workspace:$w.id,db_name:$w.db_name,subject:$subject,email:$email,role:'admin'};};`,
          {subject,email:`qa-marker-race-${mode}@qa.maplayer.top`,origin,good,held,goodSlug:`qa-marker-race-${mode}-good`,heldSlug:`qa-marker-race-${mode}-held`});
        for(const name of [good,held]){const ws=await separate.forkSession();try{await ws.use({namespace,database:name});await ws.query("DEFINE TABLE user SCHEMALESS; CREATE user:owner SET subject=$subject,kind='human';",{subject});}finally{await ws.closeSession();}}
        const prior=JSON.stringify(jsonify(await separate.query('SELECT * FROM test_subject WHERE subject=$subject;',{subject})));
        let changed=false;const fenced:Queryable={query:async(sql,params)=>{
          const claim=mode==="manual"?sql.includes("LET $indexes="):sql.includes("LET $claimed=")&&sql.includes("UPDATE workspace SET status='archived'");
          if(!changed&&claim&&(params?.subject??params?.s)===subject){changed=true;await separate.query("UPDATE workspace SET test_expires_at=NONE WHERE db_name=$held AND owner_subject=$subject;",{held,subject});}
          return local.query(sql,params);
        }};
        if(mode==="manual")expect(await purgeTestSubject({...deps,systemDb:fenced},subject)).toMatchObject({workspacesPurged:0,workspacesSkipped:2,physicalDropAttempts:0,markerReview:{missingTestMarkerCount:1}});
        else {
          // Only the initially fully marked race pair may be read for the ordinary
          // expiry membership precheck. Every already-held fixture still forbids opening its business DB.
          const raceWs=async(name:string):Promise<Queryable>=>{
            if(name!==good&&name!==held) throw Error("held fixture must not open");
            return {query:async(sql,params)=>{const ws=await separate.forkSession();try{await ws.use({namespace,database:name});return await ws.query(sql,params);}finally{await ws.closeSession();}}};
          };
          expect(await runDailyTestKitExpiry({...d,db:fenced,wsDb:raceWs,now:new Date(d.now.getTime()+DAY),enabled:true,dropDatabase:deps.dropDatabase,alert:async()=>{}})).toMatchObject({processed:0,failed:1,markerWorkspacesSkipped:8,markerReview:{missingTestMarkerCount:4}});
        }
        expect(changed).toBe(true);expect(JSON.stringify(jsonify(await separate.query('SELECT * FROM test_subject WHERE subject=$subject;',{subject})))).toBe(prior);
        expect(rows(await separate.query('SELECT VALUE status FROM workspace WHERE owner_subject=$subject ORDER BY id;',{subject}))).toEqual(["active","active"]);
        expect(await separate.query('RETURN [(INFO FOR NS).databases[$good]!=NONE,(INFO FOR NS).databases[$held]!=NONE];',{good,held})).toEqual([[true,true]]);
        expect(drops).toEqual([]);expect(idpWrites).toEqual([]);
      }
    }finally{await separate.closeSession(); /* whole isolated namespace remains until the test process is disposed */}
  },150_000);

  localTest("开通：登记 48 小时测试主体、标记 workspace、一次性链接；同邮箱重复调用幂等", async () => {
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
    const [opened] = await q(`SELECT created_at, test_kit_ttl_hours FROM ops_invitation WHERE email = "kit+b@example.com";`);
    expect(opened?.test_kit_ttl_hours).toBe(48);
    expect(Date.parse(String((await subjectRow("sub-b"))?.expires_at)) - Date.parse(String(opened?.created_at))).toBe(2 * DAY);
    expect((await q(`SELECT test_origin FROM workspace WHERE slug = "kit-b";`))[0]?.test_origin).toBe("test-kit:agent-arch");
    const again = await kit().provision(AGENT, provisionArgs("b")) as Record<string, unknown>;
    expect(again).toMatchObject({ status: "completed", subject: "sub-b", activationUrl: null });
    expect(await q(`SELECT * FROM ops_invitation WHERE email = "kit+b@example.com";`)).toHaveLength(1);
  });

  localTest("指定短 TTL 重试不能延长；主体与工作区同一到期时间", async () => {
    await kit().provision(AGENT, {...provisionArgs("short"),ttlHours:3});
    await kit().provision(AGENT, {...provisionArgs("short"),ttlHours:48});
    const [opened]=await q(`SELECT created_at, test_kit_ttl_hours FROM ops_invitation WHERE email="kit+short@example.com";`);
    expect(opened?.test_kit_ttl_hours).toBe(3);
    const until=Date.parse(String((await subjectRow("sub-short"))?.expires_at));
    expect(until-Date.parse(String(opened?.created_at))).toBe(3*3600000);
    const [ws]=await q(`SELECT test_expires_at FROM workspace WHERE slug="kit-short";`);
    expect(Date.parse(String(ws?.test_expires_at))).toBe(until);
  });

  localTest("旧版开通中断：超过阈值后 status 收养已建出的用户", async () => {
    const entered = suspendAssignment(provisionArgs("stuck").email);
    const first = await kit(inviteService({ syncWindowMs: 50 })).provision(AGENT, provisionArgs("stuck")) as Record<string, unknown>;
    await entered;
    expect(first.status).toBe("processing");
    expect((await kit().list(AGENT)).inFlight.map((r) => r.email)).toEqual(["kit+stuck@example.com"]);
    // processing 在 50ms 同步窗结束时返回；TiKV 冷启动下 IdP 建号和行内写回可能刚好处在窗后。
    // 这里等的是同一后台开通任务的既有写回证据，不修改产品时序。
    let idpUserId: unknown;
    for (let attempt = 0; attempt < 40 && idpUserId === undefined; attempt += 1) {
      idpUserId = (await q(`SELECT VALUE idp_user_id FROM ops_invitation WHERE email = "kit+stuck@example.com";`))[0];
      if (idpUserId === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(idpUserId).toBe("sub-stuck");
    await db!.query(`UPDATE ops_invitation SET test_kit_managed = NONE, test_kit_ttl_hours = NONE WHERE email = "kit+stuck@example.com";`);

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

  localTest("重启快照已有 IdP ID、尚无工作区：503 后持久退避，轮询和新 reaper 不会绕过", async () => {
    const { id, email, token, user, workspaceSlug } = await interruptedWithIdpUser("cancel-after-restart");
    const unexpected = await fakeIdp.ensureUser({ email: "kit+unrelated-cancel@example.com", displayName: "Unrelated" });
    const disabled: string[] = [];
    const disableIdpUser = async (subject: string) => { disabled.push(subject); await fakeIdp.disableUser(subject); };
    const deps = {
      systemDb: queryClient(),
      dropDatabase: async () => { throw new Error("no workspace to remove"); },
      cancelIdpProvision: fakeIdp.cancelProvision,
      disableIdpUser,
    };
    const purge = { subject: user.id, confirm: `purge ${user.id}` };
    expect(await codeOf(kit().purge(AGENT, purge))).toBe("cleanup_pending");
    let failedRequests = 0;
    await runFailedTestKitInvitationReaper({
      ...deps,
      cancelIdpProvision: async () => { failedRequests++; throw new IdpAdminError("idp-admin-cancellation-failed", "fixture", 503); },
    });
    expect(failedRequests).toBe(1);
    expect((await q(`SELECT status, test_kit_cancel_attempt_count, test_kit_cancel_error, test_kit_cancel_next_attempt_at FROM $id;`, { id }))[0])
      .toMatchObject({ status: "failed", test_kit_cancel_attempt_count: 1, test_kit_cancel_error: "cancel-http-503", test_kit_cancel_next_attempt_at: expect.any(String) });
    expect(await fakeIdp.findUserByEmail(email)).toMatchObject({ status: "provisioned" });
    clockOffset = 60_000;
    await runFailedTestKitInvitationReaper({ ...deps, now: () => new Date(Date.now() + clockOffset) });
    expect(await kit().status(AGENT, { email })).toMatchObject({ status: "failed", cleanupStatus: "pending" });
    expect(cancellationAttempts.get(token)).toBeUndefined();
    clockOffset = 3 * 60_000;
    const restartedKit = kit(inviteService(), async () => queryClient(), disableIdpUser);
    await Promise.all([
      runFailedTestKitInvitationReaper({ ...deps, now: () => new Date(Date.now() + clockOffset) }),
      restartedKit.status(AGENT, { email }),
    ]);
    expect(cancellationAttempts.get(token)).toBe(1);
    expect(await restartedKit.status(AGENT, { email })).toMatchObject({ status: "failed" });
    expect(await restartedKit.purge(AGENT, purge)).toMatchObject({ alreadyPurged: true });
    expect(await fakeIdp.findUserByEmail(email)).toBeNull();
    expect(await fakeIdp.findUserByEmail(unexpected.user.email)).toEqual(unexpected.user);
    expect(await subjectRow(user.id)).toBeUndefined();
    expect(await subjectRow(A)).toBeDefined();
    expect(await q(`SELECT id FROM workspace WHERE slug = $workspaceSlug;`, { workspaceSlug })).toEqual([]);
    expect(disabled).toEqual([]);
  });

  localTest("撤销活跃用户的 409 终止自动重试，显式报告且不释放未确认的名额", async () => {
    const { id, email, token, user } = await interruptedWithIdpUser("cancel-active", OTHER_AGENT);
    fakeIdp.setUserStatus(email, "active");
    const deps = {
      systemDb: queryClient(),
      dropDatabase: async () => { throw new Error("no workspace to remove"); },
      cancelIdpProvision: fakeIdp.cancelProvision,
    };
    await runFailedTestKitInvitationReaper(deps);
    const svc = kit();
    expect(await svc.status(OTHER_AGENT, { email })).toMatchObject({ status: "cleanup_failed", cleanupError: "cancel-http-409" });
    expect(await codeOf(svc.purge(OTHER_AGENT, { subject: user.id, confirm: `purge ${user.id}` }))).toBe("cleanup_failed");
    expect((await svc.list(OTHER_AGENT)).inFlight).toContainEqual(expect.objectContaining({ email, status: "cleanup_failed" }));
    await runFailedTestKitInvitationReaper({ ...deps, now: () => new Date(Date.now() + DAY) });
    expect(cancellationAttempts.get(token)).toBe(1);
    expect(await fakeIdp.findUserByEmail(email)).toMatchObject({ status: "active" });
    expect((await q(`SELECT test_kit_cancel_state, test_kit_purged_at FROM $id;`, { id }))[0]?.test_kit_cancel_state).toBe("failed");
  });

  localTest("持续返回 429 的撤销最多尝试六次", async () => {
    const { id, email, token } = await interruptedWithIdpUser("cancel-attempt-limit", OTHER_AGENT);
    let requests = 0;
    const deps = {
      systemDb: queryClient(),
      dropDatabase: async () => { throw new Error("no workspace to remove"); },
      cancelIdpProvision: async (proof: string) => {
        if (proof !== token) return fakeIdp.cancelProvision(proof);
        requests++;
        throw new IdpAdminError("idp-admin-cancellation-failed", "fixture", 429);
      },
      now: () => new Date(Date.now() + clockOffset),
    };
    for (let sweep = 0; sweep < 7; sweep++) {
      clockOffset = sweep * 16 * 60_000;
      await runFailedTestKitInvitationReaper(deps);
    }
    expect(requests).toBe(6);
    expect((await q(`SELECT test_kit_cancel_attempt_count, test_kit_cancel_state, test_kit_cancel_error FROM $id;`, { id }))[0])
      .toMatchObject({ test_kit_cancel_attempt_count: 6, test_kit_cancel_state: "failed", test_kit_cancel_error: "cancel-http-429" });
    expect(await kit().status(OTHER_AGENT, { email })).toMatchObject({ status: "cleanup_failed" });
    expect(await fakeIdp.findUserByEmail(email)).toMatchObject({ status: "provisioned" });
  });

  localTest("历史失败已禁用主体经 409 和精确身份核对后清理，不声称撤销成功", async () => {
    const { id, email, token, user } = await interruptedWithIdpUser("cancel-disabled");
    fakeIdp.setUserStatus(email, "disabled");
    await runFailedTestKitInvitationReaper({
      systemDb: queryClient(),
      dropDatabase: async () => { throw new Error("no workspace to remove"); },
      cancelIdpProvision: async (proof, expected) => {
        try {
          await fakeIdp.cancelProvision(proof);
        } catch (error) {
          const target = expected && await fakeIdp.findUserByEmail(expected.email);
          if (error instanceof IdpAdminError && error.status === 409 && target && target.id === expected?.id && target.status === "disabled") return "disabled";
          throw error;
        }
      },
    });
    const svc = kit();
    expect(await svc.status(AGENT, { email })).toMatchObject({ status: "failed", cleanupStatus: "idp_disabled" });
    expect(await svc.purge(AGENT, { subject: user.id, confirm: `purge ${user.id}` })).toMatchObject({ alreadyPurged: true, idpDisabled: true });
    expect((await svc.list(AGENT)).inFlight.map((row) => row.email)).not.toContain(email);
    expect((await q(`SELECT test_kit_cancel_state, test_kit_cancel_error FROM $id;`, { id }))[0])
      .toMatchObject({ test_kit_cancel_state: "disabled", test_kit_cancel_error: "cancel-http-409" });
    expect(cancellationAttempts.get(token)).toBe(1);
    expect(await fakeIdp.findUserByEmail(email)).toMatchObject({ status: "disabled" });
  });

  localTest("409 后身份核对遇 503、429 持久退避，恢复后确认已禁用并清理", async () => {
    const { email, token, user } = await interruptedWithIdpUser("cancel-disabled-retry");
    fakeIdp.setUserStatus(email, "disabled");
    const verificationStatuses = [503, 429];
    const client = new HttpIdpAdminClient({
      baseUrl: "https://auth.example", provisionToken: "fixture", tenantSlug: "ck",
    }, async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/admin/tenants") return Response.json({ tenants: [{ id: "t-1", slug: "ck" }] });
      if (path === "/admin/tenants/t-1/users/cancel-provision" && init?.method === "POST") {
        const { cancellation_token: proof } = JSON.parse(String(init.body));
        try {
          await fakeIdp.cancelProvision(proof);
          return new Response(null, { status: 204 });
        } catch (error) {
          if (!(error instanceof IdpAdminError) || error.status !== 409) throw error;
          return Response.json({ error: "invalid_state" }, { status: 409 });
        }
      }
      if (path === "/admin/tenants/t-1/users" && init?.method === undefined) {
        const status = verificationStatuses.shift();
        if (status) return Response.json({}, { status });
        return Response.json({ users: [await fakeIdp.findUserByEmail(email)] });
      }
      throw new Error(`Unexpected IdP request: ${path}`);
    });
    const deps = {
      systemDb: queryClient(),
      dropDatabase: async () => { throw new Error("no workspace to remove"); },
      cancelIdpProvision: client.cancelProvision.bind(client),
      now: () => new Date(Date.now() + clockOffset),
    };
    const svc = kit();
    for (const [minute, attempts, cleanupStatus] of [[0, 1, "pending"], [1, 1, "pending"], [3, 2, "pending"], [6, 2, "pending"], [8, 3, "idp_disabled"]] as const) {
      clockOffset = minute * 60_000;
      await runFailedTestKitInvitationReaper(deps);
      expect(cancellationAttempts.get(token)).toBe(attempts);
      expect(await svc.status(AGENT, { email })).toMatchObject({
        status: "failed", cleanupStatus,
      });
      expect(cancellationAttempts.get(token)).toBe(attempts);
    }
    expect(await svc.purge(AGENT, { subject: user.id, confirm: `purge ${user.id}` })).toMatchObject({ alreadyPurged: true, idpDisabled: true });
    expect((await svc.list(AGENT)).inFlight.map((row) => row.email)).not.toContain(email);
    expect(await fakeIdp.findUserByEmail(email)).toMatchObject({ status: "disabled" });
  });

  localTest("失败开通清理异常只记录错误类，不记录错误内容", async () => {
    const { email } = await interruptedWithIdpUser("cleanup-error-class");
    const key = `test-kit:${stableSha256(email).slice(0, 32)}`;
    const logs: { event: string; fields: Record<string, unknown> }[] = [];
    await runFailedTestKitInvitationReaper({
      systemDb: {
        async query(sql, params) {
          if (params?.key === key) throw new TypeError("fixture details must not be logged");
          return queryClient().query(sql, params);
        },
      },
      dropDatabase: async () => { throw new Error("no workspace to remove"); },
      cancelIdpProvision: fakeIdp.cancelProvision,
      log: (event, fields) => logs.push({ event, fields }),
    });
    expect(logs.filter(({ event }) => event === "test_kit.cleanup_failed"))
      .toEqual([{ event: "test_kit.cleanup_failed", fields: { errorClass: "TypeError" } }]);
  });

  for (const name of ["legacy-processing", "legacy-interrupted", "legacy-idp-503", "legacy-slug-race", "legacy-expired"]) {
    localTest(`旧 managed 邀请保留产物；仅经归属核验隔离后可用同一键重投：${name}`, async () => {
      const approveSql = await readFile(new URL("../../../docs/runbooks/approve-legacy-test-kit-repair.surql", import.meta.url), "utf8");
      const reaper = () => runFailedTestKitInvitationReaper({
        systemDb: queryClient(),
        dropDatabase: async () => { throw new Error("legacy database must not be removed"); },
        cancelIdpProvision: fakeIdp.cancelProvision, disableIdpUser: fakeIdp.disableUser.bind(fakeIdp), log: () => {},
      });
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
        await expect(svc.provision(actor, args)).resolves.toMatchObject({status:"cleanup_failed",cleanupError:"workspace_marker_unverified",workspacesSkipped:1,markerReview:{missingTestMarkerCount:1,unregisteredOwnerCount:1}});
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
    }, 150_000);
  }

  localTest("收养绝不按邮箱认领：本行没建出用户（未记 idp_user_id）时，之后别人建的同邮箱用户不会被登记", async () => {
    const entered = suspendAssignment(provisionArgs("ghost").email);
    await kit(inviteService({ syncWindowMs: 50 })).provision(AGENT, provisionArgs("ghost"));
    await entered;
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

  suite.side()("employee_trigger 冲突会重试；耗尽后清理开通产物并允许原请求重新提交", async () => {
    await seedQuotaPlans({ getDbSession: async () => db!, namespace: NAMESPACE });
    for (const name of ["template-once", "template-exhausted"]) {
      const args = provisionArgs(name);
      const dbName = `ws_kit_${name.replaceAll("-", "_")}`;
      const connections: Surreal[] = [];
      let failures = name === "template-once" ? 1 : Infinity;
      let attempts = 0;
      const svc = kit(inviteService({ workspaceCreator: createWorkspaceCreator({
        namespace: NAMESPACE,
        generateId: () => dbName.slice(3),
        quotaStatementProbe: async () => {
          const [row] = await q("SELECT provisioning_operation, test_origin, test_expires_at FROM workspace WHERE slug = $slug;", { slug: args.workspaceSlug });
          expect(row?.provisioning_operation).toBe("ops_invitation:" + stableSha256(testKitInviteKey(args.email)).slice(0, 40));
          expect(row?.test_origin).toBe("test-kit:" + AGENT.subject);
          expect(row?.test_expires_at).toBeDefined();
        },
        loadTemplatePackScripts: async () => [],
        getDbSession: async database => {
          if (database === "_system") return queryClient();
          const workspace = new Surreal();
          connections.push(workspace);
          await workspace.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" }, namespace: NAMESPACE, database });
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
          // status 有两种合法结果（时序竞争，两者都是正确行为）：
          // a) reject conflict retryable——行仍在 failed/conflict，等原请求重试驱动续跑；
          // b) resolve——恢复扫描已自动接管续跑，行离开 failed/conflict（processing 或更后）。
          // 只断言不抛别的错误码；无论哪种结果，下面都用重提交证明最终恰好开通一次。
          const probe = await svc.status(AGENT, args).then(
            value => ({ resolved: true as const, value }),
            (error: unknown) => ({ resolved: false as const, error }),
          );
          if (!probe.resolved) {
            expect(probe.error).toMatchObject({ code: INVITE_PROVISIONING_CONFLICT, retryable: true });
          } else {
            expect(["processing", "completed"]).toContain(probe.value.status);
          }
          failures = 0;
        }
        // 重提交原请求直到完成：失败态下 provision 驱动续跑；恢复已接管时 provision 只汇报进度——
        // 两条路殊途同归，激活链接仍只交付一次。
        let final: Record<string, unknown> | null = null;
        for (let i = 0; i < 100; i += 1) {
          const current = await svc.provision(AGENT, args) as Record<string, unknown>;
          if (current.status === "completed") { final = current; break; }
          await Bun.sleep(300);
        }
        expect(final).toMatchObject({ status: "completed", activationUrl: expect.any(String), subject: `sub-${name}` });
        // 无重复写入的硬证明：slug 对应的 workspace 恰一行、owner 恰一人、库恰一个。
        expect(await q("SELECT id FROM workspace WHERE slug = $slug;", { slug: args.workspaceSlug })).toHaveLength(1);
        expect(await q("SELECT id FROM workspace WHERE owner_subject = $subject;", { subject: `sub-${name}` })).toHaveLength(1);
        // 成功路径不断言精确次数：CONCURRENTLY 后台索引构建期间后续批次写入偶发
        // 真实可重试冲突是设计内行为，重试吸收即正确；注入失败次数（2/7）是下限。
        expect(attempts).toBeGreaterThanOrEqual(name === "template-once" ? 2 : 7);
        expect((await databases()).filter(name0 => name0 === dbName)).toHaveLength(1);
        expect(await svc.purge(AGENT, { subject: `sub-${name}`, confirm: `purge sub-${name}` })).toMatchObject({ workspacesPurged: 1 });
      } finally {
        await Promise.allSettled(connections.map(connection => connection.close()));
      }
    }
  }, 150_000);

  describe("新进程从各持久阶段续跑", () => {
    beforeAll(async () => {
      if (RUN_INTEGRATION) await seedQuotaPlans({ getDbSession: async () => db!, namespace: NAMESPACE });
    });

    suite.side(8).each([
      ["no-workspace"], ["reserved"], ["entitlement_resolved"], ["policy_applied"],
      ["template_applied"], ["owner_seeded"], ["index_ready"], ["completed"],
    ])("%s：恢复期间旧 reaper 不抢占，激活链接只交付一次", async (stage) => {
      const sweep = {
        systemDb: queryClient(), dropDatabase: async () => { throw new Error("recovery must not purge"); },
        cancelIdpProvision: async () => { throw new Error("recovery must not cancel"); }, log: () => {},
      };
      const suffix = stage.replaceAll("_", "-");
      const { args, id, input, recordId, user } = await recoverySnapshot(`resume-${suffix}`);
      const [snapshot] = await q("SELECT provisioning_recovery_input FROM $id;", { id });
      expect(snapshot).toMatchObject({ provisioning_recovery_input: input });
      expect(createOpsInvitationSchema.safeParse(snapshot?.provisioning_recovery_input)).toMatchObject({ success: true });
      const dbName = `ws_resume_${stage.replaceAll("-", "_")}`;
      const connections: Surreal[] = [];
      let interrupt = stage === "policy_applied";
      const creator = () => createWorkspaceCreator({
        namespace: NAMESPACE,
        generateId: () => dbName.slice(3),
        loadTemplatePackScripts: async () => [],
        getDbSession: async database => {
          if (database === "_system") return queryClient();
          const connection = new Surreal();
          connections.push(connection);
          await connection.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" }, namespace: NAMESPACE, database });
          return { async query(sql, params) {
            if (interrupt && sql.includes("DEFINE TABLE IF NOT EXISTS employee_trigger")) throw new AtomicConflictTimeout();
            return await connection.query(sql, params);
          } };
        },
      });
      try {
        let originalWorkspace: unknown;
        if (stage === "reserved") {
          await db!.query(`CREATE workspace CONTENT { slug: $slug, db_name: $dbName, name: $name,
            owner_subject: $subject, status: "provisioning", provisioning_stage: "reserved",
            provisioning_operation: $operation, provisioning_execution: "previous-process",
            provisioning_lease_until: time::now() + 1m };`,
          { slug: args.workspaceSlug, dbName, name: args.displayName, subject: user.id, operation: recordId });
        } else if (stage !== "no-workspace") {
          const task = creator().createWorkspace({
            operationId: recordId, subject: user.id, email: user.email, slug: args.workspaceSlug, name: args.displayName,
            resourceSource: { planKey: input.planKey, sourceKind: "manual", revisionId: input.quotaPlanRevisionId },
          });
          if (stage === "policy_applied") {
            await expect(task).rejects.toBeInstanceOf(AtomicConflictTimeout);
            expect(await q("SELECT VALUE provisioning_stage FROM workspace WHERE slug = $slug;", { slug: args.workspaceSlug })).toEqual([stage]);
            const interrupted = connections.at(-1)!;
            const [checkpoint] = await interrupted.query<[number]>("SELECT VALUE version FROM ONLY schema_version:current;");
            expect(checkpoint).toBeGreaterThan(0);
            expect(checkpoint).toBeLessThan(34);
            await interrupted.close();
            connections.pop();
            interrupt = false;
          } else {
            await expect(task).resolves.toMatchObject({ kind: "created", dbName });
            if (stage !== "completed") await db!.query(`UPDATE workspace SET status = "provisioning", provisioning_stage = $stage
              WHERE slug = $slug;`, { slug: args.workspaceSlug, stage });
          }
        }
        if (stage !== "no-workspace") {
          const workspace = await q("SELECT id FROM workspace WHERE slug = $slug;", { slug: args.workspaceSlug });
          originalWorkspace = workspace[0]?.id;
          if (stage === "reserved") {
            await inviteService({ workspaceCreator: creator() }).recoverInvitations();
            expect(await q("SELECT status, provisioning_recovery_attempts FROM $id;", { id })).toEqual([{ status: "processing" }]);
          }
          await db!.query("UPDATE workspace SET provisioning_lease_until = time::now() - 1s WHERE slug = $slug;", { slug: args.workspaceSlug });
        }
        const [restarted, competing] = [inviteService({ workspaceCreator: creator() }), inviteService({ workspaceCreator: creator() })];
        await Promise.all([
          restarted.recoverInvitations(), competing.recoverInvitations(), runFailedTestKitInvitationReaper(sweep),
          runProvisioningConvergence({ systemDb: queryClient(), now: new Date(Date.now() + DAY) }),
        ]);
        expect(await q("SELECT status, error_code, provisioning_recovery_attempts FROM $id;", { id }))
          .toEqual([{ status: "completed", provisioning_recovery_attempts: 1 }]);
        if (stage === "policy_applied") {
          const resumed = connections.at(-1)!;
          expect(await resumed.query("SELECT VALUE version FROM ONLY schema_version:current;"))
            .toEqual([WORKSPACE_TEMPLATE_VERSION]);
        }
        const svc = kit(restarted);
        await expect(svc.status(AGENT, args)).resolves.toMatchObject({
          status: "completed", resumed: true, activationUrl: `https://auth.example/activate/${user.id}`,
        });
        await expect(svc.status(AGENT, args)).resolves.toMatchObject({ status: "completed", resumed: true, activationUrl: null });
        const workspace = await q("SELECT id, status FROM workspace WHERE slug = $slug;", { slug: args.workspaceSlug });
        expect(workspace).toEqual([{ id: originalWorkspace ?? expect.any(String), status: "active" }]);
        await svc.purge(AGENT, { subject: user.id, confirm: `purge ${user.id}` });
      } finally {
        await Promise.allSettled(connections.map(connection => connection.close()));
      }
    }, 150_000);
  });

  localTest("普通运营邀请重启后由后台完成原请求，保留一次性交付；无效输入明确失败", async () => {
    const ready = await recoverySnapshot("ops-recovered", false, false);
    const expired = await recoverySnapshot("ops-expired", true, false);
    const restarted = inviteService();
    await restarted.recoverInvitations();
    await expect(restarted.get(ready.input.idempotencyKey)).resolves.toMatchObject({ status: "completed", resumed: true });
    await expect(restarted.collect(ready.input.idempotencyKey)).resolves.toMatchObject({
      status: "completed", activationUrl: `https://auth.example/activate/${ready.user.id}`,
    });
    await expect(restarted.collect(ready.input.idempotencyKey)).resolves.toMatchObject({ activationUrl: null });
    await expect(restarted.get(expired.input.idempotencyKey)).resolves.toMatchObject({ status: "failed" });
    await expect(restarted.collect(expired.input.idempotencyKey)).resolves.toMatchObject({
      errorCode: "invite-recovery-input-unusable", activationUrl: null,
    });
    expect(await fakeIdp.findUserByEmail(expired.args.email)).toMatchObject({ id: expired.user.id });
  });

  localTest("不可恢复时快速补偿；未核实归属的物理库保留并提示管理员", async () => {
    const deps = {
      systemDb: queryClient(), dropDatabase: async () => { throw new Error("not a provisioned workspace"); },
      cancelIdpProvision: fakeIdp.cancelProvision, log: () => {},
    };
    for (const unsafe of [false, true]) {
      const { args, recordId, user, token } = await recoverySnapshot(unsafe ? "resume-unsafe" : "resume-expired", true);
      const dbName = unsafe ? "ws_resume_unverified" : "ws_resume_expired";
      await db!.query(`CREATE workspace CONTENT { slug: $slug, db_name: $dbName, name: $name,
        owner_subject: $subject, status: "provisioning", provisioning_stage: "policy_applied",
        provisioning_operation: $operation, provisioning_execution: "previous-process",
        provisioning_lease_until: time::now() - 1s };
        ${unsafe ? "DEFINE DATABASE ws_resume_unverified;" : ""}`,
      { slug: args.workspaceSlug, dbName, name: args.displayName, subject: user.id, operation: recordId });
      await inviteService().recoverInvitations();
      const awaiting=await kit().status(AGENT,args);
      if(unsafe) expect(awaiting).toMatchObject({status:"cleanup_failed",cleanupError:"workspace_marker_unverified",workspacesSkipped:1});
      else expect(awaiting).toMatchObject({status:"failed",cleanupStatus:"pending"});
      await runFailedTestKitInvitationReaper(deps);
      expect(cancellationAttempts.get(token)).toBeUndefined();
      const alerts: unknown[] = [];
      const result = await runProvisioningConvergence({ systemDb: queryClient(), alert: async message => { alerts.push(message); } });
      expect(result.results).toContainEqual(expect.objectContaining({
        slug: args.workspaceSlug, outcome: unsafe ? "skipped" : "cleaned",
      }));
      await runFailedTestKitInvitationReaper(deps);
      if (unsafe) {
        expect(alerts).toContainEqual(expect.objectContaining({ items: expect.arrayContaining([
          expect.objectContaining({ slug: args.workspaceSlug, result: "ownership-unverified" }),
        ]) }));
        expect(await databases()).toContain(dbName);
        expect(await kit().status(AGENT, args)).toMatchObject({ status: "cleanup_failed", cleanupError: "workspace-ownership-unverified" });
        expect(cancellationAttempts.get(token)).toBeUndefined();
      } else {
        expect(await q("SELECT reason FROM workspace_provisioning_compensation WHERE operation = $operation;", { operation: recordId }))
          .toEqual([{ reason: "failed-provisioning-recovery" }]);
        expect(await kit().status(AGENT, args)).toMatchObject({ status: "failed", activationUrl: null });
        expect(await fakeIdp.findUserByEmail(args.email)).toBeNull();
        expect(cancellationAttempts.get(token)).toBe(1);
      }
    }
  });

  localTest("建出用户后失败：没有正式登记的物理库与邀请保留，后台不自动补登记", async () => {
    // This retained synthetic owner's occupied slot is independent of the normal tests.
    const actor={...AGENT,subject:"agent-fixture-held-broken"};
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
    expect(await svc.provision(actor, provisionArgs("broken"))).toMatchObject({ status: "processing", activationUrl: null });
    unavailable = false;
    expect(await svc.status(actor, { email: "kit+broken@example.com" })).toMatchObject({status:"cleanup_failed",cleanupError:"workspace_marker_unverified",workspacesSkipped:1,markerReview:{missingTestMarkerCount:1,unregisteredOwnerCount:1}});
    const user=await fakeIdp.findUserByEmail("kit+broken@example.com");expect(user).not.toBeNull();
    const prior=await q('SELECT * FROM workspace WHERE slug="kit-broken";');expect(prior).toHaveLength(1);
    const receipt=await q('SELECT * FROM ops_invitation WHERE email="kit+broken@example.com";');
    let dropCalls=0,cancelCalls=0;
    await runFailedTestKitInvitationReaper({systemDb:queryClient(),dropDatabase:async name=>{if(name==="ws_kit_broken")dropCalls++;throw Error("unexpected fixture drop");},
      cancelIdpProvision:async token=>{cancelCalls++;return fakeIdp.cancelProvision(token);},log:()=>{}});
    expect(await svc.status(actor,{email:"kit+broken@example.com"})).toMatchObject({status:"cleanup_failed",cleanupError:"workspace_marker_unverified",activationUrl:null,workspacesSkipped:1,markerReview:{missingTestMarkerCount:1,unregisteredOwnerCount:1}});
    expect(await subjectRow("sub-broken")).toBeUndefined();expect(await fakeIdp.findUserByEmail("kit+broken@example.com")).toEqual(user);
    expect(await q('SELECT * FROM workspace WHERE slug="kit-broken";')).toEqual(prior);expect(await databases()).toContain("ws_kit_broken");
    expect(await q('SELECT * FROM ops_invitation WHERE email="kit+broken@example.com";')).toEqual(receipt);
    expect(dropCalls).toBe(0);expect(cancelCalls).toBe(0);
    assignBehaviour="ok";
    expect(await kit().provision(actor,provisionArgs("broken"))).toMatchObject({status:"cleanup_failed",cleanupError:"workspace_marker_unverified",workspacesSkipped:1,markerReview:{missingTestMarkerCount:1,unregisteredOwnerCount:1}});
  });

  localTest("同步窗之后失败且 agent 未轮询：未登记物理范围反复保留，不改变其它账号", async () => {
    const actor={...AGENT,subject:"agent-fixture-held-late"};
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const svc = kit(inviteService({ syncWindowMs: 20, ...{
      products: { async assign() { await gate; throw new Error("fixture failure"); } },
    } }));
    expect(await svc.provision(actor, provisionArgs("late-fail"))).toMatchObject({ status: "processing", activationUrl: null });
    release();
    for (let i = 0; i < 50 && (await q(`SELECT VALUE status FROM ops_invitation WHERE email = "kit+late-fail@example.com";`))[0] !== "failed"; i += 1) await Bun.sleep(20);
    expect(await databases()).toContain("ws_kit_late_fail");
    const receipt=await q('SELECT * FROM ops_invitation WHERE email="kit+late-fail@example.com";');
    const prior=await q('SELECT * FROM workspace WHERE slug="kit-late-fail";');
    let drops=0,cancels=0;
    const deps={systemDb:queryClient(),dropDatabase:async(name:string)=>{if(name==="ws_kit_late_fail")drops++;throw Error("unexpected fixture drop");},
      cancelIdpProvision:async(token:string)=>{cancels++;return fakeIdp.cancelProvision(token);},disableIdpUser:fakeIdp.disableUser.bind(fakeIdp),log:()=>{}};
    await runFailedTestKitInvitationReaper(deps);
    expect(await codeOf(svc.purge(actor,{subject:"sub-late-fail",confirm:"purge sub-late-fail"}))).toBe("cleanup_pending");
    await runFailedTestKitInvitationReaper({...deps,now:()=>new Date(Date.now()+3*60000)});
    expect(await fakeIdp.findUserByEmail("kit+late-fail@example.com")).not.toBeNull();expect(await databases()).toContain("ws_kit_late_fail");
    expect(await databases()).toContain("ws_signal_test_a");expect(await subjectRow(A)).toBeDefined();
    expect(await subjectRow("sub-late-fail")).toBeUndefined();
    expect(await q('SELECT * FROM workspace WHERE slug="kit-late-fail";')).toEqual(prior);
    expect(await q('SELECT * FROM ops_invitation WHERE email="kit+late-fail@example.com";')).toEqual(receipt);
    expect((await svc.list(actor)).inFlight).toContainEqual(expect.objectContaining({email:"kit+late-fail@example.com"}));
    expect(await svc.status(actor,{email:"kit+late-fail@example.com"})).toMatchObject({status:"cleanup_failed",activationUrl:null,cleanupError:"workspace_marker_unverified",workspacesSkipped:1,markerReview:{missingTestMarkerCount:1,unregisteredOwnerCount:1}});
    expect(drops).toBe(0);expect(cancels).toBe(0);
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

  localTest("无 user.write 也能完成 purge：禁用 403 不阻塞清理，名额释放，结果如实 idpDisabled:false", async () => {
    await kit().provision(AGENT, provisionArgs("nowrite"));
    expect(await databases()).toContain("ws_kit_nowrite");
    const before = (await kit().list(AGENT)).subjects.length;
    // 模拟生产：provision 服务主体缺 user.write scope，PATCH 禁用 403
    const failing = kit(inviteService(), undefined, async () => { throw new IdpAdminError("idp-admin-disable-failed", "synthetic policy denial", 403); });
    const denied = await failing.purge(AGENT, { subject: "sub-nowrite", confirm: "purge sub-nowrite" }) as Record<string, unknown>;
    // 新语义（老板终裁 2026-12-12）：禁用失败不再阻塞——库、workspace 行、主体行全部清掉，
    // 登录后没有任何工作区可进；结果如实返回 idpDisabled:false
    expect(denied).toMatchObject({ workspacesPurged: 1, idpDisabled: false, idpDisableReason: "policy_rejected" });
    expect(await databases()).not.toContain("ws_kit_nowrite");
    expect((await q(`SELECT VALUE slug FROM workspace WHERE slug = "kit-nowrite";`))[0] ?? null).toBeNull();
    expect(await subjectRow("sub-nowrite")).toBeUndefined();
    // 成员索引摘除：被清主体登录后看不到任何工作区
    expect(await q(`SELECT * FROM user_workspace_index WHERE subject = "sub-nowrite";`)).toEqual([]);
    // 名额释放：主体行删除后 list 计数回落
    expect((await kit().list(AGENT)).subjects.length).toBe(before - 1);
    // 受限禁用路径可用时（健康 kit）：同一流程 idpDisabled:true
    await kit().provision(AGENT, provisionArgs("writeok"));
    const out = await kit().purge(AGENT, { subject: "sub-writeok", confirm: "purge sub-writeok" });
    expect(out).toMatchObject({ workspacesPurged: 1, idpDisabled: true });
    expect(out).not.toHaveProperty("idpDisableReason");
    expect((await fakeIdp.findUserByEmail("kit+writeok@example.com"))?.status).toBe("disabled");
    expect(await databases()).not.toContain("ws_kit_writeok");
  });

  localTest("幂等 purge：重复调用返回 alreadyPurged 不报错，并尽力补禁用（可用时 idpDisabled:true）", async () => {
    await kit().provision(AGENT, provisionArgs("backfill"));
    await kit().purge(AGENT, { subject: "sub-backfill", confirm: "purge sub-backfill" });
    // 模拟历史半态：库已删、行已清，但 IdP 账号仍是 active
    fakeIdp.setUserStatus("kit+backfill@example.com", "active");
    const out = await kit().purge(AGENT, { subject: "sub-backfill", confirm: "purge sub-backfill" });
    expect(out).toMatchObject({ alreadyPurged: true, idpDisabled: true });
    expect((await fakeIdp.findUserByEmail("kit+backfill@example.com"))?.status).toBe("disabled");
  });

  localTest("保留 IdP 用户的 purge：数据照清、IdP 不停用、审计不可变且重复 purge 不补禁用", async () => {
    await kit().provision(AGENT, provisionArgs("keepidp"));
    expect(await databases()).toContain("ws_kit_keepidp");
    const out = await kit().purge(AGENT, { subject: "sub-keepidp", confirm: "purge sub-keepidp", preserveIdpUser: true }) as Record<string, unknown>;
    expect(out).toMatchObject({ workspacesPurged: 1, idpDisabled: false, idpDisableReason: "preserved", idpPreserved: true, idpStatus: "provisioned" });
    expect(await databases()).not.toContain("ws_kit_keepidp");
    expect(await subjectRow("sub-keepidp")).toBeUndefined();
    expect((await fakeIdp.findUserByEmail("kit+keepidp@example.com"))?.status).toBe("provisioned");
    const audit = await q(`SELECT subject, actor_subject, action, email_domain FROM test_subject_purge_audit WHERE subject = "sub-keepidp";`);
    expect(audit).toMatchObject([{ subject: "sub-keepidp", actor_subject: AGENT.subject, action: "idp_user_preserved", email_domain: "example.com" }]);
    await db!.query(
      `INSERT IGNORE INTO test_subject_purge_audit {
        subject: "sub-keepidp", actor_subject: "agent-other", action: "idp_user_preserved",
        email_domain: "example.com", idempotency_key: "purge-preserve-idp:sub-keepidp"
      };`,
    );
    expect(await q(`SELECT subject FROM test_subject_purge_audit WHERE subject = "sub-keepidp";`)).toHaveLength(1);
    const again = await kit().purge(AGENT, { subject: "sub-keepidp", confirm: "purge sub-keepidp" }) as Record<string, unknown>;
    expect(again).toMatchObject({ alreadyPurged: true, idpDisabled: false, idpDisableReason: "preserved", idpPreserved: true, idpStatus: "provisioned" });
    expect((await fakeIdp.findUserByEmail("kit+keepidp@example.com"))?.status).toBe("provisioned");
  });

  localTest("保留 IdP 审计对续跑 sticky：未再传选项也不补禁用", async () => {
    await kit().provision(AGENT, provisionArgs("keepsticky"));
    await db!.query(
      `INSERT INTO test_subject_purge_audit {
        subject: "sub-keepsticky", actor_subject: "agent-arch", action: "idp_user_preserved",
        email_domain: "example.com", idempotency_key: "purge-preserve-idp:sub-keepsticky"
      };`,
    );
    const out = await kit().purge(AGENT, { subject: "sub-keepsticky", confirm: "purge sub-keepsticky" }) as Record<string, unknown>;
    expect(out).toMatchObject({ workspacesPurged: 1, idpDisabled: false, idpDisableReason: "preserved", idpPreserved: true, idpStatus: "provisioned" });
    expect((await fakeIdp.findUserByEmail("kit+keepsticky@example.com"))?.status).toBe("provisioned");
  });

  localTest("禁用失败的租户级 404 与超时形态：purge 照常完成，如实返回 idpDisabled:false", async () => {
    for (const [tag, message] of [
      ["tenant404", "IdP 禁用用户失败（404）——响应无法解析为 user_not_found，按租户级错误处理"],
      ["timeout", "IdP 禁用用户请求超时（30s）"],
    ] as const) {
      const slug = `chain${tag}`;
      await kit().provision(AGENT, provisionArgs(slug));
      expect(await databases()).toContain(`ws_kit_${slug}`);
      const failing = kit(inviteService(), undefined, async () => { throw new Error(message); });
      const out = await failing.purge(AGENT, { subject: `sub-${slug}`, confirm: `purge sub-${slug}` }) as Record<string, unknown>;
      // 新语义：任何禁用失败都不阻塞清理——数据全清、如实上报
      expect(out).toMatchObject({ workspacesPurged: 1, idpDisabled: false, idpDisableReason: "upstream_unconfirmed" });
      expect(await databases()).not.toContain(`ws_kit_${slug}`);
      expect(await subjectRow(`sub-${slug}`)).toBeUndefined();
    }
  });

  

  localTest("幂等 purge 路径禁用失败也不报错：alreadyPurged + idpDisabled:false 如实返回", async () => {
    await kit().provision(AGENT, provisionArgs("backfillfail"));
    await kit().purge(AGENT, { subject: "sub-backfillfail", confirm: "purge sub-backfillfail" });
    const failing = kit(inviteService(), undefined, async () => { throw new IdpAdminError("idp-admin-disable-failed", "synthetic policy denial", 403); });
    const out = await failing.purge(AGENT, { subject: "sub-backfillfail", confirm: "purge sub-backfillfail" }) as Record<string, unknown>;
    expect(out).toMatchObject({ alreadyPurged: true, idpDisabled: false, idpDisableReason: "policy_rejected" });
  });

  localTest("成员清理保留业务审计行，单库不可用时待恢复", async () => {
    await kit().provision(AGENT, provisionArgs("ghostrow"));
    expect(await kit().addMember(AGENT, { workspaceSlug: "signal-test-a", email: "kit+ghostrow@example.com" })).toMatchObject({ added: true });
    // 模拟登录后：索引行按邮箱回填 subject，库内 user 行落库（owner A 与 ghost 各一）
    await db!.query(`UPDATE user_workspace_index SET subject = "sub-ghostrow" WHERE email = "kit+ghostrow@example.com" AND workspace = workspace:a AND subject = NONE;`);
    const wsDb = await openWsDb("ws_signal_test_a");
    await wsDb.query(`
      CREATE user CONTENT { email: "ops-a@example.com", subject: $aSubject, kind: "human", is_admin: true, disabled_at: NONE };
      CREATE user CONTENT { email: "kit+ghostrow@example.com", subject: "sub-ghostrow", kind: "human", is_admin: false, disabled_at: NONE };
    `, { aSubject: A });
    const countActive = async () => {
      const result = await wsDb.query(`SELECT count() FROM user WHERE kind = "human" AND disabled_at = NONE GROUP ALL;`);
      const counted = wsRows(result);
      return typeof counted[0]?.count === "number" ? counted[0].count : -1;
    };
    expect(await countActive()).toBe(2);

    const out = await kit().purge(AGENT, { subject: "sub-ghostrow", confirm: "purge sub-ghostrow" });
    expect(out).toMatchObject({ workspacesPurged: 1, workspacesSkipped: 0, userRowsScrubbed: 1 });
    // 幽灵行已标记：ghost 行 disabled_at 落定，owner 行不受影响，计数 2→1
    expect(await countActive()).toBe(1);
    const ghostRows = wsRows(await wsDb.query(`SELECT disabled_at FROM user WHERE subject = "sub-ghostrow";`));
    expect(ghostRows).toHaveLength(1);
    expect(ghostRows[0]?.disabled_at).not.toBeNull();
    // 行本身保留（审计），只是不再活跃
    const ownerRows = wsRows(await wsDb.query(`SELECT disabled_at FROM user WHERE subject = $aSubject;`, { aSubject: A }));
    expect(ownerRows[0]?.disabled_at ?? null).toBeNull();
    // 自有库 ws_kit_ghostrow 整库删除，扫尾自然跳过（不存在 workspace 行可查）
    expect(await databases()).not.toContain("ws_kit_ghostrow");

    // 单库不可用时保留登记、索引与原清单；目标库恢复后继续原请求。
    await kit().provision(AGENT, provisionArgs("growfail"));
    await kit().addMember(AGENT, { workspaceSlug: "signal-test-a", email: "kit+growfail@example.com" });
    await db!.query(`UPDATE user_workspace_index SET subject = "sub-growfail" WHERE email = "kit+growfail@example.com" AND workspace = workspace:a AND subject = NONE;`);
    await wsDb.query(`CREATE user CONTENT { email: "kit+growfail@example.com", subject: "sub-growfail", kind: "human", is_admin: false, disabled_at: NONE };`);
    const broken = kit(inviteService(), undefined, undefined, undefined, async () => { throw new Error("workspace db unavailable"); });
    const args={subject:"sub-growfail",confirm:"purge sub-growfail"};
    expect(await codeOf(broken.purge(AGENT,args))).not.toBeNull();
    expect(await subjectRow("sub-growfail")).toBeDefined();
    expect(await q("SELECT VALUE purge_in_progress FROM test_subject WHERE subject='sub-growfail';")).toEqual([true]);
    expect(await q("SELECT id FROM user_workspace_index WHERE subject='sub-growfail';")).toHaveLength(1);
    expect(await q("SELECT id FROM ops_invitation WHERE idp_user_id='sub-growfail' AND test_kit_purged_at!=NONE;")).toEqual([]);
    expect(wsRows(await wsDb.query(`SELECT disabled_at FROM user WHERE subject = "sub-growfail" AND disabled_at = NONE;`))).toHaveLength(1);
    expect(await kit().purge(AGENT,args)).toMatchObject({workspacesPurged:0,userRowsScrubbed:1,idpDisabled:true});
    expect(await subjectRow("sub-growfail")).toBeUndefined();
    expect(wsRows(await wsDb.query(`SELECT id FROM user WHERE subject = "sub-growfail" AND disabled_at = NONE;`))).toEqual([]);
  });

  localTest("旧认领或旧完成标记与登记并存时保留原工作区和证据", async () => {
    const name="legacy-claim-member";
    expect(await kit().provision(AGENT,provisionArgs(name))).toMatchObject({status:"completed"});
    const subject=`sub-${name}`,database=`ws_kit_${name.replaceAll("-","_")}`;
    const [wid]=await q("SELECT VALUE id FROM workspace WHERE owner_subject=$subject;",{subject});
    const plan=[{ref:String(wid),database}];
    await q("UPDATE test_subject SET purge_in_progress=true,purge_manifest=$plan WHERE subject=$subject;",{subject,plan});
    let drops=0,disabled=0;
    const scoped=kit(inviteService(),undefined,async()=>{disabled++;},async()=>{drops++;throw new Error("fixture should not be dropped");});
    const args={subject,confirm:`purge ${subject}`};
    expect(await scoped.purge(AGENT,args)).toMatchObject({skipReason:"legacy_claim_unverified",idpDisabled:false});
    expect(await q("SELECT VALUE purge_manifest FROM test_subject WHERE subject=$subject;",{subject})).toEqual([plan]);
    expect(await databases()).toContain(database);
    expect(drops).toBe(0);
    expect(disabled).toBe(0);
    // Only this fixture models the two distinct historical ambiguities.
    await q("UPDATE test_subject SET purge_in_progress=false,purge_manifest=NONE WHERE subject=$subject;",{subject});
    await q("UPDATE ops_invitation SET test_kit_purged_at=time::now() WHERE idp_user_id=$subject;",{subject});
    expect(await scoped.purge(AGENT,args)).toMatchObject({skipReason:"receipt_unverified",idpDisabled:false});
    expect(await databases()).toContain(database);
    expect(drops).toBe(0);
    expect(disabled).toBe(0);
    // Fixture restores its simulated marker for ordinary test teardown, not a product repair path.
    await q("UPDATE ops_invitation SET test_kit_purged_at=NONE WHERE idp_user_id=$subject;",{subject});
    expect(await kit().purge(AGENT,args)).toMatchObject({workspacesPurged:1,workspacesSkipped:0});
  });

  localTest("旧完成标记缺少原成员范围时保留证据并拒绝自动处理", async () => {
    // 只用独立合成数据构造缺少成员范围记录的历史回执。
    await kit().provision(AGENT, provisionArgs("legacyghost"));
    const wsDb = await openWsDb("ws_signal_test_a");
    await wsDb.query(`CREATE user CONTENT { email: "kit+legacyghost@example.com", subject: "sub-legacyghost", kind: "human", is_admin: false, disabled_at: NONE };`);
    const args={subject:"sub-legacyghost",confirm:"purge sub-legacyghost"};
    expect(await kit().purge(AGENT,args)).toMatchObject({workspacesPurged:1,userRowsScrubbed:0});
    // 模拟111之前的已完成标记：仅清除本例刚写的验证字段，不改已有完成时间。
    await q("UPDATE ops_invitation SET test_kit_member_cleanup_at=NONE WHERE idp_user_id='sub-legacyghost';");
    const before=await q("SELECT test_kit_purged_at FROM ops_invitation WHERE idp_user_id='sub-legacyghost';");
    expect(before[0]?.test_kit_purged_at).toBeDefined();
    let accessed=0, disabled=0;
    const scoped=kit(inviteService(),undefined,async()=>{disabled++;},undefined,async()=>{accessed++;throw new Error("fixture should not be accessed");});
    expect(await codeOf(scoped.purge(AGENT,args))).toBe("cleanup_receipt_unverified");
    expect(await codeOf(scoped.status(AGENT,{email:"kit+legacyghost@example.com"}))).toBe("cleanup_receipt_unverified");
    expect(accessed).toBe(0);
    expect(disabled).toBe(0);
    expect(await q("SELECT test_kit_purged_at FROM ops_invitation WHERE idp_user_id='sub-legacyghost';")).toEqual(before);
    expect(wsRows(await wsDb.query("SELECT id FROM user WHERE subject='sub-legacyghost' AND disabled_at=NONE;"))).toHaveLength(1);
    // 仅测试夹具自身的收尾，不是产品自动处理。
    await wsDb.query("UPDATE user SET disabled_at=time::now() WHERE subject='sub-legacyghost';");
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
    // 同时放入另一个测试库和真实归档库的数据，不能按状态或测试标记批量删。
    await db!.query(`
      CREATE workspace:real SET slug="real-ws", name="real", db_name="ws_real", owner_subject="human-x", status="archived";
      CREATE workspace:other_test SET slug="other-test", name="other", db_name="ws_other_test", owner_subject="other",
        status="archived", test_origin="test-kit:other", test_expires_at=time::now();
    `);
    for (const slug of ["kit-immut", "real-ws", "other-test"]) await seedQuotaChildren(slug);
    const protectedRows = () => Promise.all(["real-ws", "other-test"].map(quotaRows));
    const before = await protectedRows();
    for (const rows of [...before, await quotaRows("kit-immut")]) {
      expect(rows.map(group => group.length)).toEqual([1, 1, 2, 1]);
    }
    for (const slug of ["real-ws", "kit-immut"]) {
      await expect(db!.query("DELETE quota_materialization_attempt WHERE correlation_id=$slug;", { slug }).collect())
        .rejects.toThrow("immutable-control-plane-record");
    }
    await expect(db!.query('UPDATE quota_materialization_attempt SET worker_id="changed" WHERE correlation_id="other-test";').collect())
      .rejects.toThrow("immutable-control-plane-record");
    // 测试 workspace 名下的行：UPDATE 仍被不可变事件禁止
    const denied = await db!.query(`UPDATE quota_audit_event:immut_evt SET correlation_id = "mutated";`)
      .then(() => null, (e: Error) => e.message ?? String(e));
    expect(String(denied)).toContain("immutable-control-plane-record");

    // 复现 daec1e5f：清理前这些行的 DELETE 会抛错，使整个 purge 返回 internal error
    const out = await kit().purge(AGENT, { subject: "sub-immut", confirm: "purge sub-immut" });
    expect(out).toMatchObject({ subject: "sub-immut", workspacesPurged: 1, workspacesSkipped: 0 });
    expect(await q(`SELECT * FROM quota_audit_event WHERE id = quota_audit_event:immut_evt;`)).toEqual([]);
    expect(await q(`SELECT * FROM entitlement_operation WHERE id = entitlement_operation:immut_op;`)).toEqual([]);

    expect(await quotaRows("kit-immut")).toEqual([[], [], [], []]);
    expect(await protectedRows()).toEqual(before);
    const again = await kit().purge(AGENT, { subject: "sub-immut", confirm: "purge sub-immut" });
    expect(again).toMatchObject({ subject: "sub-immut", alreadyPurged: true, workspacesPurged: 0, workspacesSkipped: 0 });

    // 非测试 workspace 的行照旧完全不可变
    await db!.query(`
      CREATE quota_audit_event:real_evt CONTENT { event_kind: "quota.test.fixture", workspace: workspace:real, actor_kind: "system", correlation_id: "corr-real" };
    `);
    const stillImmutable = await db!.query(`DELETE quota_audit_event:real_evt;`)
      .then(() => null, (e: Error) => e.message ?? String(e));
    expect(String(stillImmutable)).toContain("immutable-control-plane-record");
    await db!.query(`DELETE workspace WHERE id IN [workspace:real, workspace:other_test];`);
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
    await db!.query(`CREATE workspace CONTENT { slug: "kit-quiet-late", name: "late", db_name: "ws_kit_quiet_late", owner_subject: "sub-quiet", status: "active", test_origin: "test-kit:agent-arch" }; DEFINE DATABASE ws_kit_quiet_late;`);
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
    // 新规则下不能把旧 TTL 扫描告警当作拆物理库授权：缺标一库，全批保留。
    const prior=await q('SELECT * FROM workspace WHERE owner_subject="sub-quiet" ORDER BY id;');
    const registration=await subjectRow("sub-quiet");
    expect(await kit().purge(AGENT, { subject: "sub-quiet", confirm: "purge sub-quiet" })).toMatchObject({workspacesPurged:0,workspacesSkipped:2,skipReason:"workspace_marker_unverified",markerReview:{missingTestMarkerCount:1}});
    expect(await databases()).toContain("ws_kit_quiet_late");expect(await databases()).toContain("ws_kit_quiet");
    expect(await q('SELECT * FROM workspace WHERE owner_subject="sub-quiet" ORDER BY id;')).toEqual(prior);
    expect(await subjectRow("sub-quiet")).toEqual(registration);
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

  localTest("有外部成员：一批两库全部保留，邀请与登记按原值不动",async()=>{
    await kit().provision(AGENT,provisionArgs("whole-foreign"));
    const subject="sub-whole-foreign";
    await db!.query(`
      DEFINE DATABASE IF NOT EXISTS ws_kit_foreign_second;
      CREATE workspace:foreign_second SET slug="kit-foreign-second",name="Foreign-safe",owner_subject=$subject,db_name="ws_kit_foreign_second",status="active",test_origin="test-kit:agent-arch",test_expires_at=time::now()+1d;
      CREATE user_workspace_index:built_fixture SET db_name="ws_kit_foreign_second",workspace=workspace:foreign_second,
        subject="fixture-outside-this-kit",role="participant";
    `,{subject});
    const before=await q(`SELECT * FROM test_subject WHERE subject=$subject;`,{subject});
    const beforeInvite=await q(`SELECT * FROM ops_invitation WHERE idp_user_id=$subject;`,{subject});
    const out=await kit().purge(AGENT,{subject,confirm:`purge ${subject}`});
    expect(out).toMatchObject({workspacesPurged:0,workspacesSkipped:1,skipReason:"foreign_members",idpDisabled:false,idpDisableReason:"purge_incomplete"});
    expect(await databases()).toContain("ws_kit_whole_foreign");
    expect(await databases()).toContain("ws_kit_foreign_second");
    expect(await q(`SELECT * FROM test_subject WHERE subject=$subject;`,{subject})).toEqual(before);
    expect(await q(`SELECT * FROM ops_invitation WHERE idp_user_id=$subject;`,{subject})).toEqual(beforeInvite);
    expect(await q(`SELECT VALUE status FROM workspace WHERE owner_subject=$subject ORDER BY status;`,{subject})).toEqual(["active","active"]);
    await db!.query("DELETE user_workspace_index:built_fixture;");
    const finish=await kit().purge(AGENT,{subject,confirm:`purge ${subject}`});
    expect(finish).toMatchObject({workspacesPurged:2,workspacesSkipped:0});
    expect(await q(`SELECT id FROM test_subject WHERE subject=$subject;`,{subject})).toEqual([]);
  });

  localTest("预检后有外部成员加入：数据库事务拒绝认领，邀请与登记零写", async()=>{
    await kit().provision(AGENT,provisionArgs("claim-race"));
    const subject="sub-claim-race", base=queryClient();
    const {purgeTestSubject}=await import("../test-subjects/reaper");
    let raced=false, dropped=false;
    const result=await codeOf(purgeTestSubject({
      systemDb:{query:async(sql,params)=>{
        if(!raced&&sql.includes("LET $indexes=")){
          raced=true;
          await db!.query(`CREATE user_workspace_index:race_a SET subject="foreign-after-read",db_name="ws_kit_claim_race",
            workspace=(SELECT VALUE id FROM ONLY workspace WHERE owner_subject=$subject LIMIT 1),role="participant";`,{subject});
        }
        return base.query(sql,params);
      }},
      dropDatabase:async()=>{dropped=true;},log:()=>{},
    },subject));
    expect(raced).toBe(true);
    expect(result).not.toBeNull();
    expect(dropped).toBe(false);
    expect(await q(`SELECT id FROM test_subject WHERE subject=$subject AND (purge_manifest!=NONE OR purge_in_progress=true);`,{subject})).toEqual([]);
    expect(await q(`SELECT id FROM ops_invitation WHERE idp_user_id=$subject AND test_kit_purged_at!=NONE;`,{subject})).toEqual([]);
    await db!.query("DELETE user_workspace_index:race_a;");
    await kit().purge(AGENT,{subject,confirm:`purge ${subject}`});
  });


  localTest("失败邀请没有登记：即使物理库带标也不认领、不补登记、不标完成", async()=>{
    const actor={...AGENT,subject:"agent-fixture-held-claim"};
    const input=provisionArgs("failed-claim-race");
    await kit().provision(actor,input);
    const subject="sub-failed-claim-race",key=testKitInviteKey(input.email),base=queryClient();
    await db!.query(`UPDATE ops_invitation SET status="failed",error_code="isolated-failure",
      test_kit_cancellation_token="only-a-fixture" WHERE idempotency_key=$key;
      DELETE test_subject WHERE subject=$subject;`,{key,subject});
    const before=await q("SELECT * FROM ops_invitation WHERE idempotency_key=$key;",{key});
    const wsBefore=await q("SELECT * FROM workspace WHERE owner_subject=$subject;",{subject});
    expect(wsBefore).toHaveLength(1);expect(wsBefore[0]?.test_origin).toBe(TestKitService.originFor(actor.subject));expect(wsBefore[0]?.test_expires_at).toBeDefined();
    let claimAttempted=false,dropped=false,cancelled=false;const reasons:string[]=[],counts:Record<string,unknown>[]=[];
    const {purgeFailedTestKitInvitation}=await import("../test-subjects/reaper");
    const out=await purgeFailedTestKitInvitation({
      systemDb:{query:async(sql,params)=>{if(sql.includes("LET $indexes="))claimAttempted=true;return base.query(sql,params);}},
      dropDatabase:async()=>{dropped=true;},cancelIdpProvision:async()=>{cancelled=true;return "cancelled";},log:(event,data)=>{if(event==="subject.purge_held")counts.push(data);},
    },key,reason=>{reasons.push(reason);});
    expect(out).toBe(false);expect(reasons).toEqual(["workspace_marker_unverified"]);
    expect(counts).toContainEqual(expect.objectContaining({workspaceCount:1,missingTestMarkerCount:0,unregisteredOwnerCount:1}));
    expect(claimAttempted).toBe(false);expect(dropped).toBe(false);expect(cancelled).toBe(false);
    expect(await q("SELECT id FROM test_subject WHERE subject=$subject;",{subject})).toEqual([]);
    expect(await q("SELECT * FROM ops_invitation WHERE idempotency_key=$key;",{key})).toEqual(before);
    expect(await q("SELECT * FROM workspace WHERE owner_subject=$subject;",{subject})).toEqual(wsBefore);
    expect(await databases()).toContain("ws_kit_failed_claim_race");
  });

  localTest("回执关联的物理库或索引仍存在、目录行缺失，不判完成也不拆未核属的库",async()=>{
    const input=provisionArgs("receipt-orphan");
    await kit().provision(AGENT,input);
    const subject="sub-receipt-orphan",key=testKitInviteKey(input.email);
    await db!.query("DEFINE DATABASE IF NOT EXISTS ws_unknown_receipt_orphan; UPDATE ops_invitation SET workspace_db='ws_unknown_receipt_orphan' WHERE idempotency_key=$key;",{key});
    const before=await q("SELECT * FROM test_subject WHERE subject=$subject;",{subject});
    const app=kit();
    const out=await app.purge(AGENT,{subject,confirm:`purge ${subject}`});
    expect(out).toMatchObject({workspacesPurged:0,workspacesSkipped:0,skipReason:"receipt_unverified",idpDisabled:false,idpDisableReason:"purge_incomplete"});
    expect(await q("SELECT * FROM test_subject WHERE subject=$subject;",{subject})).toEqual(before);
    expect(await q("SELECT id FROM ops_invitation WHERE idempotency_key=$key AND test_kit_purged_at=NONE;",{key})).toHaveLength(1);
    expect(await databases()).toContain("ws_unknown_receipt_orphan");
    expect(await databases()).toContain("ws_kit_receipt_orphan");
    await db!.query("REMOVE DATABASE ws_unknown_receipt_orphan; UPDATE ops_invitation SET workspace_db='ws_kit_receipt_orphan' WHERE idempotency_key=$key;",{key});
    expect(await app.purge(AGENT,{subject,confirm:`purge ${subject}`})).toMatchObject({workspacesPurged:1});
  });

  localTest("物理拆库没有成功时保持登记和原始清单，且不写邀请完成回执",async()=>{
    await kit().provision(AGENT,provisionArgs("physical-proof"));
    const subject="sub-physical-proof";
    const initial=await q(`SELECT VALUE test_kit_purged_at FROM ops_invitation WHERE idp_user_id=$subject;`,{subject});
    const fakeDrop=async()=>{};
    await expect(await codeOf(kit(undefined,undefined,undefined,fakeDrop).purge(AGENT,{subject,confirm:`purge ${subject}`})))
      .not.toBeNull();
    expect(await databases()).toContain("ws_kit_physical_proof");
    const retained=(await q(`SELECT purge_in_progress,purge_manifest,purge_attempt FROM test_subject WHERE subject=$subject;`,{subject}))[0];
    expect(retained).toMatchObject({purge_in_progress:true,purge_manifest:[expect.objectContaining({database:"ws_kit_physical_proof"})]});
    expect(await q(`SELECT VALUE test_kit_purged_at FROM ops_invitation WHERE idp_user_id=$subject;`,{subject})).toEqual(initial);
    const out=await kit().purge(AGENT,{subject,confirm:`purge ${subject}`});
    expect(out).toMatchObject({workspacesPurged:1,workspacesSkipped:0});
    expect(await databases()).not.toContain("ws_kit_physical_proof");
  });

  localTest("最终登记删除被拒时邀请完成标记同事务回滚；解除后按原清单续跑", async()=>{
    await kit().provision(AGENT,provisionArgs("atomic-finish"));
    const subject="sub-atomic-finish";
    await q(`DEFINE EVENT purge_finish_fixture ON TABLE test_subject
      WHEN $event="DELETE" AND $before.subject="sub-atomic-finish" THEN { THROW "finish-fixture"; };`);
    const go=()=>kit().purge(AGENT,{subject,confirm:`purge ${subject}`});
    try {
      expect(await codeOf(go())).not.toBeNull();
      expect(await databases()).not.toContain("ws_kit_atomic_finish");
      expect(await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject=$subject;`,{subject})).toEqual([true]);
      expect(await q(`SELECT id FROM ops_invitation WHERE idp_user_id=$subject AND test_kit_purged_at!=NONE;`,{subject})).toEqual([]);
    } finally {
      await q("REMOVE EVENT purge_finish_fixture ON TABLE test_subject;");
    }
    await go();
    expect(await q(`SELECT id FROM test_subject WHERE subject=$subject;`,{subject})).toEqual([]);
    expect(await q(`SELECT id FROM ops_invitation WHERE idp_user_id=$subject AND test_kit_purged_at!=NONE;`,{subject})).toHaveLength(1);
  });


  localTest("暂态跳过不报完成（dot 复核）：初始 provisioning 时零写入，转 active 后再清理", async () => {
    await kit().provision(AGENT, provisionArgs("transient1"));
    // 把名下 workspace 打成 provisioning 暂态（模拟开通未完成）
    await db!.query(`UPDATE workspace SET status = "provisioning" WHERE owner_subject = "sub-transient1";`);
    // 首次清理：遇暂态 → 可重试错误，不报完成
    const code = await codeOf(kit().purge(AGENT, { subject: "sub-transient1", confirm: "purge sub-transient1" }));
    expect(code).toBe("purge_incomplete_transient");
    // 已登记主体不变，不写清理标记或邀请完成时间
    const subjectAlive = await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-transient1";`);
    expect(subjectAlive).toEqual(["sub-transient1"]);
    const mark = await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-transient1";`);
    expect(mark).not.toContain(true);
    expect(await q(`SELECT id FROM ops_invitation WHERE idp_user_id="sub-transient1" AND test_kit_purged_at!=NONE;`)).toEqual([]);
    // 库此时仍在（未删）
    expect(await databases()).toContain("ws_kit_transient1");
    // 转 active 后再清理：库和主体都删净
    await db!.query(`UPDATE workspace SET status = "active" WHERE owner_subject = "sub-transient1";`);
    const result = await kit().purge(AGENT, { subject: "sub-transient1", confirm: "purge sub-transient1" });
    expect(result).toMatchObject({ workspacesPurged: 1 });
    expect(await databases()).not.toContain("ws_kit_transient1");
    const gone = await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-transient1";`);
    expect(gone).toEqual([]);
  });

  localTest("库登记卡在两遍扫描之间（dot 复核）：收尾扫描传播暂态，主体不删、可重试收净", async () => {
    await kit().provision(AGENT, provisionArgs("late1"));
    // 用 dropDatabase 的首次调用模拟「卡在两遍扫描之间登记」：
    // 首个自有库进入删除流程时第一遍扫描早已完成，此时登记的新库只会在收尾扫描里出现。
    const realDrop = async (name: string) => { await db!.query(`REMOVE DATABASE IF EXISTS ${name};`); };
    let dropCalls = 0;
    const interleavingDrop = async (name: string) => {
      dropCalls += 1;
      if (dropCalls === 1) {
        await db!.query(
          `CREATE workspace CONTENT { slug: "late1-extra", name: "late", db_name: "ws_kit_late1_extra", owner_subject: "sub-late1", status: "provisioning", test_origin:"test-kit:agent-arch", test_expires_at:time::now()+1d };
           DEFINE DATABASE IF NOT EXISTS ws_kit_late1_extra;`,
        );
      }
      await realDrop(name);
    };
    const code = await codeOf(kit(undefined, undefined, undefined, interleavingDrop).purge(AGENT, { subject: "sub-late1", confirm: "purge sub-late1" }));
    expect(code).toBe("purge_incomplete_transient");
    // 主体行与清理标记都保留——绝不能走 alreadyPurged
    expect(await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-late1";`)).toEqual(["sub-late1"]);
    expect(await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-late1";`)).toEqual([true]);
    // 第一遍扫到的库已删，迟到的暂态库还在
    expect(await databases()).not.toContain("ws_kit_late1");
    expect(await databases()).toContain("ws_kit_late1_extra");
    // 续期仍被拒
    expect(await codeOf(kit().renew(AGENT, { subject: "sub-late1" }))).toBe("purge_in_progress");
    // 转 active 后重调清理：全部收净
    await db!.query(`UPDATE workspace SET status = "active" WHERE slug = "late1-extra";`);
    const result = await kit().purge(AGENT, { subject: "sub-late1", confirm: "purge sub-late1" });
    expect(result).toMatchObject({ workspacesPurged: 1 });
    expect(await databases()).not.toContain("ws_kit_late1_extra");
    expect(await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-late1";`)).toEqual([]);
  });

  localTest("清理已被会议清扫列出的测试库后，迟到的清扫不会重建它", async () => {
    const service = kit();
    await service.provision(AGENT, provisionArgs("meeting-gc-race"));
    const database = "ws_kit_meeting_gc_race";
    const sweep = await db!.forkSession();
    const fixture = await db!.forkSession();
    const runBatch = createNativeMeetingBatchRunner(endpoint, () => sweep.accessToken);
    try {
      await fixture.use({ namespace: NAMESPACE, database });
      await fixture.query(`
        DEFINE TABLE schema_version SCHEMALESS;
        CREATE schema_version:current SET version = 64;
        DEFINE FUNCTION fn::meeting_gc() { CREATE meeting_gc_probe:ran; RETURN false; };
      `);
      expect(await runBatch(NAMESPACE, database)).toBe(false);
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
      }, NAMESPACE, (namespace, name) => name === database ? runBatch(namespace, name) : Promise.resolve(false),
      (name) => failures.push(name));
      expect(failures).toEqual([]);
      expect(await databases()).not.toContain(database);
    } finally {
      await sweep.closeSession();
      if (fixture.isValid) await fixture.closeSession();
    }
  });

  localTest("受保护夹具 purge 默认拒绝，显式 force 才清理", async () => {
    const email = "kit+protect@example.com";
    const svc = kit(undefined, undefined, undefined, undefined, undefined, [email]);
    await svc.provision(AGENT, provisionArgs("protect"));
    expect(await databases()).toContain("ws_kit_protect");

    expect(await codeOf(svc.purge(AGENT, { subject: "sub-protect", confirm: "purge sub-protect" }))).toBe("protected_fixture");
    expect(await databases()).toContain("ws_kit_protect");
    expect(await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-protect";`)).toEqual(["sub-protect"]);
    expect(await q(`SELECT VALUE purge_in_progress FROM test_subject WHERE subject = "sub-protect";`)).not.toEqual([true]);

    const forced = await svc.purge(AGENT, { subject: "sub-protect", confirm: "purge sub-protect", force: true });
    expect(forced).toMatchObject({ workspacesPurged: 1, protectedForced: true });
    expect(await databases()).not.toContain("ws_kit_protect");
    expect(await q(`SELECT VALUE subject FROM test_subject WHERE subject = "sub-protect";`)).toEqual([]);
  });

  localTest("受保护夹具在到期扫描查询层跳过，未保护对象仍列出", async () => {
    const protectedEmail = "kit+ttlprot@example.com";
    const protectedSvc = kit(undefined, undefined, undefined, undefined, undefined, [protectedEmail]);
    const plainSvc = kit();
    await protectedSvc.provision(AGENT, provisionArgs("ttlprot"));
    await plainSvc.provision(AGENT, provisionArgs("ttlplain"));
    await db!.query(`
      UPDATE test_subject SET expires_at = time::now() - 1d WHERE subject IN ["sub-ttlprot", "sub-ttlplain"];
      UPDATE workspace SET test_expires_at = time::now() - 1d WHERE owner_subject IN ["sub-ttlprot", "sub-ttlplain"] AND test_expires_at != NONE;
    `);

    const params = { protectedEmails: [protectedEmail] };
    const expiredSubjects = await q(
      `SELECT VALUE subject FROM test_subject WHERE expires_at <= time::now()
       AND (email = NONE OR string::lowercase(email) NOT IN $protectedEmails);`,
      params,
    );
    expect(expiredSubjects).toContain("sub-ttlplain");
    expect(expiredSubjects).not.toContain("sub-ttlprot");
    const expiredWorkspaceOwners = await q(
      `SELECT VALUE owner_subject FROM workspace
       WHERE test_expires_at != NONE AND test_expires_at <= time::now()
       AND owner_subject NOT IN (SELECT VALUE subject FROM test_subject
         WHERE email != NONE AND string::lowercase(email) IN $protectedEmails);`,
      params,
    );
    expect(expiredWorkspaceOwners).toContain("sub-ttlplain");
    expect(expiredWorkspaceOwners).not.toContain("sub-ttlprot");

    await plainSvc.purge(AGENT, { subject: "sub-ttlplain", confirm: "purge sub-ttlplain" });
    await protectedSvc.purge(AGENT, { subject: "sub-ttlprot", confirm: "purge sub-ttlprot", force: true });
  });

  localTest("受保护邮箱由服务端续期：不足阈值自动延展主体与名下 workspace", async () => {
    const email = "kit+protrenew@example.com";
    const svc = kit(undefined, undefined, undefined, undefined, undefined, [email]);
    await svc.provision(AGENT, provisionArgs("protrenew"));
    await db!.query(`
      UPDATE test_subject SET expires_at = time::now() + 2d WHERE subject = "sub-protrenew";
      UPDATE workspace SET test_expires_at = time::now() + 2d WHERE owner_subject = "sub-protrenew";
    `);
    const alerts: string[] = [];
    const { runMonitorSubjectRenewal } = await import("./monitor-renewal");
    const out = await runMonitorSubjectRenewal({
      systemDb: queryClient(),
      subjects: [],
      protectedEmails: [email],
      alert: async (alert) => { alerts.push(alert.key); },
      log: () => {},
    });
    expect(out).toMatchObject({ renewed: 1, skipped: 0, failed: 0 });
    expect(alerts).toEqual([]);
    const subjectExpiry = new Date((await q(`SELECT VALUE expires_at FROM test_subject WHERE subject = "sub-protrenew";`))[0] as string).getTime();
    const workspaceExpiry = new Date((await q(`SELECT VALUE test_expires_at FROM workspace WHERE owner_subject = "sub-protrenew" LIMIT 1;`))[0] as string).getTime();
    expect(subjectExpiry).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(workspaceExpiry).toBeGreaterThan(Date.now() + 29 * DAY);

    await svc.purge(AGENT, { subject: "sub-protrenew", confirm: "purge sub-protrenew", force: true });
  });

  localTest("开通中计入上限；已清理与他人账号不计入", async () => {
    const active = (await kit().list(AGENT));
    const open = active.subjects.filter((s) => !s.expired).length + active.inFlight.length;
    for (let n = open; n < MAX_ACTIVE; n += 1) await kit().provision(AGENT, provisionArgs(`fill${n}`));
    expect(await codeOf(kit().provision(AGENT, provisionArgs("over")))).toBe("limit_reached");
  });
});

suite.join();
