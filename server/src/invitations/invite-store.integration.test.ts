import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringRecordId, Surreal } from "surrealdb";

import { SurrealInviteAuditStore, type InviteOutcome } from "./invite-store";
import { AiAllowanceService } from "../ai-allowance/service";

const RUN_INTEGRATION = process.env.RUN_LOCAL_SURREALDB_INVITE_STORE_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const namespace = "main";
const database = "_system";
const migrationsUrl = new URL("../../../shared/sql/system/", import.meta.url);

let endpoint = "";
let workingDirectory = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let db: Surreal | undefined;

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") {
        listener.close();
        reject(new Error("failed to allocate SurrealDB port"));
        return;
      }
      listener.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function waitUntilReady(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = Bun.spawn(
      [surrealBinary, "is-ready", "--endpoint", endpoint],
      { stdout: "ignore", stderr: "ignore" },
    );
    if ((await probe.exited) === 0) return;
    await Bun.sleep(100);
  }
  throw new Error("local SurrealDB did not become ready");
}

function store() {
  if (!db) throw new Error("integration database not initialized");
  const session = async () => db!;
  return new SurrealInviteAuditStore(session, database);
}

function outcome(bucket: string | null): InviteOutcome {
  return {
    idpUserId: "user-1",
    idpUserStatus: "invited",
    userOutcome: "created",
    workspaceDb: "ws_invite0001",
    workspaceOutcome: "created",
    productRevision: "product_plan_revision:1",
    contentAssigned: true,
    aiAllowance: {
      kind: "invite",
      amount: 500,
      periodKey: "invite:key",
      expiresAt: "2099-01-01T00:00:00.000Z",
      bucket,
    },
    deliveryChannel: "activation_url",
    activationUrlIssued: true,
  };
}

