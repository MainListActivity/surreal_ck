import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Surreal } from "surrealdb";
import { runMigrationSqlWithConflictRetry } from "../src/db/migration-sql-retry";

const STDERR_TAIL_BYTES = 16 * 1024;
const EVIDENCE = fileURLToPath(new URL("../../scripts/ci/fork-exit-evidence.py", import.meta.url));
const PROJECT_STDERR = `
import json, runpy, sys
policy = runpy.run_path(sys.argv[1])
raw = sys.stdin.buffer.read(16384)
print(json.dumps(policy["project_stderr"](raw, sys.argv[2] == "1")))
`;

export function captureForkLog(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let tail: Buffer = Buffer.alloc(0);
  let truncated = false;
  const done = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const input = chunk.value;
        truncated ||= tail.byteLength + input.byteLength > STDERR_TAIL_BYTES;
        const next = input.subarray(Math.max(0, input.byteLength - STDERR_TAIL_BYTES));
        tail = Buffer.concat([tail.subarray(Math.max(0, tail.length + next.byteLength - STDERR_TAIL_BYTES)), next]);
      }
    } catch { /* keep already collected evidence */ }
  })();
  return {
    async drainAfterExit() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([done, new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })]);
      clearTimeout(timer);
    },
    projected() {
      // Use the producer's centrally maintained privacy policy. Raw stderr stays
      // in a bounded memory buffer, never a file, argument, log or artifact.
      try {
        const output = Bun.spawnSync(["python3", "-B", "-c", PROJECT_STDERR, EVIDENCE, truncated ? "1" : "0"],
          { stdin: tail, stdout: "pipe", stderr: "ignore" });
        if (output.success) return JSON.parse(output.stdout.toString("utf8")) as {
          lines: string[]; redacted_lines: number; truncated: boolean;
        };
      } catch { /* fail closed when projection is not available */ }
      return { lines: [], redacted_lines: null, truncated, unavailable: true };
    },
  };
}

const FORK_PORTS = { first: 30_000, count: 2_000 };

/**
 * 给数据库进程挑一个空闲端口。取在系统自动分配的范围之外：先占后放的端口若来自该范围，
 * 随后以 port 0 启动的测试服务可能拿到同一个，并替数据库应答 /health。
 */
export function pickForkPort(random: () => number = Math.random): number {
  const start = Math.floor(random() * FORK_PORTS.count);
  for (let offset = 0; offset < FORK_PORTS.count; offset += 1) {
    const port = FORK_PORTS.first + (start + offset) % FORK_PORTS.count;
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
      return port;
    } catch { /* 已被占用，换下一个 */ }
  }
  throw new Error("没有可用于测试数据库的空闲端口");
}

/** 只用于本轮测试独占的 fork。每个夹具持有自己的进程和连接。 */
export function startMemorySurrealFork(binary: string, { allowAll = false, storage = "memory" } = {}) {
  const address = `127.0.0.1:${pickForkPort()}`;
  const authentication = { username: "fixture", password: crypto.randomUUID() };
  const url = `ws://${address}/rpc`;
  const clients: Surreal[] = [];
  const fork = Bun.spawn([
    binary, "start", "--no-banner", "--log", "none",
    ...(allowAll ? ["--allow-all"] : []),
    "--bind", address, "--user", authentication.username, "--pass", authentication.password, storage,
  ], { stdout: "ignore", stderr: "pipe" });
  const stderr = captureForkLog(fork.stderr);

  return {
    url,
    authentication,
    async ready() {
      const signal = AbortSignal.timeout(3_000);
      while (!signal.aborted && fork.exitCode === null && !fork.signalCode) {
        const response = await fetch(`http://${address}/health`, { signal }).catch(() => undefined);
        if (response?.ok) return;
        await Bun.sleep(25);
      }
      const signalCode = fork.signalCode ?? null;
      const exitCode = signalCode ? null : fork.exitCode;
      const exited = signalCode !== null || exitCode !== null;
      if (exited) await stderr.drainAfterExit();
      const detail = { reason: exited ? "exited before readiness" : "readiness timeout (3000 ms)",
        exitCode, signal: signalCode, stderr: stderr.projected() };
      throw new Error(`测试用 SurrealDB fork 未能就绪: ${JSON.stringify(detail)}`);
    },
    async connect(scope: { namespace: string; database: string }) {
      const db = new Surreal();
      clients.push(db);
      await db.connect(url, { authentication, reconnect: false });
      await db.use(scope);
      return db;
    },
    async close() {
      // SDK close 会等待 WebSocket 断开。即使建库查询仍在途，也先结束自有子进程。
      if (fork.exitCode === null && !fork.signalCode) fork.kill("SIGKILL");
      await fork.exited;
      await Promise.allSettled(clients.splice(0).map(client => client.close()));
    },
  };
}

type RosterForkIdentity = { build?: { git_sha?: unknown } } | null;
const CAPABILITY_FIELDS = new Set(["format_version", "manifest_revision", "fork", "build", "quota",
  "info", "error", "storage", "catalog", "usage", "backend", "cli", "keys", "message"]);

