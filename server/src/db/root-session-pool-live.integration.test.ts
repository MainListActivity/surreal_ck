import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUN_INTEGRATION =
  process.env.RUN_LOCAL_SURREALDB_ROOT_CONNECTION_TESTS === "1"
  || process.env.RUN_LOCAL_SURREALDB_TESTS === "1"
  || Boolean(process.env.SURREAL_BINARY);
const localTest = test.skipIf(!RUN_INTEGRATION);
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const namespace = "main";
const systemDatabase = "_system";
const SAVED_ENV_KEYS = [
  "SURREAL_URL",
  "SURREAL_NS",
  "SURREAL_ROOT_USER",
  "SURREAL_ROOT_PASS",
  "OIDC_ISSUER",
  "OIDC_JWKS_URL",
  "OIDC_AUDIENCE",
  "IDP_HOOK_SECRET",
  "SURREAL_LOG_QUERIES",
] as const;

let endpoint = "";
let httpEndpoint = "";
let workingDirectory = "";
let engine: ReturnType<typeof Bun.spawn> | undefined;
let savedEnv: Record<string, string | undefined> = {};
let restoreOverride: (() => void) | undefined;

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") {
        listener.close();
        reject(new Error("failed to allocate port"));
        return;
      }
      listener.close(() => resolve(address.port));
    });
  });
}

async function waitUntilReady(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const response = await fetch(`${httpEndpoint}/health`);
      if (response.ok) return;
    } catch {
      // SurrealDB is still starting up.
    }
    await Bun.sleep(100);
  }
  throw new Error("local SurrealDB did not become ready");
}

