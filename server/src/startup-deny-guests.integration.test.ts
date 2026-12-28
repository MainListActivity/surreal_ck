import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  const transferScript = join(import.meta.dir, "../../scripts/deploy/surrealdb-tikv-transfer.py");
  await writeFile(probe, `import importlib.util
import json
import pathlib
import sys

endpoint, bundle, transfer_path = sys.argv[1:4]
auth = (sys.argv[4], sys.argv[5])

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

transfer = load("surrealdb_tikv_transfer", transfer_path)
# 方案 C：备份导出无屏障——逐库单事务一致快照，探针按生产真实形态直跑。
result = transfer.export_bundle(endpoint, auth, pathlib.Path(bundle))
print(json.dumps(result, sort_keys=True))
`, { mode: 0o600 });
  const child = Bun.spawn([
    "python3", "-B", probe, httpEndpoint, bundle, transferScript, rootUser, rootPass,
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
    // 方案 C：环境本就一个命名空间（main）——历史上 >= 2 的断言能过，
    // 是因为旧探针的 canary 围栏脚手架会 DEFINE 第二个命名空间；方案 C 无 canary。
    expect(receipt.namespaces).toBeGreaterThanOrEqual(1);
    expect(receipt.databases).toBeGreaterThanOrEqual(4);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}, 300_000);