function capabilityFields(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const names = Object.keys(value);
  return { fields: names.filter(key => CAPABILITY_FIELDS.has(key)).sort(),
    otherFieldCount: names.filter(key => !CAPABILITY_FIELDS.has(key)).length };
}

/** 名册联测的两个独占环回监听：先持有 JWKS，再临近 spawn 分配 fork 端口。
 * JWKS 仅服务自身路径，不能被误判为数据库的 health/capabilities。 */
export function startRosterMemorySurrealFork(binary: string, jwksKeys: readonly object[]) {
  const jwks = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: request => new URL(request.url).pathname === "/jwks"
      ? Response.json({ keys: jwksKeys }) : new Response(null, { status: 404 }),
  });
  const authentication = { username: "test", password: crypto.randomUUID() };
  const { port, fork } = (() => {
    try {
      const port = pickForkPort();
      const fork = Bun.spawn([binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`,
        "--user", authentication.username, "--pass", authentication.password, "memory"],
      { stdout: "ignore", stderr: "pipe" });
      return { port, fork };
    } catch {
      jwks.stop(true);
      throw new Error("名册联测 fork 监听分配或启动失败");
    }
  })();
  const stderr = captureForkLog(fork.stderr);
  const issuer = `http://127.0.0.1:${jwks.port}`;
  const url = `ws://127.0.0.1:${port}/rpc`;
  const base = `http://127.0.0.1:${port}`;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    try {
      if (fork.exitCode === null && !fork.signalCode) fork.kill();
      await fork.exited;
      await stderr.drainAfterExit();
    } finally { jwks.stop(true); }
  })();

  return {
    issuer, url, authentication,
    async ready(expectedCommit: string): Promise<RosterForkIdentity> {
      let stage = "health";
      let reason = "health_not_ready";
      let healthStatus: number | null = null;
      let capabilitiesStatus: number | null = null;
      let fields: ReturnType<typeof capabilityFields> = null;
      let observedCommit: string | null = null;
      try {
        let ready = false;
        // Same health attempts and interval as the original roster fixture.
        for (let i = 0; i < 100 && fork.exitCode === null && !fork.signalCode; i++) {
          const response = await fetch(`${base}/health`, { redirect: "error" }).catch(() => undefined);
          if (response) healthStatus = response.status;
          if (response?.ok) { ready = true; break; }
          await Bun.sleep(50);
        }
        if (!ready) throw new Error("fork not ready");
        stage = "capabilities";
        reason = "capability_request_failed";
        const response = await fetch(`${base}/capabilities`, {
          signal: AbortSignal.timeout(5_000), redirect: "error",
        });
        capabilitiesStatus = response.status;
        reason = "capability_json_invalid";
        const identity = await response.json() as RosterForkIdentity;
        fields = capabilityFields(identity);
        reason = "capability_http_error";
        if (!response.ok) throw new Error("capabilities response failed");
        stage = "identity";
        reason = "commit_mismatch";
        const claimed = identity?.build?.git_sha;
        // Only a well-shaped source revision may be included in the diagnostic.
        observedCommit = typeof claimed === "string" && /^[0-9a-f]{40}$/u.test(claimed) ? claimed : null;
        if (claimed !== expectedCommit) throw new Error("fork identity mismatch");
        reason = "process_exited_after_identity";
        if (fork.exitCode !== null || fork.signalCode) throw new Error("fork exited after capability confirmation");
        return identity;
      } catch {
        const beforeClose = { exitCode: fork.signalCode ? null : fork.exitCode, signal: fork.signalCode ?? null };
        // A failed readiness attempt never reaches the calling business test; retain the true child receipt.
        await close();
        const detail = { stage, reason, pid: fork.pid, forkPort: port, jwksPort: new URL(issuer).port,
          healthStatus, capabilitiesStatus, capabilityFields: fields, observedCommit,
          beforeClose, exitCode: fork.signalCode ? null : fork.exitCode, signal: fork.signalCode ?? null,
          stderr: stderr.projected() };
        throw new Error(`名册联测 fork 就绪或版本核对失败: ${JSON.stringify(detail)}`);
      }
    },
    close,
  };
}

/** 新建夹具按迁移文件顺序执行 schema；可重试冲突按语句／事务单位退避，保留迁移依赖。 */
export async function applySystemFixtureSchema(db: Surreal, { fromVersion = 1, throughVersion = Infinity } = {}) {
  const directory = new URL("../../shared/sql/system/", import.meta.url);
  const names = (await readdir(directory)).filter(name => {
    if (!/^\d{3}-.+\.surql$/u.test(name)) return false;
    const version = Number(name.slice(0, 3));
    return version >= fromVersion && version <= throughVersion;
  }).sort();
  if (!names.length) return;
  const query = (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect();
  for (const name of names) {
    const version = Number(name.slice(0, 3));
    const sql = await readFile(new URL(name, directory), "utf8");
    await runMigrationSqlWithConflictRetry({ query }, sql, version);
  }
}
