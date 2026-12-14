import { expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 启动期 db 退避等待的真库门禁：
 * 1. 先起 origin、后起 db——进程不退出、不崩溃循环，/health 等待期如实 503
 *   （starting/db-unreachable），其余 API 503 + Retry-After；db 就绪后同一进程
 *   完成启动并转 200（自愈，无任何重启）。
 * 2. db 可达但能力不兼容（契约版本错误）——进程硬失败退出，不被退避吞掉。
 *
 * fork 以 rocksdb 后端单进程运行（production 认证后端之一），不需要 TiKV 集群；
 * 启动等待语义与后端选型无关。FORK_BINARY 必须指向生产 receipt 的 fork 二进制。
 */
const RUN_INTEGRATION = process.env.RUN_LOCAL_STARTUP_DB_WAIT_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const FORK_BINARY = process.env.FORK_BINARY ?? "/tmp/surreal-fork";
const SQL_PORT_OFFSET = 18200;

function websocketEndpoint(port: number): string {
  return `ws://127.0.0.1:${port}/rpc`;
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

function forkCapabilityArgs(): string[] {
  const repoRoot = join(import.meta.dir, "../..");
  const out = execSync(
    `python3 -c "import runpy,os; m=runpy.run_path(os.path.join('${repoRoot}','scripts/deploy/render-surrealdb-dropin.py')); print(m['CAPABILITY_OPTIONS'])"`,
    { encoding: "utf8" },
  ).trim();
  return ["--no-defaults", ...out.split(/\s+/u).filter((flag) => flag.length > 0)];
}

function originEnv(port: number, dbPort: number): Record<string, string> {
  return {
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(port),
    SURREAL_URL: websocketEndpoint(dbPort),
    SURREAL_NS: "main",
    SURREAL_ROOT_USER: "root",
    SURREAL_ROOT_PASS: "root",
    OIDC_ISSUER: "http://127.0.0.1:9/issuer",
    OIDC_JWKS_URL: "http://127.0.0.1:9/jwks",
    OIDC_AUDIENCE: "startup-db-wait-test",
    OIDC_UPSTREAM_TIMEOUT_MS: "1000",
    IDP_HOOK_SECRET: "startup-db-wait-hook-secret",
    CONTENT_PUBLISHER_SECRET: "startup-db-wait-publisher-secret-32",
    SERVER_BACKGROUND_WORKERS: "off",
    SURREAL_MAINTENANCE_FENCE_FILE: join(tmpdir(), "sck-startup-wait-no-maintenance-fence"),
    PADDLE_ENVIRONMENT: "sandbox",
    PADDLE_API_KEY: "pdl_sdbx_apikey_startup_wait_test",
    PADDLE_WEBHOOK_SECRET: "startup-wait-paddle-webhook-secret",
    DELIVERY_UPLOAD_URL: "https://delivery.example.test/upload",
    DELIVERY_CONTROL_TOKEN_SHA256: createHash("sha256").update("startup-wait-delivery-control-token").digest("hex"),
    MEETING_ROSTER_PEPPER: "startup-wait-meeting-roster-pepper-32",
    PLATFORM_SECRET_KEY: "0".repeat(64),
  };
}

type OriginHandle = {
  proc: Subprocess;
  port: number;
  exited: Promise<number>;
};

function startOrigin(port: number, dbPort: number, workdir: string): OriginHandle {
  const serverDir = join(import.meta.dir, "..");
  const proc = spawn({
    cmd: ["bun", "run", "src/index.ts"],
    cwd: serverDir,
    env: { ...process.env, ...originEnv(port, dbPort) } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  // 输出落文件，失败时可回读启动日志定位。
  void (async () => {
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    await Bun.write(join(workdir, "origin.stdout.log"), out);
    await Bun.write(join(workdir, "origin.stderr.log"), err);
  })();
  return { proc, port, exited: proc.exited };
}

function startFork(dbPort: number, workdir: string): Subprocess {
  const proc = spawn({
    cmd: [
      FORK_BINARY, "start", "--no-banner", "--log", "none",
      "--user", "root", "--pass", "root",
      "--bind", `127.0.0.1:${dbPort}`,
      ...forkCapabilityArgs(),
      `rocksdb://${join(workdir, "db")}`,
    ],
    stdout: "ignore",
    stderr: "ignore",
  });
  return proc;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (cause) {
      lastError = cause;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label} not satisfied within ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ""}`);
}

async function stopOrigin(handle: OriginHandle): Promise<void> {
  handle.proc.kill("SIGTERM");
  const timeout = new Promise<void>((resolve) => setTimeout(() => {
    handle.proc.kill("SIGKILL");
    resolve();
  }, 10_000));
  await Promise.race([handle.exited, timeout]);
}

localTest("先起 origin、后起 db：等待期 503、db 就绪后同进程自愈", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "startup-db-wait-"));
  const dbPort = await freePort();
  const port = await freePort();
  let fork: Subprocess | undefined;
  const origin = startOrigin(port, dbPort, workdir);
  try {
    // 阶段一：db 不存在——/health 必须 503 且如实报 starting/db-unreachable，
    // 进程活着（不退出、不崩溃循环）；其他 API 503 + Retry-After。
    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.status !== 503) return false;
      const body = await response.json() as { status?: string; reason?: string };
      return body.status === "starting" && body.reason === "db-unreachable";
    }, 30_000, "startup gate 503");

    const apiResponse = await fetch(`http://127.0.0.1:${port}/api/internal/version`);
    expect(apiResponse.status).toBe(503);
    expect(apiResponse.headers.get("retry-after")).toBeTruthy();

    // 等待数秒确认进程没有退出（崩溃循环的反面证据）。
    const exitProbe = await Promise.race([
      origin.exited.then((code) => `exited:${code}`),
      new Promise<string>((resolve) => setTimeout(() => resolve("alive"), 5_000)),
    ]);
    expect(exitProbe).toBe("alive");

    // 阶段二：db 上线——同一进程必须完成启动并转 ok，无需任何重启。
    fork = startFork(dbPort, workdir);
    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.status !== 200) return false;
      const body = await response.json() as { surrealdb?: string };
      return body.surrealdb === "up";
    }, 240_000, "boot completes after db appears");

    const finalExit = await Promise.race([
      origin.exited.then((code) => `exited:${code}`),
      new Promise<string>((resolve) => setTimeout(() => resolve("alive"), 1_000)),
    ]);
    expect(finalExit).toBe("alive");
  } finally {
    await stopOrigin(origin);
    fork?.kill();
    await rm(workdir, { recursive: true, force: true });
  }
}, 300_000);

localTest("db 可达但能力不兼容：硬失败退出，不被退避吞掉", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "startup-db-incompatible-"));
  const port = await freePort();
  // 伪装 db：HTTP 可达、/capabilities 返回 JSON 但契约版本错误。
  const fakeDbPort = await freePort();
  const fakeDb = Bun.serve({
    hostname: "127.0.0.1",
    port: fakeDbPort,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/capabilities")) {
        // format_version 不属于已知 major：capability 校验立即硬失败（结构性不兼容）。
        return Response.json({ format_version: -1 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const origin = startOrigin(port, fakeDbPort, workdir);
  try {
    const exitCode = await Promise.race([
      origin.exited,
      new Promise<number>((resolve) => setTimeout(() => resolve(-999), 30_000)),
    ]);
    expect(exitCode).not.toBe(-999);
    expect(exitCode).not.toBe(0);
  } finally {
    origin.proc.kill("SIGKILL");
    fakeDb.stop(true);
    await rm(workdir, { recursive: true, force: true });
  }
}, 60_000);

void SQL_PORT_OFFSET;