beforeAll(async () => {
  if (!RUN_INTEGRATION) return;
  for (const key of SAVED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  const { overrideEnv } = await import("../env");
  const port = await allocatePort();
  endpoint = `ws://127.0.0.1:${port}`;
  httpEndpoint = `http://127.0.0.1:${port}`;
  overrideEnv({
    SURREAL_URL: `${endpoint}/rpc`,
    SURREAL_NS: namespace,
    SURREAL_ROOT_USER: "root",
    SURREAL_ROOT_PASS: "root",
    OIDC_ISSUER: "http://127.0.0.1:1/issuer",
    OIDC_JWKS_URL: "http://127.0.0.1:1/jwks",
    OIDC_AUDIENCE: "surreal-ck-test",
    IDP_HOOK_SECRET: "test-hook-secret",
  });
  restoreOverride = () => overrideEnv({
    ...(savedEnv.SURREAL_URL !== undefined ? { SURREAL_URL: savedEnv.SURREAL_URL } : {}),
    ...(savedEnv.SURREAL_NS !== undefined ? { SURREAL_NS: savedEnv.SURREAL_NS } : {}),
    ...(savedEnv.SURREAL_ROOT_USER !== undefined ? { SURREAL_ROOT_USER: savedEnv.SURREAL_ROOT_USER } : {}),
    ...(savedEnv.SURREAL_ROOT_PASS !== undefined ? { SURREAL_ROOT_PASS: savedEnv.SURREAL_ROOT_PASS } : {}),
    ...(savedEnv.OIDC_ISSUER !== undefined ? { OIDC_ISSUER: savedEnv.OIDC_ISSUER } : {}),
    ...(savedEnv.OIDC_JWKS_URL !== undefined ? { OIDC_JWKS_URL: savedEnv.OIDC_JWKS_URL } : {}),
    ...(savedEnv.OIDC_AUDIENCE !== undefined ? { OIDC_AUDIENCE: savedEnv.OIDC_AUDIENCE } : {}),
    ...(savedEnv.IDP_HOOK_SECRET !== undefined ? { IDP_HOOK_SECRET: savedEnv.IDP_HOOK_SECRET } : {}),
  });
  process.env.SURREAL_LOG_QUERIES = "";
  workingDirectory = await mkdtemp(join(tmpdir(), "surreal-ck-root-session-pool-"));
  engine = Bun.spawn([
    surrealBinary, "start", "--no-banner", "--log", "warn", "--bind", `127.0.0.1:${port}`,
    "--user", "root", "--pass", "root", `rocksdb:${join(workingDirectory, "data")}`,
  ], { stdout: "ignore", stderr: "pipe" });
  await waitUntilReady();
});

afterAll(async () => {
  if (restoreOverride) restoreOverride();
  for (const key of SAVED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  savedEnv = {};
  engine?.kill();
  if (engine) await engine.exited;
  if (workingDirectory) await rm(workingDirectory, { force: true, recursive: true });
});

describe("root session pool against the real fork WebSocket", () => {
  localTest("active query and transaction survive 20 other databases churning the pool", async () => {
    const { createRootConnectionManager } = await import("./root-connection");
    const manager = createRootConnectionManager({ label: "pool-live-active" });
    const tag = Date.now();
    const churnDatabases = Array.from({ length: 20 }, (_, index) => `pool_live_q_${tag}_${index}`);
    await manager.init();
    expect(await manager.checkConnection()).toBe(true);
    try {
      const system = await manager.getDatabaseSession(systemDatabase, namespace);
      const slowQuery = system.query<[undefined, number]>("SLEEP(300ms); RETURN 1;").collect();
      await Promise.all(churnDatabases.map(name => manager.getDatabaseSession(name, namespace)));
      const [, slowResult] = await slowQuery;
      expect(slowResult).toBe(1);
      expect(manager.snapshot().poolSize).toBeLessThanOrEqual(20);

      const txSession = await manager.getDatabaseSession(systemDatabase, namespace);
      const tx = await txSession.beginTransaction();
      try {
        await Promise.all(churnDatabases.map(name => manager.getDatabaseSession(`tx_${name}`, namespace)));
        const [txResult] = await tx.query<[number]>("RETURN 7;").collect();
        expect(txResult).toBe(7);
        await tx.commit();
      } catch (error) {
        await tx.cancel().catch(() => undefined);
        throw error;
      }
      expect(manager.snapshot().poolSize).toBeLessThanOrEqual(20);
    } finally {
      await manager.close();
    }
  }, 90_000);

  localTest("external wait plus 20 other databases does not close the pinned session and releases afterwards", async () => {
    const { createRootConnectionManager } = await import("./root-connection");
    const manager = createRootConnectionManager({ label: "pool-live-pinned" });
    const tag = Date.now();
    const churnDatabases = Array.from({ length: 20 }, (_, index) => `pool_live_p_${tag}_${index}`);
    await manager.init();
    expect(await manager.checkConnection()).toBe(true);
    try {
      await manager.withPinnedDatabaseSession(systemDatabase, namespace, async system => {
        await Bun.sleep(50);
        await Promise.all(churnDatabases.map(name => manager.getDatabaseSession(name, namespace)));
        const [res] = await system.query<[number]>("RETURN 1;").collect();
        expect(res).toBe(1);
      });
      expect(manager.snapshot().poolSize).toBeLessThanOrEqual(20);
    } finally {
      await manager.close();
    }
  }, 90_000);

  localTest("replaces a genuinely closed SDK session without replaying the failed query", async () => {
    const { createRootConnectionManager } = await import("./root-connection");
    const manager = createRootConnectionManager({ label: "pool-live-disappeared" });
    await manager.init();
    try {
      const first = await manager.getDatabaseSession(systemDatabase, namespace);
      const [before] = await first.query<[number]>("RETURN 41;").collect();
      expect(before).toBe(41);
      const firstId = String(first.session);
      await first.closeSession();
      expect(first.isValid).toBe(false);

      const onRejected = { called: 0 };
      const originalError: unknown = await first.query<[number]>("RETURN 42;").catch(error => {
        onRejected.called++;
        return error;
      });
      expect(originalError).toBeInstanceOf(Error);
      expect(onRejected.called).toBe(1);
      expect(manager.snapshot().poolSize).toBe(0);

      const second = await manager.getDatabaseSession(systemDatabase, namespace);
      expect(String(second.session)).not.toBe(firstId);
      expect(second.isValid).toBe(true);
      expect(await second.query<[number]>("RETURN 43;").then(result => result[0])).toBe(43);
      let finalized = false;
      expect(await second.query<[number]>("RETURN 44;").finally(() => { finalized = true; })).toEqual([44]);
      expect(finalized).toBe(true);

      const frames: unknown[] = [];
      for await (const frame of second.query<[number]>("RETURN 45;").stream()) frames.push(frame);
      expect(frames.length).toBeGreaterThan(0);
    } finally {
      await manager.close();
    }
  }, 90_000);

  localTest("preserves full SDK Query surface on pooled sessions", async () => {
    const { createRootConnectionManager } = await import("./root-connection");
    const manager = createRootConnectionManager({ label: "pool-live-surface" });
    await manager.init();
    try {
      const session = await manager.getDatabaseSession(systemDatabase, namespace);
      const [collected] = await session.query<[number]>("RETURN 1;").collect();
      expect(collected).toBe(1);

      const responses = await session.query<[number]>("RETURN 2;").responses();
      expect(responses).toHaveLength(1);

      const [jsonResult] = await session.query<[number]>("RETURN 3;").json().collect();
      expect(jsonResult).toBe(3);

      const [retryResult] = await session.query<[number]>("RETURN 4;").retry({ attempts: 2 }).collect();
      expect(retryResult).toBe(4);

      const [signalResult] = await session.query<[number]>("RETURN 5;").signal(AbortSignal.timeout(5_000)).collect();
      expect(signalResult).toBe(5);

      const [awaited] = await session.query<[number]>("RETURN 6;");
      expect(awaited).toBe(6);
    } finally {
      await manager.close();
    }
  }, 90_000);
});

// Child logs include query logging in this fixture. Retain only bounded, known
// diagnostic markers and source coordinates, not SQL, credentials, paths or raw values.
function childDiagnosticTail(output: string) {
  const maxChars = 8_192;
  const maxLines = 32;
  const truncated = output.length > maxChars;
  const lines = output.slice(-maxChars).split(/\r?\n/u);
  if (truncated) lines.shift(); // Do not project a partial first record.
  const safeMessages = [
    /UnhandledPromiseRejection/u, /fixture-denied/u,
    /SurrealDB query-contract connection timeout/u, /SurrealDB health timeout/u,
    /SurrealDB root connection is not initialized/u, /SurrealDB query failed/u,
    /Connection unavailable/iu, /Connection refused/iu, /connection (?:was )?closed/iu,
    /Session not found/iu, /Transaction conflict/iu, /timed?\s*out/iu, /timeout/iu,
    /ECONNREFUSED/u, /ECONNRESET/u, /EPIPE/u, /ETIMEDOUT/u,
    /[Aa]ssertion(?:Error| failed)/u, /Expected/u, /Received/u,
  ];
  const safeTypes = /\b(?:AssertionError|QueryError|ConnectionUnavailableError|ConnectionError|SessionError|TransactionError|TimeoutError|AbortError|TypeError|ReferenceError|Error)\b/u;
  const safeStack = /\b(root-query-child\.ts|root-connection\.ts|root-session-pool\.ts|query-logging\.ts|surreal-close\.ts|surreal-query-log\.ts):([0-9]{1,6}):([0-9]{1,5})\b/u;
  const projected = lines.slice(-maxLines).map(line => {
    if (line === "complete") return line;
    const fields: string[] = [];
    if (line.startsWith("[surrealdb:query:error]")) fields.push("[surrealdb:query:error]");
    if (line.startsWith("[surrealdb] query-contract connected")) fields.push("[surrealdb] query-contract connected");
    const type = safeTypes.exec(line)?.[0];
    if (type) fields.push(type);
    // Only these fixed diagnostic phrases are emitted, never an arbitrary message.
    for (const pattern of safeMessages) {
      const match = pattern.exec(line)?.[0];
      if (match && !fields.includes(match)) fields.push(match);
    }
    const coordinate = safeStack.exec(line);
    if (coordinate) fields.push(`${coordinate[1]}:${coordinate[2]}:${coordinate[3]}`);
    return fields.length ? fields.join(" | ") : "[redacted]";
  });
  return { lines: projected, truncated: truncated || lines.length > maxLines };
}

localTest("caught query failures do not escape the consumer in Bun", async () => {
  for (const mode of ["single", "transaction", "collect", "early", "retry", "closed"]) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../test/fixtures/root-query-child.ts"), mode], {
      env: {
        ...process.env, SURREAL_URL: endpoint + "/rpc", SURREAL_NS: namespace,
        SURREAL_ROOT_USER: "root", SURREAL_ROOT_PASS: "root", SURREAL_LOG_QUERIES: "true",
        OIDC_ISSUER: "http://127.0.0.1:1/issuer", OIDC_JWKS_URL: "http://127.0.0.1:1/jwks",
        OIDC_AUDIENCE: "surreal-ck-test", IDP_HOOK_SECRET: "test-hook-secret",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exit !== 0 || !out.includes("complete") || err.includes("UnhandledPromiseRejection")) {
      console.error("[root-query-child] regression failed", {
        mode, exitCode: child.signalCode ? null : exit, signal: child.signalCode ?? null,
        stdout: childDiagnosticTail(out), stderr: childDiagnosticTail(err),
      });
    }
    expect({ mode, exit, complete: out.includes("complete"), uncaught: err.includes("UnhandledPromiseRejection") })
      .toEqual({ mode, exit: 0, complete: true, uncaught: false });
  }
}, 30_000);
