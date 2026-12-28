import { NotFoundError } from "surrealdb";
import { readdir } from "node:fs/promises";
import { withDeadline } from "./operation-deadline";
import {
  readStartupMigrationLeaseOwner, StartupMigrationLeaseHeldTimeout, withStartupMigrationLease,
  type StartupMigrationLease, type StartupMigrationLeaseClient,
} from "./startup-migration-lease";

const STALL_MS = 90_000;
const SAMPLE_MS = 5_000;
const READ_MS = 10_000;
// A single snapshot may span many ordinary workspace reads on slow hosts.
// It is still capped by the 90s progress window and absolute startup budget.
const PROGRESS_READ_MS = 45_000;
const POLL_MS = 500;

/** Known stock deployment health windows are 240s (origin) and 320s (private install).
 * A bridge's 600s or a shorter operator-configured window is not passed to Bun.
 * Do not infer a longer window merely from background workers being disabled. */
export function startupMigrationBudget(startedAt: number, selfHosted: boolean) {
  const healthWindow = selfHosted ? 320_000 : 240_000;
  return { waitUntil: startedAt + healthWindow - 60_000, readyUntil: startedAt + healthWindow - 15_000 };
}

export type StartupMigrationProgress = ReadonlyMap<string, number>;

type WaitOptions = ReturnType<typeof startupMigrationBudget> & {
  readProgress: (signal: AbortSignal) => Promise<StartupMigrationProgress>;
  now?: () => number;
  leaseNow?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (progress: { systemVersion: number; contentVersion?: number; workspaceCount: number; workspaceVersionMin?: number; workspaceVersionMax?: number }) => void;
};

type WaitFailure = "no-progress" | "deadline" | "unverified" | "regression";
export class StartupMigrationReadinessError extends Error {
  constructor(readonly reason: WaitFailure, options?: ErrorOptions) {
    super(`Startup migration waiting failed (${reason}); verify the executor and database readiness before retrying. Do not clear an active lease.`, options);
    this.name = "StartupMigrationReadinessError";
  }
}

/**
 * A contender observes durable migration checkpoints. The lease still has its original
 * 120-second deadline; only a typed contention timeout transitions to a separate
 * read-only observation phase. The contender never acquires/releases on this path.
 */
export async function withStartupMigrationReadiness(
  db: StartupMigrationLeaseClient,
  migrate: (lease: StartupMigrationLease) => Promise<void>,
  assertReady: (signal: AbortSignal) => Promise<void>,
  options: WaitOptions,
): Promise<void> {
  const now = options.now ?? (() => performance.now());
  const wait = options.wait ?? ((ms: number) => Bun.sleep(ms));
  const log = options.log ?? (progress => console.info("[server] 正在等另一个实例升级 / Waiting for another instance to migrate", progress));
  const highWater = new Map<string, number>();
  let lastProgress: number | undefined;
  let nextSample = 0;
  let executed = false;
  let verifying = false;

  const failure = (reason: WaitFailure, cause?: unknown) => new StartupMigrationReadinessError(reason, cause === undefined ? undefined : { cause });
  const assertWaitTime = () => {
    const at = now();
    if (at >= options.waitUntil) throw failure("deadline");
    if (lastProgress !== undefined && at - lastProgress >= STALL_MS) throw failure("no-progress");
  };
  const bounded = async <T>(until: number, run: (signal: AbortSignal) => Promise<T>, timeoutReason: WaitFailure = "unverified"): Promise<T> => {
    const remaining = until - now();
    if (remaining <= 0) throw failure(timeoutReason);
    try {
      const result = await withDeadline(remaining, failure(timeoutReason), run);
      if (now() >= until) throw failure(timeoutReason);
      return result;
    } catch (cause) {
      if (cause instanceof StartupMigrationReadinessError) throw cause;
      throw failure("unverified", cause);
    }
  };
  const observe = async () => {
    assertWaitTime();
    if (lastProgress === undefined) lastProgress = now();
    if (now() < nextSample) return;
    const until = Math.min(options.waitUntil, lastProgress + STALL_MS, now() + PROGRESS_READ_MS);
    const reason = until === options.waitUntil ? "deadline" : until === lastProgress + STALL_MS ? "no-progress" : "unverified";
    const sample = await bounded(until, options.readProgress, reason);
    if (!(sample instanceof Map) || !sample.has("system")) throw failure("unverified");
    let advanced = false;
    for (const [key, version] of sample) {
      if (!Number.isSafeInteger(version) || version < 0) throw failure("unverified");
      const previous = highWater.get(key);
      if (previous !== undefined) {
        if (version < previous) throw failure("regression");
        if (version > previous) advanced = true;
      }
      // Newly seen inventory is a baseline, not evidence of progress. Never discard
      // old high-water marks (e.g. a workspace disappears and is later seen again).
      highWater.set(key, version);
    }
    if (advanced) lastProgress = now();
    nextSample = now() + SAMPLE_MS;
    const versions = [...sample].filter(([name]) => name.startsWith("workspace:")).map(([, version]) => version);
    log({ systemVersion: sample.get("system")!, contentVersion: sample.get("content"),
      workspaceCount: versions.length, workspaceVersionMin: versions.length ? Math.min(...versions) : undefined,
      workspaceVersionMax: versions.length ? Math.max(...versions) : undefined });
  };
  const readOwner = (until: number, reason: WaitFailure = "deadline") => {
    const limit = Math.min(until, now() + READ_MS);
    return bounded(limit, () => readStartupMigrationLeaseOwner(db), limit === until ? reason : "unverified");
  };
  const readLeaseHolder = (respectBudget = false) => {
    // Preserve the original background retry/acquire/release rules. Once a normal
    // startup holder is observed, no further read can overrun its wait budget.
    if (lastProgress === undefined && !respectBudget) return readOwner(now() + READ_MS, "unverified");
    assertWaitTime();
    const until = Math.min(options.waitUntil, lastProgress === undefined ? Infinity : lastProgress + STALL_MS);
    return readOwner(until, until === options.waitUntil ? "deadline" : "no-progress");
  };
  const verifyReleased = async () => {
    verifying = true;
    // Do not enter readiness before all observed startup holders have left. A new
    // holder (including a workspace retry) is not a reason to reset the clock.
    for (;;) {
      assertWaitTime();
      if ((await readLeaseHolder(true)) === undefined) break;
      await observe();
      await wait(Math.min(POLL_MS, Math.max(1, options.waitUntil - now())));
    }
    // A normally released lease also follows the original full readiness check.
    // Release alone does not prove migration succeeded (the owner releases in finally).
    await bounded(options.readyUntil, assertReady, "deadline");
    if ((await readOwner(options.readyUntil)) !== undefined) throw failure("unverified");
  };
  try {
    await withStartupMigrationLease(db, async (lease) => {
      executed = true;
      await migrate(lease);
    }, verifyReleased, { now: options.leaseNow, wait, onStartupWait: observe, readHolder: () => readLeaseHolder() });
  } catch (cause) {
    if (executed || verifying || !(cause instanceof StartupMigrationLeaseHeldTimeout)) throw cause;
    await verifyReleased();
  }
}

