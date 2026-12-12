import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Surreal } from "surrealdb";

/**
 * 生产阶段 A 的核心门禁：同一公司 fork、同一渲染器能力串（含 --deny-guests）下，
 * origin 必须能从空库完成 production 模式冷启动。该用例覆盖普通浏览器 QA 覆盖不到的
 * root 冷启动链、发布桥接、内容 publisher/projection、会议网关、交付控制面与备份连接。
 *
 * 数据库实例由 scripts/ci/tikv-drain-fixture.sh 以 DENY_GUESTS_COLDSTART=1 启动；
 * 不在普通单测 shards 中运行，避免每个 shard 重复执行完整迁移。
 */
const RUN_INTEGRATION = process.env.RUN_LOCAL_SURREALDB_DENY_GUESTS_COLDSTART_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const httpEndpoint = (process.env.SURREAL_DENY_GUESTS_HTTP
  ?? process.env.SURREAL_PROVISIONING_TIKV_HTTP
  ?? "http://127.0.0.1:18123").replace(/\/+$/u, "");
const rootUser = process.env.SURREAL_DENY_GUESTS_ROOT_USER ?? "root";
const rootPass = process.env.SURREAL_DENY_GUESTS_ROOT_PASS ?? "root";
const namespace = "main";

function websocketEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/rpc";
  url.search = "";
  url.hash = "";
  return url.toString();
}

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => resolve());
  });
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("cannot allocate loopback port");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return address.port;
}

function configureEnv(port: number): void {
  process.env.NODE_ENV = "production";
  process.env.HOST = "127.0.0.1";
  process.env.PORT = String(port);
  process.env.SURREAL_URL = websocketEndpoint(httpEndpoint);
  process.env.SURREAL_NS = namespace;
  process.env.SURREAL_ROOT_USER = rootUser;
  process.env.SURREAL_ROOT_PASS = rootPass;
  process.env.OIDC_ISSUER = "http://127.0.0.1:9/issuer";
  process.env.OIDC_JWKS_URL = "http://127.0.0.1:9/jwks";
  process.env.OIDC_AUDIENCE = "surreal-ck-deny-guests-test";
  process.env.OIDC_UPSTREAM_TIMEOUT_MS = "1000";
  process.env.IDP_HOOK_SECRET = "deny-guests-hook-secret";
  process.env.CONTENT_PUBLISHER_SECRET = "deny-guests-content-publisher-secret-32";
  process.env.SERVER_BACKGROUND_WORKERS = "on";
  process.env.SURREAL_MAINTENANCE_FENCE_FILE = join(tmpdir(), "sck-deny-guests-no-maintenance-fence");
  process.env.PADDLE_ENVIRONMENT = "sandbox";
  process.env.PADDLE_API_KEY = "pdl_sdbx_apikey_deny_guests_test";
  process.env.PADDLE_WEBHOOK_SECRET = "deny-guests-paddle-webhook-secret";
  process.env.DELIVERY_UPLOAD_URL = "https://delivery.example.test/upload";
  process.env.DELIVERY_CONTROL_TOKEN_SHA256 = createHash("sha256")
    .update(DELIVERY_CONTROL_TOKEN).digest("hex");
  process.env.MEETING_ROSTER_PEPPER = "deny-guests-meeting-roster-pepper-32";
  process.env.PLATFORM_SECRET_KEY = "0".repeat(64);
}

const DELIVERY_CONTROL_TOKEN = "deny-guests-delivery-control-token-32chars";
const progressFile = process.env.DENY_GUESTS_PROGRESS_FILE;

function progress(step: string): void {
  if (!progressFile) return;
  appendFileSync(progressFile, `${new Date().toISOString()} ${step}\n`);
}

