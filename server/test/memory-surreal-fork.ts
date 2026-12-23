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

function captureStderr(stream: ReadableStream<Uint8Array>) {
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

/** 只用于本轮测试独占的 fork。每个夹具持有自己的进程和连接。 */
export function startMemorySurrealFork(binary: string, { allowAll = false, storage = "memory" } = {}) {
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const address = `127.0.0.1:${reservation.port}`;
  reservation.stop(true);
  const authentication = { username: "fixture", password: crypto.randomUUID() };
  const url = `ws://${address}/rpc`;
  const clients: Surreal[] = [];
  const fork = Bun.spawn([
    binary, "start", "--no-banner", "--log", "none",
    ...(allowAll ? ["--allow-all"] : []),
    "--bind", address, "--user", authentication.username, "--pass", authentication.password, storage,
  ], { stdout: "ignore", stderr: "pipe" });
  const stderr = captureStderr(fork.stderr);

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