type ProgressSession = StartupMigrationLeaseClient & {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  closeSession(): Promise<unknown>;
};

const systemMigrationVersion = async () => {
  const files = await readdir(new URL("../../../shared/sql/system/", import.meta.url), { withFileTypes: true });
  const versions = files.filter(file => file.isFile()).flatMap(file => {
    const match = /^(\d{3})-.+\.surql$/u.exec(file.name);
    return match ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
  if (!versions.length || versions.some((version, index) => version !== index + 1)) throw new Error("Invalid system migration inventory");
  return versions.at(-1)!;
};

const rows = (result: unknown): unknown[] => {
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("Invalid migration progress response");
  return result[0];
};

async function checkpoint(db: ProgressSession, table: "_system_schema_version" | "platform_content_schema_version" | "schema_version") {
  let result: unknown;
  try {
    result = await db.query(`SELECT VALUE version FROM ${table}:current;`);
  } catch (cause) {
    if (cause instanceof NotFoundError && cause.tableName === table) return 0;
    throw cause;
  }
  const values = rows(result);
  if (!values.length) return 0;
  const version = values[0];
  if (values.length !== 1 || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new Error("Invalid migration checkpoint response");
  }
  return version;
}

/** Uses one separately owned read-only observation session; never selects a database
 * absent from the namespace catalog. The caller's root session source protects workspace use. */
export function startupMigrationProgressReader(
  open: (signal: AbortSignal) => Promise<ProgressSession>,
  namespace: string,
  contentDatabase: string,
  close: (session: ProgressSession) => Promise<void>,
) {
  let target: number | undefined;
  return async (signal: AbortSignal): Promise<StartupMigrationProgress> => {
    target ??= await systemMigrationVersion();
    signal.throwIfAborted();
    const db = await open(signal);
    let closing: Promise<void> | undefined;
    const closeOnce = () => closing ??= close(db);
    const abort = () => { void closeOnce().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const use = async (database: string) => { signal.throwIfAborted(); await db.use({ namespace, database }); signal.throwIfAborted(); };
      await use("_system");
      const system = await checkpoint(db, "_system_schema_version");
      const progress = new Map([["system", system]]);
      // Before the system schema is current, later databases/registry may not yet
      // exist. Avoid selecting or querying those not-yet-created objects.
      if (system < target) return progress;
      const [catalog] = await db.query("INFO FOR NS;") as [unknown];
      if (!catalog || typeof catalog !== "object") throw new Error("Invalid migration database catalog");
      const databases = Reflect.get(catalog, "databases");
      if (!databases || typeof databases !== "object" || Array.isArray(databases)) throw new Error("Invalid migration database catalog");
      const workspaces = rows(await db.query("SELECT db_name, status, hosted_purge_started_at, test_origin FROM workspace;"));
      progress.set("content", 0);
      if (Object.hasOwn(databases, contentDatabase)) {
        await use(contentDatabase);
        progress.set("content", await checkpoint(db, "platform_content_schema_version"));
      }
      for (const row of workspaces) {
        if (!row || typeof row !== "object") throw new Error("Invalid migration workspace inventory");
        const { db_name: name, status, hosted_purge_started_at: purging, test_origin: origin } = row as Record<string, unknown>;
        // Normal startup migration may also advance an existing held workspace.
        // Observe its real committed version, without changing hold or readiness rules.
        if (!name || status === "provisioning" || status === "provisioning_error" || purging != null || origin === "test-teardown") continue;
        if (typeof name !== "string" || !/^ws_[a-z0-9_]+$/u.test(name)) throw new Error("Invalid migration workspace database");
        if (!Object.hasOwn(databases, name)) continue;
        await use(name);
        progress.set(`workspace:${name}`, await checkpoint(db, "schema_version"));
      }
      return progress;
    } finally {
      signal.removeEventListener("abort", abort);
      await closeOnce();
    }
  };
}