describe("SurrealInviteAuditStore.complete against local SurrealDB", () => {
  beforeAll(async () => {
    if (!RUN_INTEGRATION) return;
    workingDirectory = await mkdtemp(join(tmpdir(), "surreal-ck-invite-store-"));
    const port = await allocatePort();
    endpoint = `ws://127.0.0.1:${port}`;
    server = Bun.spawn([
      surrealBinary,
      "start",
      "--no-banner",
      "--log",
      "none",
      "--bind",
      `127.0.0.1:${port}`,
      "--user",
      "root",
      "--pass",
      "root",
      `rocksdb:${join(workingDirectory, "data")}`,
    ], {
      cwd: workingDirectory,
      stdout: "ignore",
      stderr: "pipe",
    });
    await waitUntilReady();

    const bootstrap = new Surreal();
    await bootstrap.connect(`${endpoint}/rpc`, {
      authentication: { username: "root", password: "root" },
    });
    await bootstrap.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`);
    await bootstrap.use({ namespace });
    await bootstrap.query(`DEFINE DATABASE IF NOT EXISTS ${database};`);
    await bootstrap.close();

    db = new Surreal();
    await db.connect(`${endpoint}/rpc`, {
      authentication: { username: "root", password: "root" },
      namespace,
      database,
    });
    const migrations = (await readdir(migrationsUrl))
      .filter((entry) => /^\d{3}-.+\.surql$/u.test(entry))
      .sort();
    for (const migration of migrations) {
      await db.query(await readFile(new URL(migration, migrationsUrl), "utf8"));
    }
  });

  afterAll(async () => {
    await db?.close();
    server?.kill();
    if (server) await server.exited;
    if (workingDirectory) {
      await rm(workingDirectory, { force: true, recursive: true });
    }
  });

  localTest("writes ai_allowance.bucket as NONE when the grant has no bucket, and as a string when it does", async () => {
    const audit = store();
    const noneKey = "invite-bucket-none";
    const presentKey = "invite-bucket-present";
    const noneId = "ops_invitation:bucket_none";
    const presentId = "ops_invitation:bucket_present";
    const execution = { id: "test-execution", deadline: new Date(Date.now() + 60_000) };

    expect(await audit.claim({
      execution,
      recordId: noneId,
      idempotencyKey: noneKey,
      operatorSubject: "op",
      authorizedCapability: "invitation.create",
      email: "none@example.invalid",
      displayName: "None",
      workspaceSlug: "invite-none",
      workspaceName: "Invite none",
      planKey: "pro",
      reason: "bucket none fixture",
      requestDigest: "digest-none",
    })).toEqual({ kind: "claimed" });
    await audit.complete(noneId, outcome(null), execution);

    expect(await audit.claim({
      execution,
      recordId: presentId,
      idempotencyKey: presentKey,
      operatorSubject: "op",
      authorizedCapability: "invitation.create",
      email: "present@example.invalid",
      displayName: "Present",
      workspaceSlug: "invite-present",
      workspaceName: "Invite present",
      planKey: "pro",
      reason: "bucket present fixture",
      requestDigest: "digest-present",
    })).toEqual({ kind: "claimed" });
    await audit.complete(presentId, outcome("ai_allowance_bucket:1"), execution);

    const noneRow = await audit.byKey(noneKey);
    const presentRow = await audit.byKey(presentKey);
    expect(noneRow?.status).toBe("completed");
    expect(noneRow?.outcome?.aiAllowance.bucket).toBeNull();
    expect(presentRow?.status).toBe("completed");
    expect(presentRow?.outcome?.aiAllowance.bucket).toBe("ai_allowance_bucket:1");

    const raw = await db!.query<Array<Array<Record<string, unknown>>>>(
      "SELECT ai_allowance.bucket AS bucket FROM ops_invitation WHERE idempotency_key IN $keys;",
      { keys: [noneKey, presentKey] },
    );
    const buckets = (raw[0] ?? []).map((row) => row.bucket);
    expect(buckets).toContain("ai_allowance_bucket:1");
    expect(buckets.some((value) => value === undefined || value === null)).toBe(true);
  }, 30_000);

  localTest("trialReady outcome：无工作区/额度写为 NONE 而非 NULL，行可完成且可解析", async () => {
    // 回归：JS null 绑定进 SurrealQL 是 NULL（≠ NONE），trialReady 路径曾因此在生产
    // 写失败——option<> 字段不接受 NULL，$aiKind = NONE 判空也被绕过。
    const audit = store();
    const recordId = "ops_invitation:trial_ready";
    const key = "invite-trial-ready";
    const execution = { id: "test-execution", deadline: new Date(Date.now() + 60_000) };
    expect(await audit.claim({
      execution,
      recordId,
      idempotencyKey: key,
      operatorSubject: "op",
      authorizedCapability: "invitation.create",
      email: "trialready@example.invalid",
      displayName: "TrialReady",
      workspaceSlug: "invite-trialready",
      workspaceName: "Invite trialready",
      planKey: "trial",
      reason: "trialReady fixture",
      requestDigest: "digest-trialready",
    })).toEqual({ kind: "claimed" });
    const trialOutcome: InviteOutcome = {
      idpUserId: "user-tr",
      idpUserStatus: "invited",
      userOutcome: "created",
      trialReady: true,
      aiAllowance: null,
      deliveryChannel: "activation_url",
      activationUrlIssued: true,
    };
    await audit.complete(recordId, trialOutcome, execution);
    const row = await audit.byKey(key);
    expect(row?.status).toBe("completed");
    expect(row?.outcome?.trialReady).toBe(true);
    expect(row?.outcome?.aiAllowance).toBeNull();
    expect(row?.outcome?.workspaceDb).toBeUndefined();
    const raw = await db!.query<Array<Array<Record<string, unknown>>>>(
      "SELECT workspace_db, product_revision, ai_allowance FROM ops_invitation WHERE idempotency_key = $key;",
      { key },
    );
    const fields = (raw[0] ?? [])[0] ?? {};
    expect(fields.workspace_db).toBeUndefined();
    expect(fields.product_revision).toBeUndefined();
    expect(fields.ai_allowance).toBeUndefined();
  }, 30_000);

  localTest("邀请未到截止时间不可接管，交接后旧代次不能回写", async () => {
    const audit = store();
    const recordId = "ops_invitation:handoff";
    const id = new StringRecordId(recordId);
    const first = { id: "first", deadline: new Date(Date.now() + 59_000) };
    const next = { id: "next", deadline: new Date(Date.now() + 300_000) };
    await audit.claim({ recordId, execution: first, idempotencyKey: "handoff", operatorSubject: "op",
      authorizedCapability: "subscription.manage", email: "handoff@example.invalid", displayName: "Handoff",
      workspaceSlug: "handoff", workspaceName: "Handoff", planKey: "pro", reason: "test", requestDigest: "digest" });
    await db!.query("UPDATE $id SET processing_since = time::now() - 241s;", { id });
    expect(await audit.renewExecution(recordId, { ...first, id: "wrong-owner" }, new AbortController().signal)).toBe(false);
    await db!.query("UPDATE $id SET execution_until = time::now() + 1s;", { id });
    expect(await audit.renewExecution(recordId, first, new AbortController().signal)).toBe(true);
    expect(Date.parse((await audit.byKey("handoff"))!.executionUntil!) - Date.now()).toBeGreaterThan(30_000);
    expect(await audit.markProcessing(recordId, new Date(Date.now() - 240_000), next)).toBeNull();
    await db!.query("UPDATE $id SET execution_until = time::now() - 1s;", { id });
    expect(await audit.renewExecution(recordId, first, new AbortController().signal)).toBe(false);
    expect(await audit.markProcessing(recordId, new Date(Date.now() - 300_000), next)).not.toBeNull();
    await audit.fail(recordId, "invite-provisioning-workspace-provisioning-conflict", "old failure", first);
    await audit.saveActivationUrl(recordId, "old", "old-user", first);
    await expect(audit.complete(recordId, outcome("old"), first)).rejects.toThrow("invite-execution-fence-lost");
    expect(await audit.byKey("handoff")).toMatchObject({ status: "processing", errorCode: null });
    expect(await audit.storedActivationUrl(recordId)).toBeNull();
    await audit.complete(recordId, outcome("new"), next);
    expect((await audit.byKey("handoff"))?.outcome?.aiAllowance.bucket).toBe("new");
  });

  localTest("同邀请额度的迟到提交和续跑共享一个桶和一条流水", async () => {
    await db!.query("DEFINE DATABASE invite_grant_fixture;");
    const workspace = new Surreal();
    await workspace.connect(`${endpoint}/rpc`, {
      authentication: { username: "root", password: "root" }, namespace, database: "invite_grant_fixture",
    });
    try {
      await workspace.query(await readFile(new URL("../../../shared/sql/workspace-template/035-ai-allowance.surql", import.meta.url), "utf8"));
      const dispatched = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const service = new AiAllowanceService({ workspaceSession: async () => workspace, systemSession: async () => db! });
      const old = new AiAllowanceService({ workspaceSession: async () => ({ async query(sql, vars) {
        dispatched.resolve();
        await release.promise;
        return workspace.query(sql, vars);
      } }), systemSession: async () => db! });
      const input = { db: "invite_grant_fixture", amount: 500, kind: "compensation" as const, label: "fixture",
        source: "ops-invite", idempotent: true, periodKey: "invite:late", effectiveFrom: new Date(),
        expiresAt: new Date(Date.now() + 60_000), operatorSubject: "op" };
      const deferred = old.grant(input);
      await dispatched.promise;
      const current = await service.grant(input).finally(release.resolve);
      expect(await deferred).toEqual(current);
      const concurrent = { ...input, periodKey: "invite:concurrent" };
      const claims = await Promise.all(Array.from({ length: 4 }, () => service.grant(concurrent)));
      expect(claims.every(({ bucket }) => String(bucket) === String(claims[0]?.bucket))).toBe(true);
      const [buckets, ledger] = await workspace.query<[unknown[], unknown[]]>(
        "SELECT total FROM ai_allowance_bucket; SELECT amount FROM ai_ledger_entry WHERE kind = 'grant';");
      expect(buckets).toEqual([{ total: 500 }, { total: 500 }]);
      expect(ledger).toEqual([{ amount: 500 }, { amount: 500 }]);
    } finally { await workspace.close(); }
  });
});
