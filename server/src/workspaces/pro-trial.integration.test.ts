import { afterAll, beforeAll, expect, test } from "bun:test";
import { HostedTranscriptionQuota } from "../meeting/hosted-transcription-quota";
import { createServer } from "node:net";
import { readFile, readdir } from "node:fs/promises";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { loadTemplateScripts, WORKSPACE_TEMPLATE_VERSION } from "@surreal-ck/shared/workspace-template";
import { DateTime, escapeIdent, QueryError, StringRecordId, Surreal } from "surrealdb";
import { AtomicConflictTimeout } from "../db/atomic-conflict-retry";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { env } from "../env";
import { withConcurrentIndexBuilds } from "./reserve-template";
import { createWorkspaceCreator } from "./create-workspace";
import { runTrialDeliveryStage } from "./pro-trial-delivery-stage";
import { SurrealTrialJobStore } from "./pro-trial-job-store";
import { RefillPriority } from "./refill-priority";
import { ProTrialJobs } from "./pro-trial-jobs";
import { setTrialEligibility, SurrealTrialStore } from "./pro-trial-store";
import { ProTrialService, type TrialOffer } from "./pro-trial";
import { runProvisioningConvergence } from "./provisioning-convergence";

const enabled = process.env.RUN_LOCAL_SURREALDB_PRO_TRIAL_TESTS === "1" || Boolean(process.env.SURREAL_BINARY);
const localTest = test.skipIf(!enabled);
const db = new Surreal();
let child: ReturnType<typeof Bun.spawn> | undefined;
let rpcUrl = "";
const offer: TrialOffer = { revision: "pro_trial_revision:test", productRevision: "product_plan_revision:test", resourceRevision: "quota_plan_revision:test",
  researchRate: 2, rateRevision: 2, resourcePlanKey: "trial", collections: [{ key: "synthetic", label: "不可售合成夹具" }], allowance: 10,
  capacity: [{ label: "表", limit: 2 }], reminderHours: [24], fixture: true };
class FixtureStore extends SurrealTrialStore {
  override async offer() { return offer; }
}
const store = new FixtureStore(async () => db);
beforeAll(async () => {
  if (!enabled) return;
  const port = await new Promise<number>((resolve, reject) => {
    const s = createServer(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const a = s.address();
      if (!a || typeof a === "string") return reject(new Error("port allocation failed")); s.close(() => resolve(a.port)); });
  });
  const endpoint = `http://127.0.0.1:${port}`;
  rpcUrl = `ws://127.0.0.1:${port}/rpc`;
  // Only company fork; credentials below are ephemeral local test fixtures.
  child = Bun.spawn([process.env.SURREAL_BINARY ?? `${process.env.HOME}/.surrealdb/surreal`, "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`, "--user", "root", "--pass", "local-test", process.env.SURREAL_PRO_TRIAL_TEST_DATASTORE ?? "memory"], { stdout: "ignore", stderr: "ignore" });
  for (let n = 0; n < 50; n++) { try { if ((await fetch(`${endpoint}/health`)).ok) break; } catch { /* startup */ } await Bun.sleep(100); }
  await db.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "local-test" } });
  await db.query("DEFINE NAMESPACE IF NOT EXISTS main;");
  await db.use({ namespace: "main" });
  await db.query("DEFINE DATABASE IF NOT EXISTS _system;");
  await db.use({ namespace: "main", database: "_system" });
  const migrations = new URL("../../../shared/sql/system/", import.meta.url);
  for (const file of (await readdir(migrations)).filter(file => /^\d{3}-.+\.surql$/u.test(file)).sort()) {
    await db.query(await readFile(new URL(file, migrations), "utf8"));
  }
  await db.query(`CREATE billing_account:a CONTENT { account_key: "a", name: "Synthetic", kind: "personal", status: "active" };
    CREATE billing_account:b CONTENT { account_key: "b", name: "Synthetic B", kind: "personal", status: "active" };
    CREATE pro_trial_revision:test CONTENT { product_revision: product_plan_revision:test, duration_days: 7, research_rate: 2, rate_revision: 2, reminder_hours: [24], fixture: true, approved_by: "test", approval_reason: "synthetic" };
    CREATE pro_trial_configuration:current CONTENT { revision: pro_trial_revision:test, enabled: true, updated_by: "test" };
    CREATE billing_account_member CONTENT { billing_account: billing_account:a, subject: "owner", role: "owner", status: "active" };
    CREATE billing_account_member CONTENT { billing_account: billing_account:b, subject: "owner", role: "owner", status: "active" };
    CREATE pro_trial_eligibility CONTENT { billing_account: billing_account:a, enabled: true, reason: "synthetic", approved_by: "test" };
    CREATE pro_trial_eligibility CONTENT { billing_account: billing_account:b, enabled: true, reason: "synthetic", approved_by: "test" };`);
});