async function assertHealth(port: number): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/api/health`);
  expect(response.status).toBe(200);
  const body = await response.json() as { surrealdb?: string };
  expect(body.surrealdb).toBe("up");
}

async function expectRpcRejected(promise: Promise<unknown>, label: string): Promise<void> {
  try {
    await promise;
  } catch (cause) {
    expect(String(cause instanceof Error ? cause.message : cause)).toMatch(/not allowed/iu);
    return;
  }
  throw new Error(`${label} unexpectedly succeeded without authentication`);
}

async function assertGuestRejected(): Promise<void> {
  const guest = new Surreal();
  try {
    await guest.connect(websocketEndpoint(httpEndpoint), { reconnect: false });
    await expectRpcRejected(guest.use({ namespace, database: "_system" }), "guest use");
    await expectRpcRejected(guest.query("RETURN 1;"), "guest query");
  } finally {
    await guest.close().catch(() => undefined);
  }
}

async function runBackupProbe(workdir: string): Promise<{ namespaces: number; databases: number }> {
  const bundle = join(workdir, "bundle");
  const probe = join(workdir, "backup-probe.py");
  const backupWindow = join(import.meta.dir, "../../scripts/deploy/backup-window/sck_backup_window.py");
  const transferScript = join(import.meta.dir, "../../scripts/deploy/surrealdb-tikv-transfer.py");
  await writeFile(probe, `import importlib.util
import json
import pathlib
import sys

endpoint, bundle, backup_window_path, transfer_path = sys.argv[1:5]
auth = (sys.argv[5], sys.argv[6])

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

bw = load("sck_backup_window", backup_window_path)
transfer = load("surrealdb_tikv_transfer", transfer_path)
bw.ensure_canary_store(endpoint, auth)
token = bw.quiesce_writes(endpoint, auth, 5, 30)
try:
    probe = bw.probe_write(endpoint, auth)
    if probe != "refused":
        raise RuntimeError(f"写静止屏障 canary 未拒绝：{probe}")
    result = transfer.export_bundle(endpoint, auth, pathlib.Path(bundle))
finally:
    bw.unquiesce_writes(endpoint, auth)