// Independent processes are required here: startServer's module-level readiness
// and root sessions model one origin, not multiple services in one Bun process.
localTest("independent origins wait for one cold migration and preserve same-port handover readiness", async () => {
  expect(new URL(httpEndpoint).hostname).toBe("127.0.0.1");
  const ns = `startup_dual_${randomBytes(5).toString("hex")}`;
  const workdir = await mkdtemp(join(tmpdir(), "sck-startup-dual-"));
  const releaseFile = join(workdir, "continue");
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  expect(new Set(ports).size).toBe(3);
  configureEnv(ports[0]!);
  const children: Array<ReturnType<typeof startOrigin>> = [];
  const root = new Surreal();
  const safeSummary = (output: string) => ({
    waited: output.includes("Waiting for another instance to migrate"),
    listening: output.includes("[server] listening"),
    systemMigrated: output.includes("[system-schema] applied migration"),
    diagnostic: /Startup migration waiting failed \([a-z-]+\)/u.exec(output)?.[0],
    lastBootStep: [...output.matchAll(/step: "([a-z-]+)"/gu)].at(-1)?.[1],
  });
  function startOrigin(port: number, pause = false) {
    const env = { ...process.env, PORT: String(port), SURREAL_NS: ns,
      SERVER_BACKGROUND_WORKERS: "off", MEETING_SFU_STATE_READONLY: "1",
      SYSTEM_ADMIN_SUBJECTS: "synthetic-bootstrap-admin", PLATFORM_OPERATOR_SUBJECTS: "synthetic-bootstrap-operator",
      PLATFORM_OPERATOR_CAPABILITIES: "content.read", PLATFORM_OPERATOR_TEST_MANAGERS: "", PLATFORM_OPERATOR_TEST_AGENTS: "",
      SYNTHETIC_MIGRATION_RELEASE_FILE: pause ? releaseFile : "" };
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { startServer } from "./src/startup";
      import { ensureSystemSchema } from "./src/db/system-schema";
      import { installShutdown } from "./src/process-shutdown";
      const file = process.env.SYNTHETIC_MIGRATION_RELEASE_FILE;
      const running = await startServer({
        ...(file ? { ensureSystemSchema: async (options) => {
          const result = await ensureSystemSchema(undefined, options);
          console.info("synthetic migration pause ready");
          const deadline = performance.now() + 45_000;
          while (!await Bun.file(file).exists()) {
            if (performance.now() >= deadline) throw new Error("synthetic continuation timed out");
            await Bun.sleep(100);
          }
          return result;
        } } : {}),
      });
      installShutdown(running.shutdown);
    `], { cwd: fileURLToPath(new URL("../", import.meta.url)), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const captured = { stdout: "", stderr: "" };
    async function consume(stream: ReadableStream<Uint8Array>, key: "stdout" | "stderr") {
      const decoder = new TextDecoder();
      for await (const bytes of stream) captured[key] += decoder.decode(bytes, { stream: true });
      captured[key] += decoder.decode();
    }
    const drained = Promise.all([consume(child.stdout, "stdout"), consume(child.stderr, "stderr")]);
    let stopped = false;
    const handle = { child, port, output: () => captured.stdout + "\n" + captured.stderr, async stop() {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null) child.kill("SIGTERM");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([child.exited, new Promise<void>(resolve => { timer = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL"); resolve();
        }, 10_000); })]);
      } finally { clearTimeout(timer); }
      await child.exited;
      await drained;
      // A local opt-in receipt is confined to this disposable synthetic test;
      // no child output containing configuration values goes to public CI logs.
      if (progressFile) await writeFile(`${progressFile}.child-${child.pid}.log`, captured.stdout + "\n" + captured.stderr, { mode: 0o600 });
    } };
    children.push(handle);
    return handle;
  }
  const checkAlive = (origin: ReturnType<typeof startOrigin>) => {
    if (origin.child.exitCode !== null) throw new Error(`synthetic origin exited ${origin.child.exitCode}: ${JSON.stringify(safeSummary(origin.output()))}`);
  };
  const getHealth = (port: number) => fetch(`http://127.0.0.1:${port}/api/health`, {
    headers: { connection: "close" }, signal: AbortSignal.timeout(5000),
  });
  async function healthyOrigin(origin: ReturnType<typeof startOrigin>, timeout = 180_000) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      checkAlive(origin);
      const response = await getHealth(origin.port).catch(() => undefined);
      if (response) {
        const body = await response.json() as { surrealdb?: string };
        if (response.status === 200 && body.surrealdb === "up" && response.headers.get("x-origin-pid") === String(origin.child.pid)) return;
      }
      await Bun.sleep(250);
    }
    throw new Error(`synthetic origin not healthy: ${JSON.stringify(safeSummary(origin.output()))}`);
  }
  async function waitForLog(origin: ReturnType<typeof startOrigin>, line: string, timeout = 35_000) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      checkAlive(origin);
      if (origin.output().includes(line)) return;
      await Bun.sleep(100);
    }
    throw new Error(`synthetic origin did not reach expected step: ${JSON.stringify(safeSummary(origin.output()))}`);
  }
  try {
    await root.connect(websocketEndpoint(httpEndpoint));
    await root.signin({ username: rootUser, password: rootPass });
    // A new, empty namespace is an isolated first installation; no existing
    // namespace is reused and the normal origin still executes all migrations.
    await root.use({ namespace: ns, database: "_system" });
    const A = startOrigin(ports[0]!);
    const B = startOrigin(ports[1]!);
    const observeUntil = performance.now() + 60_000;
    let waiting: typeof A | undefined;
    while (performance.now() < observeUntil && !waiting) {
      checkAlive(A); checkAlive(B);
      waiting = [A, B].find(origin => safeSummary(origin.output()).waited);
      if (!waiting) await Bun.sleep(100);
    }
    expect(waiting).toBeDefined();
    // The existing earlier database-unreachable path may already have bound a
    // listener. Neither path may report readiness while migration is pending.
    const early = await getHealth(waiting!.port).catch(() => undefined);
    if (early) { expect(early.status).toBe(503); expect((await early.json()).status).toBe("starting"); }
    await Promise.all([healthyOrigin(A, 225_000), healthyOrigin(B, 225_000)]);
    const summaries = [A, B].map(origin => safeSummary(origin.output()));
    expect(summaries.filter(s => s.systemMigrated)).toHaveLength(1);
    expect(summaries.filter(s => s.waited)).toHaveLength(1);
    const [lease] = await root.query("SELECT owner FROM _system_startup_lease:current;");
    expect(lease).toEqual([]);
    const [stored] = await root.query("SELECT VALUE version FROM _system_schema_version:current;");
    const { readdir } = await import("node:fs/promises");
    const count = (await readdir(new URL("../../shared/sql/system/", import.meta.url))).filter(file => /^\d{3}-.+\.surql$/u.test(file)).length;
    expect(stored).toEqual([count]);
    console.info("[startup-dual] both cold origins healthy", { systemVersion: count, executors: 1, contenders: 1 });
    await B.stop();

    // A remains healthy. A separate normal boot holds the startup lease at a
    // committed state; the next bridge must wait, not join A's reusePort group
    // or answer as healthy before its own readiness checks finish.
    const owner = startOrigin(ports[2]!, true);
    await waitForLog(owner, "synthetic migration pause ready");
    const bridge = startOrigin(A.port);
    await waitForLog(bridge, "Waiting for another instance to migrate");
    expect(bridge.output()).not.toContain("[server] listening");
    for (let i = 0; i < 10; i++) {
      const response = await getHealth(A.port);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-origin-pid")).toBe(String(A.child.pid));
      expect((await response.json()).surrealdb).toBe("up");
    }
    await writeFile(releaseFile, "continue");
    await healthyOrigin(owner);
    await healthyOrigin(bridge);
    const seen = new Set<string>();
    for (let i = 0; i < 80 && seen.size < 2; i++) {
      const response = await getHealth(A.port);
      expect(response.status).toBe(200);
      expect((await response.json()).surrealdb).toBe("up");
      const pid = response.headers.get("x-origin-pid");
      expect([String(A.child.pid), String(bridge.child.pid)]).toContain(pid);
      if (pid) seen.add(pid);
    }
    expect(seen).toEqual(new Set([String(A.child.pid), String(bridge.child.pid)]));
    console.info("[startup-dual] same-port handover remained healthy", { origins: seen.size });
  } finally {
    await writeFile(releaseFile, "continue").catch(() => undefined);
    await Promise.all(children.map(child => child.stop()));
    await root.close().catch(() => undefined);
    await rm(workdir, { recursive: true, force: true });
  }
}, 300_000);
