import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { StringRecordId, Surreal } from "surrealdb";
import { runInvitationConvergence } from "./invitation-convergence";
import type { ConvergenceOpsAlertInput } from "../ops-alert/convergence-alert";
import { SurrealInviteAuditStore } from "./invite-store";
import { INVITE_PROVISIONING_STALE } from "../workspaces/provisioning-conflict";

const binary = process.env.SURREAL_BINARY;
const localTest = test.skipIf(!binary);
const namespace = "main";
const database = "_system";
const migrationsUrl = new URL("../../../shared/sql/system/", import.meta.url);

let server: ReturnType<typeof Bun.spawn> | undefined;
let endpoint = "";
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
      listener.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

function systemDb() {
  if (!db) throw new Error("integration database not initialized");
  return db;
}

function store() {
  const session = async () => systemDb();
  return new SurrealInviteAuditStore(session, database);
}

beforeAll(async () => {
  if (!binary) return;
  const port = await allocatePort();
  endpoint = `ws://127.0.0.1:${port}`;
  server = Bun.spawn([
    binary, "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`,
    "--user", "root", "--pass", "root", "memory",
  ], { stdout: "ignore", stderr: "ignore" });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok) break;
    await Bun.sleep(50);
  }

  const bootstrap = new Surreal();
  await bootstrap.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" } });
  await bootstrap.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database};`);
  await bootstrap.close();

  db = new Surreal();
  await db.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
    namespace,
    database,
  });
  const migrations = (await readdir(migrationsUrl)).filter(entry => /^\d{3}-.+\.surql$/u.test(entry)).sort();
  for (const migration of migrations) await db.query(await readFile(new URL(migration, migrationsUrl), "utf8"));
});

afterAll(async () => {
  await db?.close();
  server?.kill();
  if (server) await server.exited;
});

describe("invitation convergence against local SurrealDB", () => {
  async function createProcessing(slug: string, options: {
    createdAt?: Date;
    clearLease?: boolean;
    executionUntil?: Date;
    idpUserId?: string;
    activationUrl?: string;
    status?: "processing" | "completed" | "failed";
    testKit?: boolean;
  } = {}) {
    const suffix = slug.replaceAll("-", "_");
    const recordId = `ops_invitation:${suffix}`;
    const audit = store();
    await audit.claim({
      execution: { id: `exec-${suffix}`, deadline: new Date(Date.now() + 300_000) },
      testKitCancellationToken: options.testKit ? `cancel-${suffix}` : undefined,
      recordId,
      idempotencyKey: `key-${slug}`,
      operatorSubject: "op-convergence",
      authorizedCapability: "subscription.manage",
      email: `${slug}@example.invalid`,
      displayName: slug,
      workspaceSlug: slug,
      workspaceName: slug,
      planKey: "pro",
      reason: "invitation convergence fixture",
      requestDigest: `digest-${slug}`,
    });
    const clearLease = options.clearLease ?? true;
    await systemDb().query(
      `UPDATE $id SET
        created_at = $createdAt,
        processing_since = NONE,
        execution = NONE,
        execution_until = $executionUntil,
        idp_user_id = $idpUserId,
        activation_url = $activationUrl,
        status = $status;`,
      {
        id: new StringRecordId(recordId),
        createdAt: options.createdAt ?? new Date(Date.now() - 2 * 60 * 60_000),
        executionUntil: clearLease ? undefined : options.executionUntil ?? new Date(Date.now() + 300_000),
        idpUserId: options.idpUserId,
        activationUrl: options.activationUrl,
        status: options.status ?? "processing",
      },
    );
    return recordId;
  }

  async function rawInvitation(recordId: string) {
    const [rows] = await systemDb().query<[Record<string, unknown>[]]>(
      "SELECT * FROM ops_invitation WHERE id = $id LIMIT 1;",
      { id: new StringRecordId(recordId) },
    );
    return rows[0];
  }

  localTest("陈旧无租约且无 IdP 用户证据的 processing 邀请幂等标记为可重试失败", async () => {
    const recordId = await createProcessing("invite-stale", { activationUrl: "stored-activation-url" });
    const alerts: ConvergenceOpsAlertInput[] = [];
    const first = await runInvitationConvergence({
      systemDb: systemDb(),
      alert: async input => { alerts.push(input); },
    });
    expect(first).toMatchObject({ candidates: 1, markedFailed: 1, skipped: 0, failed: 0 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      converger: "ops-invitation",
      items: [{ slug: "invite-stale", stage: "invite_processing", result: "marked_failed" }],
    });
    expect(alerts[0]?.items[0]?.createdAt).toEqual(expect.any(String));
    expect(JSON.stringify(alerts[0])).not.toMatch(/example\.invalid|stored-activation-url|SECRET|token|password/iu);

    const row = await rawInvitation(recordId);
    expect(row).toMatchObject({
      status: "failed",
      error_code: INVITE_PROVISIONING_STALE,
      workspace_slug: "invite-stale",
      email: "invite-stale@example.invalid",
      request_digest: "digest-invite-stale",
      activation_url: "stored-activation-url",
    });
    expect(row?.completed_at).toBeDefined();
    expect(row?.idp_user_id).toBeUndefined();

    const second = await runInvitationConvergence({
      systemDb: systemDb(),
      alert: async input => { alerts.push(input); },
    });
    expect(second).toMatchObject({ candidates: 0, markedFailed: 0, skipped: 0, failed: 0 });
    expect(alerts).toHaveLength(1);
    expect((await rawInvitation(recordId))?.completed_at).toEqual(row?.completed_at);

    const resumed = await store().resumeConflict(recordId, "op-convergence", {
      id: "resume-execution",
      deadline: new Date(Date.now() + 300_000),
    });
    expect(resumed).not.toBeNull();
    expect(await rawInvitation(recordId)).toMatchObject({
      status: "processing",
      execution: "resume-execution",
    });
    expect((await rawInvitation(recordId))?.error_code).toBeUndefined();
  }, 20_000);

  localTest("有效租约、IdP 用户证据、近期行、完成行和 test-kit 行都不收敛", async () => {
    const leased = await createProcessing("invite-leased", { clearLease: false });
    const withIdp = await createProcessing("invite-with-idp", { idpUserId: "user-existing" });
    const recent = await createProcessing("invite-recent", { createdAt: new Date(Date.now() - 5 * 60_000) });
    const completed = await createProcessing("invite-completed", { status: "completed" });
    const testKit = await createProcessing("invite-testkit", { testKit: true });

    const summary = await runInvitationConvergence({ systemDb: systemDb() });
    expect(summary).toMatchObject({ candidates: 0, markedFailed: 0, skipped: 0, failed: 0 });
    for (const recordId of [leased, withIdp, recent, completed, testKit]) {
      expect((await rawInvitation(recordId))?.status).toBe(recordId === completed ? "completed" : "processing");
    }
  }, 20_000);

  localTest("过期租约但无 IdP 用户证据的 processing 邀请也会收敛", async () => {
    const recordId = await createProcessing("invite-expired-lease", {
      clearLease: false,
      executionUntil: new Date(Date.now() - 1_000),
    });
    const summary = await runInvitationConvergence({
      systemDb: systemDb(),
      alert: async () => { throw new Error("alert backend unavailable"); },
    });
    expect(summary).toMatchObject({ candidates: 1, markedFailed: 1, skipped: 0, failed: 0 });
    expect(await rawInvitation(recordId)).toMatchObject({ status: "failed", error_code: INVITE_PROVISIONING_STALE });
  }, 20_000);

  localTest("并发重入扫描只有一个执行者标记失败，另一个安全退出", async () => {
    const recordId = await createProcessing("invite-reentrant");
    const [first, second] = await Promise.all([
      runInvitationConvergence({ systemDb: systemDb() }),
      runInvitationConvergence({ systemDb: systemDb() }),
    ]);
    expect(first.markedFailed + second.markedFailed).toBe(1);
    expect(first.failed + second.failed).toBe(0);
    expect(await rawInvitation(recordId)).toMatchObject({ status: "failed", error_code: INVITE_PROVISIONING_STALE });
  }, 20_000);
});