localTest("原请求恢复已占用的物理库，并重试 fork 返回的 admission conflict", async () => {
  await seedQuotaPlans({ getDbSession: async () => db, namespace: "main" });
  const [revisions] = await db.query<[unknown[]]>("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';");
  const recoveryOffer = { ...offer, resourceRevision: String(revisions[0]) };
  const recoveryStore = new class extends SurrealTrialStore {
    override async offer() { return recoveryOffer; }
  }(async () => db);
  await db.query(`CREATE billing_account:recovery CONTENT { account_key: "recovery", name: "Recovery", kind: "personal", status: "active" };
    CREATE billing_account_member CONTENT { billing_account: billing_account:recovery, subject: "owner", role: "owner", status: "active" };
    CREATE pro_trial_eligibility CONTENT { billing_account: billing_account:recovery, enabled: true, reason: "synthetic", approved_by: "test" };
    DEFINE DATABASE contention;`);

  const contention = new Surreal();
  const peer = new Surreal();
  const workspace = new Surreal();
  const connect = (client: Surreal, database: string) => client.connect(rpcUrl, {
    authentication: { username: "root", password: "local-test" }, namespace: "main", database,
  });
  try {
    await Promise.all([connect(contention, "contention"), connect(peer, "contention")]);
    await contention.query("DEFINE QUOTA ON DATABASE contention RULE fixture FOR RECORD MATCH REGEX /^ent_fixture$/ LIMIT 100;");
    const insert = "BEGIN; CREATE ent_fixture; FOR $iteration IN 0..50000 { CONTINUE; }; COMMIT;";
    let nativeConflict: unknown;
    for (let attempt = 0; attempt < 5 && !nativeConflict; attempt++) {
      const raced = await Promise.allSettled([contention.query(insert), peer.query(insert)]);
      nativeConflict = raced.find(result => result.status === "rejected" && extractNativeQuotaError(result.reason)?.code === "quota_conflict");
    }
    expect(nativeConflict).toMatchObject({ status: "rejected", reason: { details: { code: "quota_conflict", retryable: true } } });
    const admissionError = (nativeConflict as PromiseRejectedResult).reason;
    let resumed = false;
    let ownerAttempts = 0;
    const creator = createWorkspaceCreator({
      namespace: "main",
      generateId: () => resumed ? "unused" : "trial_resume",
      getDbSession: async database => ({
        async query(sql, bindings) {
          if (database === "_system") {
            return await db.query(sql, bindings);
          }
          expect(database).toBe("ws_trial_resume");
          if (!workspace.isConnected) await connect(workspace, database);
          if (resumed && sql.includes("INSERT INTO user") && ++ownerAttempts === 1) throw admissionError;
          return await workspace.query(sql, bindings);
        },
      }),
      loadTemplateScripts: async () => [{
        version: 1, name: "trial recovery fixture",
        sql: `${await readFile(new URL("../../../shared/sql/workspace-template/002-tables-core.surql", import.meta.url), "utf8")}
          CREATE trial_boot_marker:once;`,
      }],
      loadTemplatePackScripts: async () => [],
      deliverTrial: async () => { if (!resumed) throw new Error("controlled delivery failure"); },
    });
    const service = new ProTrialService(recoveryStore, creator);
    const input = { subject: "owner", email: "fixture@example.invalid", accountKey: "recovery", name: "Recovery",
      slug: "trial-recovery", key: "leading-digit", offerRevision: recoveryOffer.revision };
    await expect(service.start(input)).rejects.toMatchObject({ code: "trial-delivery-pending" });
    const [before] = await db.query<[Record<string, unknown>[]]>("SELECT id, started_at FROM pro_trial_claim WHERE slug = 'trial-recovery';");
    const [physicalBefore] = await db.query<[unknown[]]>("SELECT provisioning_database_id, provisioning_database_marker FROM workspace WHERE slug = 'trial-recovery';");
    resumed = true;
    await db.query("UPDATE workspace SET provisioning_lease_until = time::now() + 1m WHERE slug = 'trial-recovery';");
    await expect(service.start(input)).rejects.toMatchObject({ code: "trial-provisioning" });
    await db.query("UPDATE workspace SET provisioning_lease_until = time::now() - 1s WHERE slug = 'trial-recovery';");
    await new SurrealTrialJobStore(async () => db).enqueue(input);
    const sweep = await runProvisioningConvergence({ systemDb: db, now: new Date(Date.now() + 31 * 60_000) });
    expect(sweep.results).not.toContainEqual(expect.objectContaining({ slug: input.slug }));
    // Even if the first scan saw a failed job, a queued retry must win the cleanup fence.
    await db.query("UPDATE pro_trial_job SET state = 'failed' WHERE slug = $slug;", { slug: input.slug });
    let requeued = false;
    const guardedSweep = await runProvisioningConvergence({
      now: new Date(Date.now() + 31 * 60_000),
      systemDb: {
        async query(sql, bindings) {
          const result = await db.query(sql, bindings);
          if (!requeued && sql.includes("SELECT id, slug, db_name, status, provisioning_stage")) {
            await db.query("UPDATE pro_trial_job SET state = 'queued' WHERE slug = $slug;", { slug: input.slug });
            requeued = true;
          }
          return result;
        },
      },
    });
    expect(requeued).toBe(true);
    expect(guardedSweep).toMatchObject({ candidates: 1, cleaned: 0, skipped: 1, failed: 0 });
    // Malformed claim bindings are conservative in both the scan and the delete transaction.
    await db.query("UPDATE pro_trial_job SET state = 'failed' WHERE slug = $slug;", { slug: input.slug });
    let poisonedBinding = false;
    const unknownBindingSweep = await runProvisioningConvergence({
      now: new Date(Date.now() + 31 * 60_000),
      systemDb: {
        async query(sql, bindings) {
          const result = await db.query(sql, bindings);
          if (!poisonedBinding && sql.includes("SELECT id, slug, db_name, status, provisioning_stage")) {
            await db.query("UPDATE workspace SET provisioning_operation = 'pro_trial_claim:invalid' WHERE slug = $slug;", { slug: input.slug });
            poisonedBinding = true;
          }
          return result;
        },
      },
    });
    expect(poisonedBinding).toBe(true);
    expect(unknownBindingSweep).toMatchObject({ candidates: 1, cleaned: 0, skipped: 1, failed: 0 });
    const resumedSweep = await runProvisioningConvergence({ systemDb: db, now: new Date(Date.now() + 31 * 60_000) });
    expect(resumedSweep.results).not.toContainEqual(expect.objectContaining({ slug: input.slug }));
    await db.query(`
      UPDATE workspace SET provisioning_operation = $claimOperation WHERE slug = $slug;
      UPDATE pro_trial_job SET state = 'queued' WHERE slug = $slug;
    `, { slug: input.slug, claimOperation: String(before[0]?.id) });
    await expect(service.start(input)).resolves.toMatchObject({ state: "active", slug: input.slug });
    const [after, workspaces] = await db.query<[unknown[], unknown[]]>(`SELECT id, started_at FROM pro_trial_claim WHERE slug = 'trial-recovery';
      SELECT db_name, status FROM workspace WHERE slug = 'trial-recovery';`);
    expect(after).toEqual(before);
    // This real claim hash begins with a digit. SDK/SQL may quote that key differently.
    expect(String((after[0] as { id: unknown }).id)).toMatch(/^pro_trial_claim:⟨6[0-9a-f]{63}⟩$/);
    expect(workspaces).toEqual([{ db_name: "ws_trial_resume", status: "active" }]);
    const observedAt = Date.now();
    const reminder = await recoveryStore.reminder("owner", input.slug, observedAt);
    expect(reminder).not.toBeNull();
    expect(reminder?.remainingMs).toBe(Date.parse(reminder!.endsAt) - observedAt);
    expect(physicalBefore[0]).toMatchObject({ provisioning_database_id: expect.any(Number), provisioning_database_marker: expect.any(String) });
    expect(await db.query("SELECT provisioning_database_id, provisioning_database_marker FROM workspace WHERE slug = 'trial-recovery';")).toEqual([physicalBefore]);
    expect(ownerAttempts).toBe(2);
    expect(await workspace.query("SELECT VALUE subject FROM user;")).toEqual([["owner"]]);
  } finally {
    await Promise.allSettled([contention.close(), peer.close(), workspace.close()]);
  }
}, 20_000);