print(json.dumps({"token": token, **result}, sort_keys=True))
`, { mode: 0o600 });
  const child = Bun.spawn([
    "python3", "-B", probe, httpEndpoint, bundle, backupWindow, transferScript, rootUser, rootPass,
  ], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`backup probe failed (${code}): ${stderr || stdout}`);
  const line = stdout.trim().split("\n").at(-1);
  if (!line) throw new Error("backup probe produced no receipt");
  return JSON.parse(line) as { namespaces: number; databases: number };
}

localTest("--deny-guests 下 origin 冷启动、桥接、会议网关、交付控制面与备份连接全部通过", async () => {
  progress("guest-negative:start");
  await assertGuestRejected();
  progress("guest-negative:done");
  const port = await freePort();
  configureEnv(port);

  const startup = await import("./startup");
  const rootConnection = await import("./db/root-connection");
  const publisher = await import("./content/publisher-session");
  const projection = await import("./content/reader-session");
  const migrationRunner = await import("./db/migration-runner");
  const rosterGateway = await import("./meeting/roster-gateway");
  const meetingV2Store = await import("./routes/meeting-v2-store");
  const workspaceWriteAccess = await import("./workspaces/workspace-write-access");
  const template = await import("@surreal-ck/shared/workspace-template");

  let running: Awaited<ReturnType<typeof startup.startServer>> | undefined;
  let migration: Awaited<ReturnType<typeof migrationRunner.migrateAllWorkspaces>> | undefined;
  const database = `ws_dg_${randomBytes(5).toString("hex")}`;
  try {
    progress("full-start:start");
    running = await startup.startServer({
      port,
      // 外部 SaaS 对账不是数据库冷启动面；用 no-op 避免 CI 对第三方 egress 的噪声和偶发延迟。
      startPaddleReconciliation: () => undefined,
      startPaddleBillingCountry: () => undefined,
      // 在 boot 的 workspace-migrations 步骤内登记夹具工作区：与生产开通 saga 一样
      // 先迁移再激活。员工 reconcile 不替换，监听后的后台连接面按生产形态启动。
      migrateAllWorkspaces: async () => {
        const system = await rootConnection.getRootDatabaseSession("_system");
        await system.query(`DEFINE DATABASE IF NOT EXISTS ${database};`);
        await system.query(
          `INSERT INTO workspace {
            db_name: $database,
            owner_subject: "deny-guests-qa",
            slug: $database,
            name: "deny guests cold start",
            status: "active",
            quota_migration_state: "native_verified",
            legacy_cleanup_after: time::now()
          } ON DUPLICATE KEY UPDATE
            status = "active",
            quota_migration_state = "native_verified",
            legacy_cleanup_after = time::now();`,
          { database },
        );
        progress("workspace-migration:start");
        migration = await migrationRunner.migrateAllWorkspaces();
        progress("workspace-migration:done");
        return migration;
      },
    });
    progress("full-start:done");
    await assertHealth(port);
    progress("full-health:done");

    expect(await publisher.contentPublisherQuery.query("RETURN session::ac();"))
      .toEqual(["content_publisher"]);
    expect(await (await projection.getContentProjectionSession()).query("RETURN session::ac();"))
      .toEqual(["content_projection_sync"]);

    if (!migration) throw new Error("workspace-migrations boot step did not return a migration result");
    const scripts = await template.loadTemplateScripts({ oidcJwksUrl: process.env.OIDC_JWKS_URL! });
    const latestVersion = Math.max(...scripts.map((script) => script.version));
    const outcome = migration.migrated.find((item) => item.dbName === database);
    expect(outcome?.blockedVersion).toBeUndefined();
    expect(outcome?.toVersion).toBe(latestVersion);
    await workspaceWriteAccess.assertWorkspaceWritable(database);
    progress("workspace-write-state:done");

    progress("roster:start");
    const roster = await rosterGateway.getRosterMeetingSession(database);
    progress("roster:session-done");
    expect(await roster.query("RETURN [session::ac(), $auth = roster_meeting_gateway:origin];"))
      .toEqual([["roster_meeting_gateway", true]]);
    const meetingStore = new meetingV2Store.SurrealMeetingStore(process.env.PLATFORM_SECRET_KEY!);
    try {
      expect(await meetingStore.write(database, "deny-guests-meeting", null, {
        host: "deny-guests-qa",
        expires: Date.now() + 60_000,
        ended: false,
        version: 0,
        locked: false,
        invite: null,
        members: [],
        invitees: [],
        guests: {},
        signals: {},
      })).toBe(true);
    } finally {
      meetingStore.close();
    }
    progress("meeting-v2-write:done");

    progress("delivery:start");
    const delivery = await fetch(`http://127.0.0.1:${port}/internal/delivery/activity`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${DELIVERY_CONTROL_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(delivery.status).toBe(200);
    expect(await delivery.json()).toEqual({ active: false });
    progress("delivery:done");
  } catch (cause) {
    if (!running) await rootConnection.closeRootConnection().catch(() => undefined);
    throw cause;
  } finally {
    if (running) {
      progress("full-shutdown:start");
      await running.shutdown("test");
      progress("full-shutdown:done");
    }
  }

  const bridgePort = await freePort();
  progress("bridge-start:start");
  const bridge = await startup.startServer({ port: bridgePort, backgroundWorkers: false });
  progress("bridge-start:done");
  try {
    await assertHealth(bridgePort);
    progress("bridge-health:done");
  } finally {
    progress("bridge-shutdown:start");
    await bridge.shutdown("test");
    progress("bridge-shutdown:done");
  }

  const workdir = await mkdtemp(join(tmpdir(), "sck-deny-guests-backup-"));
  try {
    await chmod(workdir, 0o700);
    progress("backup:start");
    const receipt = await runBackupProbe(workdir);
    progress("backup:done");
    expect(receipt.namespaces).toBeGreaterThanOrEqual(2);
    expect(receipt.databases).toBeGreaterThanOrEqual(4);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}, 300_000);