localTest("模板事务持续冲突返回可重试 409，清理后用同一试用申请成功", async () => {
  const namespace = "main";
  const database = "ws_trial_template_conflict";
  const content = new Surreal();
  await db.query(`DEFINE DATABASE IF NOT EXISTS ${escapeIdent(env.CONTENT_DATABASE)};`);
  await content.connect(rpcUrl, {
    authentication: { username: "root", password: "local-test" }, namespace, database: env.CONTENT_DATABASE,
  });
  await content.query("DEFINE TABLE IF NOT EXISTS content_read_gate; DEFINE TABLE IF NOT EXISTS content_authorization_projection;");
  await seedQuotaPlans({ getDbSession: async () => db, namespace });
  const [revisions] = await db.query<[unknown[]]>("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';");
  const conflictOffer = { ...offer, resourceRevision: String(revisions[0]) };
  await db.query(`CREATE billing_account:template_conflict CONTENT { account_key: "template-conflict", name: "Template Conflict", kind: "personal", status: "active" };
    CREATE billing_account_member CONTENT { billing_account: billing_account:template_conflict, subject: "owner", role: "owner", status: "active" };`);
  await setTrialEligibility(db, { accountKey: "template-conflict", enabled: true, reason: "synthetic", subject: "test" });
  const store = new class extends SurrealTrialStore {
    override async offer() { return conflictOffer; }
  }(async () => db);
  const connections: Surreal[] = [content];
  let conflict = true;
  let deliveryConflict = false;
  let attempts = 0;
  const creator = createWorkspaceCreator({
    namespace,
    generateId: () => database.slice(3),
    loadTemplatePackScripts: async () => [],
    deliverTrial: async ({ workspaceId }) => {
      if (!deliveryConflict) return;
      await db.query(`CREATE product_entitlement_audit:conflict_fixture CONTENT {
        workspace: $workspace, actor_subject: "fixture", action: "assign", reason: "fixture",
        idempotency_key: "preserve-after-compensation", request_digest: "original"
      };`, { workspace: new StringRecordId(workspaceId) });
      await content.query(`CREATE content_read_gate SET workspace_id = $db;
        CREATE content_authorization_projection SET workspace_id = $db;`, { db: database });
      await runTrialDeliveryStage({ claim: "fixture", dbName: database }, "content-projection", async () => {
        throw { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
      });
    },
    getDbSession: async name => {
      if (name === "_system") return db;
      if (name === env.CONTENT_DATABASE) return content;
      const workspace = new Surreal();
      connections.push(workspace);
      await workspace.connect(rpcUrl, {
        authentication: { username: "root", password: "local-test" }, namespace, database: name,
      });
      return {
        async query(sql, bindings) {
          if (sql.includes("DEFINE TABLE IF NOT EXISTS employee_trigger")) {
            attempts += 1;
            if (conflict) throw { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
          }
          return await workspace.query(sql, bindings);
        },
      };
    },
  });
  const service = new ProTrialService(store, creator, undefined, 20_000);
  const input = { subject: "owner", email: "fixture@example.invalid", accountKey: "template-conflict", name: "Template Conflict",
    slug: "trial-template-conflict", key: "original", offerRevision: conflictOffer.revision };
  const readEligibility = () => db.query(`SELECT enabled, consumed_at, consumed_workspace
    FROM pro_trial_eligibility WHERE billing_account = billing_account:template_conflict;`);
  try {
    await expect(service.start(input)).rejects.toMatchObject({
      status: 409, code: "workspace-provisioning-conflict", details: { retryable: true },
    });
    expect(attempts).toBe(6);
    const [workspaces, members, claim, namespaceInfo] = await db.query<[unknown[], unknown[], unknown[], { databases: Record<string, unknown> }]>(
      `SELECT id FROM workspace WHERE slug = $slug;
       SELECT id FROM user_workspace_index WHERE db_name = $database;
       SELECT state, lease FROM pro_trial_claim WHERE slug = $slug;
       INFO FOR NS;`, { slug: input.slug, database },
    );
    expect(workspaces).toEqual([]);
    expect(members).toEqual([]);
    expect(claim).toEqual([{ state: "provisioning" }]);
    expect(namespaceInfo.databases).not.toHaveProperty(database);
    expect(await readEligibility()).toEqual([[{ enabled: true }]]);
    conflict = false;
    deliveryConflict = true;
    await expect(service.start(input)).rejects.toMatchObject({
      status: 409, code: "workspace-provisioning-conflict", details: { retryable: true },
    });
    expect(await content.query(`SELECT id FROM content_read_gate WHERE workspace_id = $db;
      SELECT id FROM content_authorization_projection WHERE workspace_id = $db;`, { db: database })).toEqual([[], []]);
    const [claimIds] = await db.query<[unknown[]]>("SELECT VALUE id FROM pro_trial_claim WHERE slug = $slug;", { slug: input.slug });
    const [audit, events] = await db.query<[Record<string, unknown>, Record<string, unknown>[]]>(`
      SELECT workspace, idempotency_key, request_digest FROM ONLY product_entitlement_audit:conflict_fixture;
      SELECT workspace, operation, reason FROM workspace_provisioning_compensation WHERE operation = $operation;
    `, { operation: String(claimIds[0]) });
    expect(audit).toMatchObject({ idempotency_key: "preserve-after-compensation", request_digest: "original" });
    expect(events).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({ workspace: audit.workspace, reason: "transaction-conflict" }));
    expect(await readEligibility()).toEqual([[{ enabled: true }]]);
    deliveryConflict = false;
    await expect(service.start(input)).resolves.toMatchObject({ slug: input.slug, state: "active" });
    expect(attempts).toBe(8);
    expect((await readEligibility())[0]).toEqual([{
      enabled: false, consumed_at: expect.any(DateTime), consumed_workspace: expect.anything(),
    }]);
    const realStore = new SurrealTrialStore(async () => db);
    expect(await realStore.claim(input)).toMatchObject({ claim: { state: "active" }, lease: null });
    await expect(realStore.claim({ ...input, key: "new-request", slug: "other-workspace" }))
      .rejects.toMatchObject({ status: 409, code: "trial-already-started" });
  } finally {
    await Promise.allSettled(connections.map(connection => connection.close()));
  }
}, 30_000);

localTest("异步试用任务在内部重试；续跑满 10 分钟仍冲突才失败告警，清理干净后可用同键重投", async () => {
  await seedQuotaPlans({ getDbSession: async () => db, namespace: "main" });
  const [revisions] = await db.query<[unknown[]]>("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';");
  const jobOffer = { ...offer, resourceRevision: String(revisions[0]) };
  const trialStore = new class extends SurrealTrialStore {
    override async offer() { return jobOffer; }
  }(async () => db);
  for (const scenario of ["once", "exhausted"] as const) {
    const accountKey = `async-${scenario}`;
    const account = new StringRecordId(`billing_account:async_${scenario}`);
    await db.query(`CREATE $account CONTENT { account_key: $accountKey, name: "Async trial", kind: "personal", status: "active" };
      CREATE billing_account_member CONTENT { billing_account: $account, subject: "owner", role: "owner", status: "active" };
      CREATE pro_trial_eligibility CONTENT { billing_account: $account, enabled: true, reason: "synthetic", approved_by: "test" };
    `, { account, accountKey });
    const database = `ws_trial_async_${scenario}`;
    const connections: Surreal[] = [];
    let remaining = scenario === "once" ? 1 : Infinity;
    const tikv = process.env.SURREAL_PRO_TRIAL_TEST_DATASTORE?.startsWith("tikv://");
    // 一次任务可能在第 34 版之后碰到真实冲突，清理后会重建库。分别统计注入和真实执行。
    let injected = 0;
    let attempts = 0;
    let committed = 0;
    let duplicateCommit = false;
    const creator = createWorkspaceCreator({
      namespace: "main", generateId: () => database.slice(3), loadTemplatePackScripts: async () => [],
      deliverTrial: async () => {},
      getDbSession: async name => {
        if (name === "_system") return db;
        const workspace = new Surreal();
        connections.push(workspace);
        await workspace.connect(rpcUrl, {
          authentication: { username: "root", password: "local-test" }, namespace: "main", database: name,
        });
        let applied = false;
        return { async query(sql, bindings) {
          if (sql.includes("DEFINE TABLE IF NOT EXISTS employee_trigger")) {
            attempts++;
            if (remaining > 0) {
              remaining--;
              injected++;
              throw { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
            }
            const result = await workspace.query(sql, bindings);
            duplicateCommit ||= applied;
            applied = true;
            committed++;
            return result;
          }
          return await workspace.query(sql, bindings);
        } };
      },
    });
    let clock = 0;
    const alerts: string[] = [];
    const jobs = new ProTrialJobs(new SurrealTrialJobStore(async () => db), trialStore, creator, () => clock,
      async alert => { alerts.push(alert.key); }, new RefillPriority());
    const input = { subject: "owner", email: "fixture@example.invalid", accountKey, name: "Async Trial",
      slug: `trial-${accountKey}`, key: "original", offerRevision: jobOffer.revision };
    const { jobId } = await jobs.submit(input);
    const terminal = async () => {
      const timeout = AbortSignal.timeout(tikv ? 180_000 : 20_000);
      while (!timeout.aborted) {
        const status = await jobs.status(input.subject, jobId);
        if (status.state === "succeeded" || status.state === "failed") return status;
        await Bun.sleep(25);
      }
      throw new Error(`trial job did not finish: ${scenario}`);
    };
    const worker = jobs.startWorker();
    try {
      if (scenario === "exhausted") {
        for (const deadline = Date.now() + (tikv ? 90_000 : 15_000); injected < 6 || (await jobs.status(input.subject, jobId)).state !== "queued";) {
          if (Date.now() > deadline) throw new Error("冲突后任务没有重新排队");
          await Bun.sleep(25);
        }
        expect(alerts).toEqual([]);
        clock = 10 * 60_000;
        expect(await terminal()).toMatchObject({
          state: "failed", error: { status: 409, code: "workspace-provisioning-conflict", retryable: true },
        });
        expect(injected).toBe(12);
        expect(committed).toBe(0);
        expect(alerts).toEqual([`pro-trial-conflict:${jobId}`]);
        const [workspaces, members, subscriptions, claims, info] = await db.query<
          [unknown[], unknown[], unknown[], Record<string, unknown>[], { databases: Record<string, unknown> }]
        >(`SELECT id FROM workspace WHERE slug = $slug;
            SELECT id FROM user_workspace_index WHERE db_name = $database;
            SELECT id FROM quota_subscription WHERE id = type::record("quota_subscription", $key);
            SELECT id, state, lease FROM pro_trial_claim WHERE slug = $slug;
            INFO FOR NS;`, { slug: input.slug, database, key: `provision_${database}` });
        expect([workspaces, members, subscriptions]).toEqual([[], [], []]);
        expect(info.databases).not.toHaveProperty(database);
        expect(claims).toEqual([{ id: expect.anything(), state: "provisioning" }]);
        remaining = 0;
        expect(await jobs.submit(input)).toEqual({ jobId });
        expect(await terminal()).toMatchObject({ state: "succeeded", result: { slug: input.slug, state: "active" } });
        expect(await db.query("SELECT VALUE id FROM pro_trial_claim WHERE slug = $slug;", { slug: input.slug })).toEqual([[claims[0]!.id]]);
      } else {
        expect(await terminal()).toMatchObject({ state: "succeeded", result: { slug: input.slug, state: "active" } });
      }
      expect(injected).toBe(scenario === "once" ? 1 : 12);
      expect(duplicateCommit).toBe(false);
      expect(committed).toBeGreaterThan(0);
      if (!tikv) expect(attempts).toBe(scenario === "once" ? 2 : 13);
      expect(alerts).toEqual(scenario === "once" ? [] : [`pro-trial-conflict:${jobId}`]);
      const [active, owners, claims] = await db.query<unknown[][]>(`
        SELECT id FROM workspace WHERE slug = $slug AND status = 'active';
        SELECT id FROM user_workspace_index WHERE db_name = $database AND subject = $subject;
        SELECT id FROM pro_trial_claim WHERE slug = $slug AND state = 'active';
      `, { slug: input.slug, database, subject: input.subject });
      expect([active.length, owners.length, claims.length]).toEqual([1, 1, 1]);
      if (tikv) console.info("[trial-test]", { scenario, attempts, injected, committed });
    } finally {
      worker.stop();
      await Promise.allSettled(connections.map(connection => connection.close()));
    }
  }
}, process.env.SURREAL_PRO_TRIAL_TEST_DATASTORE?.startsWith("tikv://") ? 480_000 : 45_000);

localTest("限额分批与逐版本安装等价：超时后仅折半未提交批次，已提交批次不重放", async () => {
  const namespace = "main";
  await seedQuotaPlans({ getDbSession: async () => db, namespace });
  const [revisions] = await db.query<[unknown[]]>("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';");
  await db.query('CREATE billing_account:template_test CONTENT { account_key: "template-test", name: "Template fixture", kind: "personal", status: "active" };');
  const startsAt = new Date(Date.now() - 60_000).toISOString();
  const endsAt = new Date(Date.parse(startsAt) + 7 * 86400_000).toISOString();
  const packs = () => loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims", "legal-starter"] });
  const snapshot = async (workspace: Surreal) => {
    const [catalog] = await workspace.query<[{ tables: Record<string, string> }]>("INFO FOR DB;");
    const tableInfo = await workspace.query<Array<Record<string, unknown> & { migrations?: { guaranteed?: string[]; generation: number; migrations: unknown[] } }>>(
      Object.keys(catalog.tables).sort().map(table => `INFO FOR TABLE ${escapeIdent(table)};`).join("\n"),
    );
    const seeds = await workspace.query<unknown[][]>(`
      SELECT * OMIT created_at, updated_at FROM office_role ORDER BY id;
      SELECT * OMIT published_at FROM ai_rate_card ORDER BY id;
      SELECT * FROM roster_meeting_gateway ORDER BY id;
      SELECT * FROM system_workbook ORDER BY id;
      SELECT * FROM observer_snapshot ORDER BY id;
      SELECT id, string::len(secret) AS secret_length FROM creditor_announcement_reader ORDER BY id;
      SELECT * OMIT id, created_at, updated_at FROM workbook_template ORDER BY key;
      SELECT * OMIT id, created_at, updated_at FROM claim_supplement_template ORDER BY key;
      SELECT * OMIT id, created_at, updated_at, last_seen_at FROM user ORDER BY subject;
    `);
    expect(seeds.every(rows => rows.length > 0)).toBe(true);
    const [checkpoint] = await workspace.query<[{ version: number; applied_at: DateTime }[]]>("SELECT * FROM schema_version:current;");
    expect(checkpoint).toMatchObject([{ version: WORKSPACE_TEMPLATE_VERSION, applied_at: expect.any(DateTime) }]);
    // guaranteed 是引擎的字段验证缓存，不是字段定义或迁移历史。
    return { catalog, seeds, tableInfo: tableInfo.map(({ migrations, ...definition }) => ({
      ...definition, generation: migrations?.generation, migrations: migrations?.migrations,
    })) };
  };

  const scripts = await loadTemplateScripts({ oidcJwksUrl: env.OIDC_JWKS_URL });
  const install = async (scenario: "sequential" | "uncommitted" | "committed") => {
    const id = `template_${scenario}`;
    const workspace = new Surreal();
    const batches: { previous: number; end: number; ddl: number }[] = [];
    const singleCheckpoints: number[] = [];
    const recoveryReads: number[] = [];
    let fault: { sql: string; bindings?: Record<string, unknown> } | undefined;
    let lateSubmitted = false;
    let lateRejected = false;
    const creator = createWorkspaceCreator({
      namespace,
      generateId: () => id,
      async getDbSession(database) {
        if (database === "_system") return db;
        if (!workspace.isConnected) await workspace.connect(rpcUrl, {
          authentication: { username: "root", password: "local-test" }, namespace, database,
        });
        return {
          async query(sql, bindings) {
            if (sql.includes("UPSERT schema_version:current") &&
              typeof bindings?.previousVersion === "number" && typeof bindings.version === "number") {
              batches.push({
                previous: bindings.previousVersion, end: bindings.version,
                ddl: [...sql.matchAll(/^\s*(?:DEFINE|ALTER|REMOVE|REBUILD)\b/gim)].length,
              });
              if (!fault) {
                if (scenario === "committed") await workspace.query(sql, bindings);
                fault = { sql, bindings };
                throw new AtomicConflictTimeout();
              }
            }
            if (sql.includes("UPSERT schema_version:current") && typeof bindings?.previousVersion !== "number" && typeof bindings?.version === "number") {
              singleCheckpoints.push(bindings.version);
            }
            if (fault && scenario === "uncommitted" && !lateSubmitted && scripts[1] && sql.includes(withConcurrentIndexBuilds(scripts[1]!.sql))) {
              lateSubmitted = true;
              try {
                await workspace.query(fault.sql, fault.bindings);
              } catch {
                lateRejected = true;
              }
            }
            const result = await workspace.query(sql, bindings);
            if (fault && sql.includes("SELECT version, applied_at FROM schema_version:current") &&
              recoveryReads.length === 0) {
              const row = result.flat().find((entry): entry is { version: number } =>
                typeof entry === "object" && entry !== null && "version" in entry && typeof entry.version === "number");
              recoveryReads.push(row!.version);
            }
            return result;
          },
        };
      },
      ...(scenario === "sequential" ? { loadTemplateScripts: async () => scripts } : {}),
      loadTemplatePackScripts: packs,
      async deliverTrial() { throw new Error("fixture: product delivery outside template test"); },
    });
    const input = {
      subject: "owner", email: "fixture@example.invalid", name: "Template comparison", slug: id.replaceAll("_", "-"),
      resourceSource: { planKey: "trial", trial: {
        claimId: `pro_trial_claim:${id}`, billingAccountId: "billing_account:template_test", productRevisionId: offer.productRevision,
        resourceRevisionId: String(revisions[0]), researchRate: 2, rateRevision: 2, fixture: true, leaseId: "local",
        startsAt, endsAt,
      } },
    };
    await db.query(`CREATE $id CONTENT { billing_account: billing_account:template_test, subject: $subject,
      name: $idName, slug: $slug, request_key: $idName, started_at: $startsAt, ends_at: $endsAt,
      offer: {}, state: "provisioning", lease: "local", lease_until: time::now() + 10m };`, {
      id: new StringRecordId(`pro_trial_claim:${id}`), subject: input.subject, idName: id, slug: input.slug,
      startsAt: new DateTime(startsAt), endsAt: new DateTime(endsAt),
    });
    try {
      await expect(creator.createWorkspace(input)).resolves.toMatchObject({ code: "trial-delivery-pending" });
      if (scenario === "sequential") {
        expect(batches).toEqual([]);
      } else {
        const first = batches[0]!;
        expect(first.previous).toBe(1);
        expect(batches.length).toBeGreaterThan(8);
        const retries = batches.slice(1).filter(batch => batch.previous === first.previous);
        if (scenario === "committed") expect(retries).toEqual([]);
        else {
          expect(retries).toHaveLength(1);
          expect(retries[0]!.end).toBeLessThanOrEqual(first.previous + Math.floor((first.end - first.previous) / 2));
        }
        for (const batch of batches) {
          expect(batch.end - batch.previous).toBeLessThanOrEqual(10);
          expect(batch.ddl).toBeLessThanOrEqual(200);
        }
        expect(recoveryReads).toEqual([scenario === "committed" ? first.end : first.previous]);
        expect(singleCheckpoints.filter(version => first.previous < version && version <= first.end)).toEqual(
          [],
        );
        expect(lateSubmitted).toBe(scenario === "uncommitted");
        expect(lateRejected).toBe(scenario === "uncommitted");
      }
      const quota = await new SurrealNativeQuotaClient(db).info(`ws_${id}`);
      expect(quota.ledger).toMatchObject({ state: "ready", usage_trusted: true });
      expect(quota.policy?.rules.length).toBeGreaterThan(0);
      return await snapshot(workspace);
    } finally {
      await workspace.close();
    }
  };

  const sequential = await install("sequential");
  expect(await install("uncommitted")).toEqual(sequential);
  expect(await install("committed")).toEqual(sequential);
}, 30_000);

async function interruptibleTrial(slug: string) {
  await seedQuotaPlans({ getDbSession: async () => db, namespace: "main" });
  const [revisions] = await db.query<[unknown[]]>("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';");
  const trialOffer = { ...offer, resourceRevision: String(revisions[0]) };
  const trials = new class extends SurrealTrialStore {
    override async offer() { return trialOffer; }
  }(async () => db);
  await db.query(`CREATE $account CONTENT { account_key: $slug, name: "Interrupted", kind: "personal", status: "active" };
    CREATE billing_account_member CONTENT { billing_account: $account, subject: "owner", role: "owner", status: "active" };
    CREATE pro_trial_eligibility CONTENT { billing_account: $account, enabled: true, reason: "synthetic", approved_by: "test" };`,
  { account: new StringRecordId(`billing_account:${slug.replaceAll("-", "_")}`), slug });
  const jobs = new SurrealTrialJobStore(async () => db);
  const input = { subject: "owner", email: "fixture@example.invalid", accountKey: slug, name: "Interrupted", slug, key: "original",
    offerRevision: trialOffer.revision };
  const id = await jobs.enqueue(input);
  // 客户从提交到完成会看到的状态，按出现顺序去重。
  const shown: string[] = [];
  const observe = async () => {
    const state = (await jobs.status("owner", id))!.state;
    if (shown.at(-1) !== state) shown.push(state);
    return state;
  };
  const waitFor = async (state: string, limit = 20_000) => {
    const deadline = Date.now() + limit;
    while (await observe() !== state) {
      if (Date.now() > deadline) throw new Error(`开通任务未到达 ${state}，已出现：${shown.join(" → ")}`);
      await Bun.sleep(100);
    }
  };
  // 归属和任务租约都由数据库时钟判定，这里让它们到期，不必真等 50 秒。
  const expire = () => db.query(`UPDATE workspace SET provisioning_lease_until = time::now() - 1s WHERE slug = $slug AND provisioning_lease_until != NONE;
    UPDATE pro_trial_claim SET lease_until = time::now() - 1s WHERE slug = $slug AND lease_until != NONE;
    UPDATE pro_trial_job SET available_at = time::now() - 1s WHERE slug = $slug AND state INSIDE ["queued", "running"];`, { slug });
  const records = async () => {
    // operation 由 SDK 的编号写法生成，与 SQL 里转成文字的写法不同，必须用同一种写法比较。
    const [claimIds] = await db.query<[unknown[]]>("SELECT VALUE id FROM pro_trial_claim WHERE slug = $slug;", { slug });
    const [workspaces, members, claims, compensations, info] = await db.query<[Array<{ db_name: string; status: string }>, unknown[], unknown[], unknown[], { databases: Record<string, unknown> }]>(`
      SELECT db_name, status, provisioning_stage FROM workspace WHERE slug = $slug;
      SELECT id FROM user_workspace_index WHERE workspace.slug = $slug;
      SELECT state, started_at, ends_at FROM pro_trial_claim WHERE slug = $slug;
      SELECT id FROM workspace_provisioning_compensation WHERE operation INSIDE $operations;
      INFO FOR NS;`, { slug, operations: claimIds.map(String) });
    return { workspaces, members, claims, compensations, databases: Object.keys(info.databases) };
  };
  const connections: Surreal[] = [];
  const connect = async (database: string) => {
    if (database === "_system") return db;
    const session = new Surreal();
    connections.push(session);
    await session.connect(rpcUrl, { authentication: { username: "root", password: "local-test" }, namespace: "main", database });
    return session;
  };
  // 同一场景的 worker 共用让行窗口，交付成功后的延时不能影响下一场测试。
  const priority = new RefillPriority();
  const worker = (options: Parameters<typeof createWorkspaceCreator>[0]) => new ProTrialJobs(jobs, trials, createWorkspaceCreator({
    namespace: "main", getDbSession: connect, loadTemplatePackScripts: async () => [], deliverTrial: async () => {}, ...options,
  }), undefined, undefined, priority).startWorker();
  const resubmit = async () => { expect(await jobs.enqueue(input)).toBe(id); };
  return { slug, trialOffer, shown, resubmit, waitFor, expire, records, connect, worker,
    close: () => Promise.allSettled(connections.map((connection) => connection.close())) };
}

localTest("执行中归属失效：迟到的写入被拒绝，任务自动接着完成，不把失败交给客户", async () => {
  const f = await interruptibleTrial("trial-lost-lease");
  let runs = 0;
  const worker = f.worker({ generateId: () => "lost_lease", loadTemplateScripts: async () => {
    // 首次执行读取模板时停顿过久，恢复时归属已经到期。
    if (++runs === 1) await db.query("UPDATE workspace SET provisioning_lease_until = time::now() - 1s WHERE slug = $slug;", { slug: f.slug });
    return [{ version: 1, name: "only", sql: "DEFINE TABLE lost_lease_probe SCHEMALESS; CREATE lost_lease_probe:once;" }];
  } });
  try {
    const deadline = Date.now() + 40_000;
    while (runs < 1 && Date.now() < deadline) await Bun.sleep(50);
    await Bun.sleep(1_000);
    const [info] = await (await f.connect("ws_lost_lease")).query<[{ tables: Record<string, unknown> }]>("INFO FOR DB;");
    expect(info.tables).not.toHaveProperty("lost_lease_probe");
    await f.expire();
    await f.waitFor("succeeded", 40_000);
  } finally { worker.stop(); }
  expect(runs).toBe(2);
  expect(f.shown).not.toContain("failed");
  const done = await f.records();
  expect(done.workspaces).toEqual([{ db_name: "ws_lost_lease", status: "active", provisioning_stage: "completed" }]);
  expect(done.members).toHaveLength(1);
  expect(done.compensations).toEqual([]);
  await f.close();
}, 90_000);

/** 首次执行时，命中的语句一直返回引擎的冲突错误；之后照常执行。 */
function conflicting(session: Surreal, matches: (sql: string) => boolean, active: () => boolean) {
  return {
    async query(sql: string, vars?: Record<string, unknown>) {
      if (active() && matches(sql)) throw new QueryError({ kind: "Query",
        message: "There was a problem with the key-value store: Transaction conflict: fixture. This transaction can be retried" });
      return session.query(sql, vars);
    },
  };
}

for (const cleanupFails of [false, true]) {
  localTest(cleanupFails ? "冲突后清理也没完成：不另建工作区，接手原库完成" : "冲突耗尽：清理干净后自动重新开通，客户看不到失败，也不多占名额", async () => {
    const key = cleanupFails ? "conflict_kept" : "conflict_clean";
    const f = await interruptibleTrial(`trial-${key.replace("_", "-")}`);
    let names = 0;
    let runs = 0;
    const seen: Array<Awaited<ReturnType<typeof f.records>>> = [];
    const worker = f.worker({
      generateId: () => `${key}_${++names}`,
      getDbSession: async database => {
        const session = await f.connect(database);
        return database === "_system"
          ? conflicting(session, sql => cleanupFails && sql.includes("REMOVE DATABASE"), () => runs === 1)
          : conflicting(session, sql => sql.includes("conflict_probe"), () => runs === 1);
      },
      loadTemplateScripts: async () => {
        if (++runs === 2) seen.push(await f.records());
        return [{ version: 1, name: "only", sql: "DEFINE TABLE conflict_probe SCHEMALESS; CREATE conflict_probe:once;" }];
      },
    });
    try {
      const deadline = Date.now() + 40_000;
      // 先看到首次交付已开始，再等冲突引起的重新排队。初始 queued 可能已在读取期间被领取，
      // 此时提前使租约到期会中断正在注入冲突的那次执行。
      await f.waitFor("running");
      while (Date.now() < deadline && !f.shown.includes("succeeded")) {
        await f.waitFor("queued", 30_000);
        // 重复提交仍是同一个任务。
        await f.resubmit();
        await f.expire();
        await f.waitFor("succeeded", 12_000).catch(() => undefined);
      }
    } finally { worker.stop(); }
    expect(f.shown).toContain("succeeded");
    expect(f.shown).not.toContain("failed");
    const kept = `ws_${key}_1`;
    const final = cleanupFails ? kept : `ws_${key}_2`;
    // 第二次执行开始应用模板时，只允许有这一次使用的库。
    expect(seen[0]!.workspaces.map(row => row.db_name)).toEqual([final]);
    expect(seen[0]!.databases.filter(name => name.startsWith(`ws_${key}`))).toEqual([final]);
    const done = await f.records();
    expect(done.workspaces).toEqual([{ db_name: final, status: "active", provisioning_stage: "completed" }]);
    expect(done.databases.filter(name => name.startsWith(`ws_${key}`))).toEqual([final]);
    expect(done.members).toHaveLength(1);
    expect(done.claims).toMatchObject([{ state: "active" }]);
    expect(done.compensations).toHaveLength(cleanupFails ? 0 : 1);
    // 额度只占一份：被清理的那次不留订阅。
    const [items, subscriptions] = await db.query<[unknown[], string[]]>(`
      SELECT id FROM quota_subscription_item WHERE workspace.slug = $slug;
      SELECT VALUE record::id(id) FROM quota_subscription WHERE record::id(id) INSIDE $names;`,
    { slug: f.slug, names: [1, 2, 3].map(n => `provision_ws_${key}_${n}`) });
    expect(items).toHaveLength(1);
    expect(subscriptions).toEqual([`provision_${final}`]);
    await f.resubmit();
    expect((await f.records()).workspaces).toHaveLength(1);
    await f.close();
  }, 120_000);
}

localTest("后端在开通中途被强制结束：新进程等租约到期后接着原库完成，不留半成品，客户不需要重试", async () => {
  const f = await interruptibleTrial("trial-killed-origin");
  const name = "killed_origin", database = `ws_${name}`;
  const crashed = Bun.spawn(["bun", "--no-env-file", "--preload", new URL("../../test/setup-env.ts", import.meta.url).pathname,
    new URL("../../test/provisioning-worker-fixture.ts", import.meta.url).pathname, JSON.stringify({ url: rpcUrl, name, offer: f.trialOffer })],
  { stdout: "ignore", stderr: "ignore" });
  const workspace = await (async () => {
    // 第一批模板已提交、第二批仍在执行时结束进程。
    const deadline = Date.now() + 20_000;
    for (;;) {
      const { databases } = await f.records();
      if (databases.includes(database)) {
        const session = await f.connect(database);
        for (; Date.now() < deadline; await Bun.sleep(50)) {
          const version = await session.query("SELECT VALUE version FROM ONLY schema_version:current;").catch(() => []);
          if ((version as unknown[])[0] === 1) return session;
        }
      }
      if (Date.now() > deadline) throw new Error("子进程没有进入模板阶段");
      await Bun.sleep(50);
    }
  })();
  await Bun.sleep(300);
  crashed.kill("SIGKILL");
  await crashed.exited;
  const interrupted = await f.records();
  expect(interrupted.workspaces).toMatchObject([{ db_name: database, status: "provisioning" }]);

  const resumed = f.worker({ generateId: () => "must_not_be_used", loadTemplateScripts: async () => [
    { version: 1, name: "first", sql: "DEFINE TABLE interrupted_first SCHEMALESS; CREATE interrupted_first:once;" },
    { version: 2, name: "second", sql: "DEFINE TABLE interrupted_second SCHEMALESS; CREATE interrupted_second:once;" },
  ] });
  try {
    // 租约未到期时新进程不抢占，客户继续看到进行中。
    await f.waitFor("running");
    await Bun.sleep(2_500);
    expect((await f.records()).workspaces).toMatchObject([{ status: "provisioning" }]);
    // 清理任务也不能动仍在排队重试的开通。
    await f.expire();
    expect((await runProvisioningConvergence({ systemDb: db, now: new Date(Date.now() + 31 * 60_000) })).results)
      .not.toContainEqual(expect.objectContaining({ slug: f.slug }));
    await f.waitFor("succeeded");
  } finally { resumed.stop(); }
  const done = await f.records();
  expect(done.workspaces).toEqual([{ db_name: database, status: "active", provisioning_stage: "completed" }]);
  expect(done.members).toHaveLength(1);
  expect(done.claims).toEqual(interrupted.claims.map((claim) => ({ ...claim as object, state: "active" })));
  expect(done.compensations).toEqual([]);
  expect(done.databases).not.toContain("ws_must_not_be_used");
  expect(await workspace.query("SELECT VALUE record::id(id) FROM interrupted_first; SELECT VALUE record::id(id) FROM interrupted_second;")).toEqual([["once"], ["once"]]);
  expect(f.shown).not.toContain("failed");
  await f.close();
}, 60_000);

afterAll(async () => { await db.close(); child?.kill(); if (child) await child.exited; });
localTest("authoritative billing role: workspace admin/member cannot claim", async () => {
  await expect(store.claim({ subject: "workspace-admin", accountKey: "a", name: "A", slug: "trial-a", offerRevision: offer.revision, key: "forbidden" })).rejects.toMatchObject({ status: 403 });
});
localTest("新版首次授予的资格能用旧版运营语句撤销", async () => {
  await db.query(`CREATE billing_account:legacy_revoke CONTENT {
    account_key: "legacy-revoke", name: "Rollback fixture", kind: "personal", status: "active"
  };`);
  await setTrialEligibility(db, { accountKey: "legacy-revoke", enabled: true, reason: "fixture", subject: "operator" });
  await db.query(`UPSERT type::record("pro_trial_eligibility", [billing_account:legacy_revoke]) CONTENT {
    billing_account: billing_account:legacy_revoke, enabled: false, reason: "旧版撤权", approved_by: "operator"
  };`);
  expect(await db.query(`SELECT enabled, reason FROM pro_trial_eligibility
    WHERE billing_account = billing_account:legacy_revoke;`)).toEqual([[{ enabled: false, reason: "旧版撤权" }]]);
});
localTest("parallel same request produces one claim/workspace identity; changed key cannot obtain another", async () => {
  const input = { subject: "owner", accountKey: "a", name: "A", slug: "trial-a", offerRevision: offer.revision, key: "parallel" };
  const results = await Promise.all(Array.from({ length: 4 }, () => store.claim(input)));
  expect(new Set(results.map(r => r.claim.id)).size).toBe(1);
  expect(results.filter(r => r.lease !== null)).toHaveLength(1);
  const c = results[0]!.claim;
  expect(Date.parse(c.endsAt) - Date.parse(c.startedAt)).toBe(7 * 86400000);
  await expect(store.claim({ ...input, key: "another", slug: "another" })).rejects.toMatchObject({ status: 409 });
  await expect(store.claim({ ...input, name: "changed" })).rejects.toMatchObject({ status: 409 });
  const acquired = results.find(r => r.lease)!;
  await store.finish(acquired.claim, acquired.lease!, false);
  const retried = await store.claim(input);
  expect(retried.claim.startedAt).toBe(c.startedAt);
  expect(retried.lease).not.toBeNull();
  await store.finish(retried.claim, retried.lease!, true);
  expect((await store.claim(input)).claim.state).toBe("active");
  await db.query("UPDATE pro_trial_configuration:current SET enabled = false;");
  const realStore = new SurrealTrialStore(async () => db);
  expect((await realStore.claim(input)).claim.offer).toEqual(offer);
  await expect(realStore.claim({ ...input, subject: "workspace-admin" })).rejects.toMatchObject({ status: 403 });
  await db.query("UPDATE pro_trial_configuration:current SET enabled = true;");
});
localTest("stale offer and exact expiry fail without extending the original period", async () => {
  await expect(store.claim({ subject: "owner", accountKey: "a", name: "A", slug: "trial-a", key: "parallel", offerRevision: "pro_trial_revision:stale" })).rejects.toMatchObject({ status: 409 });
  await db.query("LET $end = time::now(); UPDATE pro_trial_claim SET started_at = $end - 7d, ends_at = $end WHERE slug = 'trial-a';");
  await expect(store.claim({ subject: "owner", accountKey: "a", name: "A", slug: "trial-a", key: "parallel", offerRevision: offer.revision })).rejects.toMatchObject({ status: 409 });
});

localTest("accounts isolate eligibility and revoke authority on replay", async () => {
  const independent = await store.claim({ subject: "owner", accountKey: "b", name: "B", slug: "trial-b", offerRevision: offer.revision, key: "parallel" });
  expect(independent.claim.slug).toBe("trial-b");
  await db.query("UPDATE pro_trial_eligibility SET enabled = false WHERE billing_account = billing_account:b;");
  await expect(store.claim({ subject: "owner", accountKey: "b", name: "B", slug: "trial-b", offerRevision: offer.revision, key: "parallel" })).rejects.toMatchObject({ status: 403 });
});

localTest("试用临期与 4409 用已绑定 claim 的准确日期，不用 test-kit TTL 或旧 slug", async () => {
  const startMs = Date.parse("2038-03-01T00:00:00.000Z");
  const day = 86_400_000;
  const endMs = startMs + 7 * day;
  const endsAt = new Date(endMs).toISOString();
  const claim = new StringRecordId("pro_trial_claim:" + "a".repeat(64));
  await db.query(`
    CREATE workspace:h_reminder SET db_name = "ws_h_reminder", slug = "h-reminder",
      name = "Synthetic", owner_subject = "h-owner", status = "active",
      provisioning_operation = $claimOperation, test_expires_at = $later;
    CREATE user_workspace_index:h_owner SET subject = "h-owner", workspace = workspace:h_reminder,
      db_name = "ws_h_reminder", role = "admin";
    CREATE user_workspace_index:h_member SET subject = "h-member", workspace = workspace:h_reminder,
      db_name = "ws_h_reminder", role = "participant";
    CREATE user_workspace_index:h_disabled SET subject = "h-disabled", workspace = workspace:h_reminder,
      db_name = "ws_h_reminder", role = "participant", disabled_at = $start;
    CREATE $claim SET billing_account = billing_account:a, subject = "h-owner",
      name = "Synthetic", slug = "h-reminder", request_key = "h-reminder", started_at = $start,
      ends_at = $end, offer = {}, state = "active";
    CREATE quota_subscription:h_reminder SET billing_account = billing_account:a, source = "manual",
      status = "trialing", revision = 1, trial_start = $start, trial_end = $end, correlation_id = "h-reminder";
    CREATE quota_subscription_item:h_reminder SET workspace = workspace:h_reminder, subscription = quota_subscription:h_reminder,
      plan_revision = quota_plan_revision:test, revision = 1, status = "active",
      effective_from = $start, effective_until = $end, correlation_id = "h-reminder";
  `, { claim, claimOperation: String(claim), start: new DateTime(new Date(startMs).toISOString()),
    end: new DateTime(endsAt), later: new DateTime(new Date(endMs + 30 * day).toISOString()) });

  for (const remainingMs of [7 * day, 3 * day + 1, 3 * day, day + 1, day, 1]) {
    expect(await store.reminder("h-owner", "h-reminder", endMs - remainingMs)).toEqual({ endsAt, remainingMs });
    expect(await store.reminder("h-member", "h-reminder", endMs - remainingMs)).toEqual({ endsAt, remainingMs });
  }
  for (const subject of ["another-subject", "h-disabled"]) {
    await expect(store.reminder(subject, "h-reminder", startMs)).rejects.toMatchObject({ status: 404 });
  }
  let clock = endMs - 1;
  const transcription = new HostedTranscriptionQuota("ws_h_reminder", async () => db, () => new Date(clock));
  const last = await transcription.prepareFrame(1);
  expect(last.ok).toBe(true);
  clock++;
  expect(last.ok && last.consume()).toBe(false); // permit crossing the exact deadline cannot forward PCM
  expect(await transcription.prepareFrame(1)).toEqual({ ok: false, reason: "trial-ended" });
  expect(await store.reminder("h-owner", "h-reminder", clock)).toBeNull();
  expect(await store.reminder("h-owner", "h-reminder", clock + 1)).toBeNull();

  await db.query("UPDATE quota_subscription:h_reminder SET status = 'active';");
  expect(await store.reminder("h-owner", "h-reminder", endMs - day)).toBeNull();
  const otherClaim = new StringRecordId("pro_trial_claim:" + "b".repeat(64));
  await db.query(`
    CREATE $other SET billing_account = billing_account:b, subject = "unrelated-owner",
      name = "Unrelated", slug = "h-not-this-workspace", request_key = "other-reminder",
      started_at = $start, ends_at = $end, offer = {}, state = "active";
    UPDATE quota_subscription:h_reminder SET status = "trialing";
    UPDATE workspace:h_reminder SET provisioning_operation = $otherOperation;
  `, { other: otherClaim, otherOperation: String(otherClaim), start: new DateTime(new Date(startMs).toISOString()),
    end: new DateTime(endsAt) });
  expect(await store.reminder("h-owner", "h-reminder", endMs - day)).toBeNull();
  await db.query("UPDATE workspace:h_reminder SET provisioning_operation = 'pro_trial_claim:malformed';");
  expect(await store.reminder("h-owner", "h-reminder", endMs - day)).toBeNull();
  await db.query("UPDATE workspace:h_reminder SET provisioning_operation = 'synthetic-kit';");
  expect(await store.reminder("h-owner", "h-reminder", endMs - day)).toBeNull();
  expect(await new HostedTranscriptionQuota("ws_h_reminder", async () => db, () => new Date(clock)).take(1)).toBe(true);
  await transcription.close();
}, 20_000);
