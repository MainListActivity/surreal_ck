// 真实数据库上的系统库迁移并发回归（TiKV 夹具内运行）。
//
// 覆盖两个生产事实：
// 1. 两个独立 origin 同时启动时，启动迁移租约必须把迁移执行权排他地交给一个进程，
//    另一个只等待并核验就绪；两边最终都就绪，已应用版本连续。
// 2. 租约被回收（运维清理）后另一个 origin 接手迁移时，先前仍在运行的慢进程恢复后
//    不能把版本写回去（旧进程不能再写），最终版本不能倒退。
//
// 同时记录 057 与 101 在整段重跑时的额外写入：057 是否重复入队、101 刷新了哪些字段。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CallTerminatedError, ConnectionUnavailableError, NotFoundError, RecordId, Surreal } from "surrealdb";
import { env } from "../env";
import { registerPlatformContentSchemaLeaseTests } from "../content/schema-lease.integration-cases";
import { retryAtomicConflict } from "./atomic-conflict-retry";
import { ensureSystemSchema } from "./system-schema";
import { withStartupMigrationLease } from "./startup-migration-lease";
import { startupMigrationBudget, startupMigrationProgressReader, withStartupMigrationReadiness } from "./startup-migration-readiness";
import { closeRootSessionBounded } from "./root-session-pool";

const RUN = process.env.RUN_LOCAL_SURREALDB_MIGRATION_LEASE_TESTS === "1";
const integrationTest = test.skipIf(!RUN);
// 各用独立命名空间且互不依赖的长用例，同时跑以缩短时间。
const independentTest = test.concurrent.skipIf(!RUN);
const ENDPOINT = process.env.SURREAL_MIGRATION_LEASE_HTTP
  ?? process.env.SURREAL_PROVISIONING_TIKV_HTTP
  ?? "";
const MIGRATIONS_DIR = fileURLToPath(new URL("../../../shared/sql/system", import.meta.url));

const RUN_ID = Math.random().toString(36).slice(2, 8);
const PENDING_EVENT_ID = "lease-evt-pending";
const PENDING_TRANSACTION_ID = "lease-txn-pending";
const DONE_EVENT_ID = "lease-evt-done";
const DONE_TRANSACTION_ID = "lease-txn-done";
const CONTROL_EVENT_ID = "lease-evt-control";
const TRANSACTION_LANE = new RecordId("paddle_event_lane", ["sandbox", "transaction", PENDING_TRANSACTION_ID]);

let origins: Surreal[] = [];

async function createOrigin(namespace: string): Promise<Surreal> {
  if (!ENDPOINT) throw new Error("SURREAL_MIGRATION_LEASE_HTTP is required");
  const db = new Surreal();
  await db.connect(ENDPOINT.replace(/^http/, "ws"));
  await db.signin({ username: env.SURREAL_ROOT_USER, password: env.SURREAL_ROOT_PASS });
  await db.use({ namespace, database: "_system" });
  origins.push(db);
  return db;
}

async function migrationVersions(): Promise<number[]> {
  const entries = await readdir(MIGRATIONS_DIR);
  return entries
    .filter((name) => /^\d{3}-.+\.surql$/u.test(name))
    .map((name) => Number(name.slice(0, 3)))
    .sort((left, right) => left - right);
}

async function migrationFile(prefix: string): Promise<string> {
  const entries = await readdir(MIGRATIONS_DIR);
  const name = entries.find((entry) => entry.startsWith(`${prefix}-`));
  if (!name) throw new Error(`System migration ${prefix} is missing`);
  return join(MIGRATIONS_DIR, name);
}

async function readStoredVersion(db: Surreal): Promise<number> {
  try {
    const result = await db.query("SELECT VALUE version FROM _system_schema_version:current;");
    const rows = Array.isArray(result) ? result[0] : undefined;
    return Array.isArray(rows) && typeof rows[0] === "number" ? rows[0] : 0;
  } catch (error) {
    // 首启时版本表尚未建立；与 ensureSystemSchema 同样按版本 0 处理。
    if (error instanceof NotFoundError) return 0;
    throw error;
  }
}

async function readLeaseOwner(db: Surreal): Promise<string | undefined> {
  try {
    const result = await db.query("SELECT VALUE owner FROM _system_startup_lease:current;");
    const rows = Array.isArray(result) ? result[0] : undefined;
    return Array.isArray(rows) && typeof rows[0] === "string" ? rows[0] : undefined;
  } catch (error) {
    if (error instanceof NotFoundError) return undefined;
    throw error;
  }
}

type SeededRows = {
  eligible: Record<string, unknown>;
  completed: Record<string, unknown>;
  control: Record<string, unknown>;
  state: Record<string, unknown>;
};

async function seedPaymentRows(db: Surreal): Promise<SeededRows> {
  await db.query(`
    INSERT INTO billing_event {
      event_id: "${PENDING_EVENT_ID}",
      event_type: "transaction.paid",
      occurred_at: time::now(),
      notification_id: "lease-ntf-pending",
      environment: "sandbox",
      data: {
        id: "${PENDING_TRANSACTION_ID}",
        status: "paid",
        customer_id: "lease-cus-pending",
        address_id: "lease-add-pending",
      },
    } RETURN NONE;
    INSERT INTO billing_event {
      event_id: "${DONE_EVENT_ID}",
      event_type: "transaction.paid",
      occurred_at: time::now(),
      notification_id: "lease-ntf-done",
      environment: "sandbox",
      data: {
        id: "${DONE_TRANSACTION_ID}",
        status: "paid",
        customer_id: "lease-cus-done",
        address_id: "lease-add-done",
      },
    } RETURN NONE;
    INSERT INTO billing_event {
      event_id: "${CONTROL_EVENT_ID}",
      event_type: "subscription.created",
      occurred_at: time::now(),
      notification_id: "lease-ntf-control",
      environment: "sandbox",
      data: { id: "lease-sub-control", status: "active", customer_id: "lease-cus-control" },
    } RETURN NONE;
    UPSERT type::record("billing_transaction", ["sandbox", "${DONE_TRANSACTION_ID}"]) CONTENT {
      transaction_id: "${DONE_TRANSACTION_ID}",
      environment: "sandbox",
      status: "paid",
      customer_id: "lease-cus-done",
      billing_country: "CN",
      occurred_at: time::now(),
    } RETURN NONE;
  `);
  const eventRows = (await db.query(
    `SELECT VALUE id FROM billing_event WHERE event_id = "${PENDING_EVENT_ID}" LIMIT 1;`,
  ))[0] as unknown[];
  const eventId = eventRows[0];
  await db.query(`
    UPSERT type::record("billing_event_state", ["sandbox", "${PENDING_EVENT_ID}"]) CONTENT {
      billing_event: $event,
      event_id: "${PENDING_EVENT_ID}",
      event_type: "transaction.paid",
      environment: "sandbox",
      occurred_at: time::now(),
      state: "pending",
      attempt_count: 3,
      next_attempt_at: time::now(),
      lease_owner: "lease-worker-1",
      lease_expires_at: time::now() + 1h,
      fencing_token: 7,
    } RETURN NONE;
  `, { event: eventId });
  return {
    eligible: await readEvent(db, PENDING_EVENT_ID),
    completed: await readEvent(db, DONE_EVENT_ID),
    control: await readEvent(db, CONTROL_EVENT_ID),
    state: await readState(db, PENDING_EVENT_ID),
  };
}

async function readEvent(db: Surreal, eventId: string): Promise<Record<string, unknown>> {
  const rows = (await db.query(
    `SELECT billing_country_lookup_at FROM billing_event WHERE event_id = "${eventId}" LIMIT 1;`,
  ))[0];
  const row = (rows?.[0] ?? {}) as Record<string, unknown>;
  // NONE 字段在 SDK 里读成 undefined，统一成 null 便于断言。
  return { ...row, billing_country_lookup_at: row.billing_country_lookup_at ?? null };
}

async function readState(db: Surreal, eventId: string): Promise<Record<string, unknown>> {
  const rows = (await db.query(
    `SELECT * FROM billing_event_state WHERE event_id = "${eventId}" LIMIT 1;`,
  ))[0];
  return (rows?.[0] ?? {}) as Record<string, unknown>;
}

beforeAll(() => {
  if (!RUN) return;
  if (!ENDPOINT) throw new Error("SURREAL_MIGRATION_LEASE_HTTP is required");
});

afterAll(async () => {
  for (const db of origins) await db.close();
});

integrationTest("租约被回收后另一个 origin 接手：慢进程恢复后版本不倒退，旧进程不能再写", async () => {
  const namespace = `lease_takeover_${RUN_ID}`;
  const workdir = await mkdtemp(join(tmpdir(), "surreal-ck-lease-race-"));
  const initSql = `
DEFINE TABLE IF NOT EXISTS _system_schema_version SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS version ON TABLE _system_schema_version TYPE int;
DEFINE FIELD IF NOT EXISTS applied_at ON TABLE _system_schema_version TYPE datetime VALUE time::now();
DEFINE TABLE IF NOT EXISTS lease_probe SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS tag ON TABLE lease_probe TYPE string;
`;
  const thirdSql = `INSERT INTO lease_probe (tag) VALUES ("third");`;
  const slowDir = join(workdir, "slow");
  const fastDir = join(workdir, "fast");
  await mkdir(slowDir, { recursive: true });
  await mkdir(fastDir, { recursive: true });
  await Bun.write(join(slowDir, "001-init.surql"), initSql);
  await writeFile(join(slowDir, "002-slow.surql"), 'sleep(8s);\nINSERT INTO lease_probe (tag) VALUES ("slow");', "utf8");
  await writeFile(join(fastDir, "001-init.surql"), initSql, "utf8");
  await writeFile(join(fastDir, "002-fast.surql"), 'INSERT INTO lease_probe (tag) VALUES ("slow");', "utf8");
  await writeFile(join(fastDir, "003-third.surql"), thirdSql, "utf8");

  try {
    const slowOrigin = await createOrigin(namespace);
    const fastOrigin = await createOrigin(namespace);

    let appliedBySlow: number[] = [];
    let appliedByFast: number[] = [];
    const slowRun = withStartupMigrationLease(
      slowOrigin,
      async (lease) => {
        appliedBySlow = (await ensureSystemSchema(slowOrigin, {
          namespace,
          migrationsDir: slowDir,
          leaseOwner: lease.owner,
        })).appliedVersions;
      },
      async () => { await ensureSystemSchema(slowOrigin, { namespace, readinessOnly: true }); },
    );

    // 慢进程在 002 里 sleep；轮询确认它已拿到租约并写完 001 的检查点，不用固定时长。
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await readStoredVersion(slowOrigin)) >= 1 && typeof (await readLeaseOwner(slowOrigin)) === "string") break;
      await Bun.sleep(100);
    }
    expect(await readStoredVersion(slowOrigin)).toBe(1);
    expect(await readLeaseOwner(slowOrigin)).toBeTypeOf("string");

    // 租约被回收（运维清理入口）：另一个 origin 接手并跑完 057 之后的全部版本。
    await slowOrigin.query("DELETE _system_startup_lease:current;");
    const fastRun = withStartupMigrationLease(
      fastOrigin,
      async (lease) => {
        appliedByFast = (await ensureSystemSchema(fastOrigin, {
          namespace,
          migrationsDir: fastDir,
          leaseOwner: lease.owner,
        })).appliedVersions;
      },
      async () => { await ensureSystemSchema(fastOrigin, { namespace, readinessOnly: true }); },
    );
    await fastRun;

    expect(appliedByFast).toEqual([2, 3]);
    expect(await readStoredVersion(slowOrigin)).toBe(3);

    // 慢进程恢复后不得把版本写回去：检查点被拒绝，进程就此停下。
    const slowOutcome = await slowRun.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    const storedAfterSlow = await readStoredVersion(slowOrigin);
    console.info("[lease-takeover] slow origin outcome", slowOutcome, "stored version", storedAfterSlow);
    expect(slowOutcome).toMatch(/checkpoint was refused for version 2/);
    expect(storedAfterSlow).toBe(3);
    // 慢进程在 002 的检查点被拒后停止，不再继续应用后续版本。
    expect(appliedBySlow).toEqual([]);

    // 慢进程在失去租约前已进入的迁移仍会留下数据写入（迁移正文不可回滚），
    // 这里如实记录，供报告核对。
    const probe = (await slowOrigin.query("SELECT VALUE tag FROM lease_probe ORDER BY tag;"))[0];
    console.info("[lease-takeover] lease_probe tags", probe);
    expect(probe).toEqual(["slow", "slow", "third"]);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}, 900_000);

registerPlatformContentSchemaLeaseTests(RUN, ENDPOINT);

function progressOptions(origin: Surreal, namespace: string) {
  return {
    ...startupMigrationBudget(performance.now(), false),
    readProgress: startupMigrationProgressReader(
      async signal => { signal.throwIfAborted(); return origin.forkSession(); },
      namespace, "platform_content", closeRootSessionBounded,
    ),
  };
}

// This is an isolated real child process, not a simulated lease row. Stop only
// the child created here after observing a committed migration checkpoint.
integrationTest("stopped migration executor leaves contender unready within its progress deadline", async () => {
  const namespace = `lease_stopped_${RUN_ID}`;
  const observer = await createOrigin(namespace);
  const versions = await migrationVersions();
  const endpoint = new URL(ENDPOINT);
  expect(endpoint.hostname).toBe("127.0.0.1");
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { Surreal } from "surrealdb";
    import { ensureSystemSchema } from "./src/db/system-schema";
    import { withStartupMigrationLease } from "./src/db/startup-migration-lease";
    const endpoint = new URL(process.env.SURREAL_PROVISIONING_TIKV_HTTP);
    if (endpoint.hostname !== "127.0.0.1") throw new Error("isolated fixture required");
    const db = new Surreal();
    await db.connect(endpoint.href.replace(/^http/, "ws"));
    await db.signin({ username: process.env.SURREAL_ROOT_USER, password: process.env.SURREAL_ROOT_PASS });
    const namespace = process.env.SYNTHETIC_MIGRATION_NAMESPACE;
    await db.use({ namespace, database: "_system" });
    try {
      await withStartupMigrationLease(db, async lease => {
        await ensureSystemSchema(db, { namespace, leaseOwner: lease.owner });
      }, async () => { throw new Error("unexpected contender"); });
    } finally { await db.close(); }
  `], { cwd: fileURLToPath(new URL("../../", import.meta.url)), env: { ...process.env,
      SURREAL_PROVISIONING_TIKV_HTTP: ENDPOINT, SYNTHETIC_MIGRATION_NAMESPACE: namespace },
    stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  let waiter: Promise<{ ok: true } | { ok: false; cause: unknown }> | undefined;
  let stopped = false;
  try {
    const until = performance.now() + 120_000;
    while (await readStoredVersion(observer) < 1) {
      if (child.exitCode !== null || performance.now() >= until) throw new Error("synthetic migration executor did not reach a checkpoint");
      await Bun.sleep(250);
    }
    const holder = await readLeaseOwner(observer);
    expect(holder).toBeDefined();
    let firstObservation!: () => void;
    const observed = new Promise<void>(resolve => { firstObservation = resolve; });
    let migrations = 0;
    let readyChecks = 0;
    waiter = withStartupMigrationReadiness(observer, async () => { migrations++; }, async () => { readyChecks++; }, {
      ...progressOptions(observer, namespace), log: () => firstObservation(),
    }).then(() => ({ ok: true as const }), cause => ({ ok: false as const, cause }));
    await Promise.race([observed, waiter.then(() => { throw new Error("contender ended before observing progress"); })]);
    const beforeStop = await readStoredVersion(observer);
    expect(beforeStop).toBeGreaterThanOrEqual(1);
    expect(beforeStop).toBeLessThan(versions.at(-1)!);
    expect(child.exitCode).toBeNull();
    const stoppedAt = performance.now();
    child.kill("SIGKILL");
    expect(await child.exited).not.toBe(0);
    stopped = true;
    const result = await waiter;
    expect(result).toMatchObject({ ok: false, cause: { reason: "no-progress" } });
    expect(performance.now() - stoppedAt).toBeLessThan(105_000);
    expect(await readLeaseOwner(observer)).toBe(holder);
    expect(await readStoredVersion(observer)).toBeLessThan(versions.at(-1)!);
    expect(migrations).toBe(0);
    expect(readyChecks).toBe(0);
  } finally {
    if (!stopped && child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    if (waiter) await waiter;
  }
}, 300_000);

integrationTest("released migration lease with incomplete schema does not make a contender ready", async () => {
  const namespace = `lease_incomplete_${RUN_ID}`;
  const executor = await createOrigin(namespace);
  const contender = await createOrigin(namespace);
  let entered!: () => void;
  let continueMigration!: () => void;
  const holding = new Promise<void>(resolve => { entered = resolve; });
  const continuation = new Promise<void>(resolve => { continueMigration = resolve; });
  const owner = withStartupMigrationLease(executor, async lease => {
    entered();
    await continuation;
    await ensureSystemSchema({
      use: scope => executor.use(scope),
      async query(sql, params) {
        const result = await executor.query(sql, params);
        if (sql === "SELECT version FROM _system_schema_version:current;" && (result as [Array<{ version: number }>])?.[0]?.[0]?.version === 1) {
          throw new Error("synthetic migration interruption after first committed version");
        }
        return result;
      },
    }, { namespace, leaseOwner: lease.owner });
  }, async () => { throw new Error("unexpected readiness-only executor"); }).then(() => ({ ok: true as const }), cause => ({ ok: false as const, cause }));
  await holding;
  let writes = 0;
  let checks = 0;
  const waiter = withStartupMigrationReadiness(contender, async () => { writes++; }, async () => {
    checks++;
    await ensureSystemSchema(contender, { namespace, readinessOnly: true });
  }, { ...progressOptions(contender, namespace), log: () => continueMigration() }).then(() => ({ ok: true as const }), cause => ({ ok: false as const, cause }));
  try {
    // Even if the contender itself fails before logging, let the synthetic owner
    // complete its own controlled failure and release rather than leak a task.
    const result = await waiter;
    continueMigration();
    expect(result).toMatchObject({ ok: false, cause: { reason: "unverified" } });
    expect((await owner).ok).toBeFalse();
    expect(await readStoredVersion(contender)).toBe(1);
    expect(await readLeaseOwner(contender)).toBeUndefined();
    expect(writes).toBe(0);
    expect(checks).toBe(1);
  } finally { continueMigration(); await owner; }
}, 120_000);

// 以下用例各用独立命名空间，从这里起同时跑。
independentTest("两个独立 origin 并发启动：租约排他执行迁移，等待方核验就绪，版本连续", async () => {
  const namespace = `lease_start_${RUN_ID}`;
  const versions = await migrationVersions();
  const originA = await createOrigin(namespace);
  const originB = await createOrigin(namespace);

  let appliedByA: number[] = [];
  let migrateCallsByB = 0;
  let aHoldsLease!: () => void;
  const aAcquired = new Promise<void>((resolve) => { aHoldsLease = resolve; });
  let releaseWorker!: () => void;
  const pending = new Promise<void>((resolve) => { releaseWorker = resolve; });
  // A 必须先拿到租约并进入 migrate，再启动 B（用信号，不用固定等待）。
  // A 拿到租约后先停住，等 B 进入等待轮询，再执行迁移——避免 A 先跑完释放租约后 B 又变成执行者。
  const runA = withStartupMigrationReadiness(
    originA,
    async (lease) => {
      aHoldsLease();
      await pending;
      // Pace only this isolated ordinary executor at already-committed checkpoints.
      // Fast runners still exercise >120s end-to-end, without imposing a long
      // unobservable stall or adding time to a runner already behind the targets.
      const startedAt = performance.now();
      const milestones = new Map([[Math.floor(versions.length / 3), 42_000],
        [Math.floor(versions.length * 2 / 3), 83_000], [versions.at(-1)!, 125_000]]);
      const paced = {
        use: (scope: { namespace: string; database: string }) => originA.use(scope),
        async query(sql: string, params?: Record<string, unknown>) {
          const result = await originA.query(sql, params);
          if (sql === "SELECT version FROM _system_schema_version:current;") {
            const version = (result as [Array<{ version: number }>])?.[0]?.[0]?.version;
            const target = milestones.get(version);
            if (target !== undefined) await Bun.sleep(Math.max(0, startedAt + target - performance.now()));
          }
          return result;
        },
      };
      appliedByA = (await ensureSystemSchema(paced, {
        namespace, leaseOwner: lease.owner,
      })).appliedVersions;
    },
    async () => { await ensureSystemSchema(originA, { namespace, readinessOnly: true }); },
    progressOptions(originA, namespace),
  );
  await aAcquired;
  const runB = withStartupMigrationReadiness(
    originB,
    async () => {
      migrateCallsByB += 1;
      await ensureSystemSchema(originB, { namespace });
    },
    async () => { await ensureSystemSchema(originB, { namespace, readinessOnly: true }); },
    {
      ...progressOptions(originB, namespace),
      wait: async () => {
        releaseWorker();
        await Bun.sleep(50);
      },
    },
  );

  const waitStartedAt = performance.now();
  await Promise.all([runA, runB]);
  expect(performance.now() - waitStartedAt).toBeGreaterThan(120_000);

  // 等待方从不执行迁移，只在租约释放后核验就绪。
  expect(migrateCallsByB).toBe(0);
  expect(appliedByA).toEqual(versions);
  expect(appliedByA.every((version, index) => version === index + 1)).toBeTrue();
  expect(await readStoredVersion(originA)).toBe(versions.at(-1));
  // 两端都结束后租约已释放。
  expect(await readLeaseOwner(originA)).toBeUndefined();
}, 900_000);

independentTest("两个独立 origin 同时启动：不预设先后，恰好一方执行迁移，版本连续且租约释放", async () => {
  const namespace = `lease_race_${RUN_ID}`;
  const versions = await migrationVersions();
  const originA = await createOrigin(namespace);
  const originB = await createOrigin(namespace);

  let migrateCalls = 0;
  let appliedVersions: number[] = [];
  const run = (origin: Surreal) => withStartupMigrationReadiness(
    origin,
    async (lease) => {
      migrateCalls += 1;
      appliedVersions = (await ensureSystemSchema(origin, {
        namespace, leaseOwner: lease.owner,
      })).appliedVersions;
    },
    async () => { await ensureSystemSchema(origin, { namespace, readinessOnly: true }); },
    progressOptions(origin, namespace),
  );

  await Promise.all([run(originA), run(originB)]);

  expect(migrateCalls).toBe(1);
  expect(appliedVersions).toEqual(versions);
  expect(appliedVersions.every((version, index) => version === index + 1)).toBeTrue();
  expect(await readStoredVersion(originA)).toBe(versions.at(-1));
  expect(await readStoredVersion(originB)).toBe(versions.at(-1));
  expect(await readLeaseOwner(originA)).toBeUndefined();
  expect(await readLeaseOwner(originB)).toBeUndefined();
}, 900_000);

independentTest("整段重跑：057 只入队一次，101 只刷新排序字段，旧付款状态与任务租约不变", async () => {
  const namespace = `lease_rerun_${RUN_ID}`;
  const versions = await migrationVersions();
  const origin = await createOrigin(namespace);

  // 首次完整迁移，建立 053/089 的付款表结构。
  await ensureSystemSchema(origin, { namespace });
  const seeded = await seedPaymentRows(origin);

  // 把检查点回退到 056，整段重跑 057..104。
  await origin.query(
    "UPSERT _system_schema_version:current CONTENT { version: 56, applied_at: time::now() };",
  );
  const rerun = await ensureSystemSchema(origin, { namespace });
  expect(rerun.appliedVersions[0]).toBe(57);
  expect(rerun.appliedVersions.at(-1)).toBe(versions.at(-1));
  expect(await readStoredVersion(origin)).toBe(versions.at(-1));

  const afterRerun = {
    eligible: await readEvent(origin, PENDING_EVENT_ID),
    completed: await readEvent(origin, DONE_EVENT_ID),
    control: await readEvent(origin, CONTROL_EVENT_ID),
    state: await readState(origin, PENDING_EVENT_ID),
  };

  // 057：缺账单国家且仍待回填的事件入队一次；已完成回填与非付款事件都不入队。
  expect(afterRerun.eligible.billing_country_lookup_at).not.toBeNull();
  expect(afterRerun.completed.billing_country_lookup_at).toBeNull();
  expect(afterRerun.control.billing_country_lookup_at).toBeNull();
  expect(seeded.eligible.billing_country_lookup_at).toBeNull();

  // 101：只刷新排序字段，付款状态与任务租约保持不变。
  expect(afterRerun.state.state).toBe("pending");
  expect(afterRerun.state.attempt_count).toBe(3);
  expect(afterRerun.state.lease_owner).toBe("lease-worker-1");
  expect(afterRerun.state.fencing_token).toBe(7);
  expect(afterRerun.state.next_attempt_at).toEqual(seeded.state.next_attempt_at);
  expect(afterRerun.state.lease_expires_at).toEqual(seeded.state.lease_expires_at);
  expect(String(afterRerun.state.order_transaction)).toBe(String(TRANSACTION_LANE));
  // 付款事件没有订阅号，排序订阅字段保持空。
  expect(afterRerun.state.order_subscription ?? null).toBeNull();
  const changedFields = Object.keys(seeded.state).filter(
    (field) => String(seeded.state[field]) !== String(afterRerun.state[field]),
  );
  console.info("[lease-rerun] billing_event_state changed fields", changedFields);

  // 再单独重跑 057 与 101 原文：057 不重复入队，101 的刷新是幂等的。
  await origin.query(await readFile(await migrationFile("057"), "utf8"));
  await origin.query(await readFile(await migrationFile("101"), "utf8"));
  const afterSecondRun = {
    eligible: await readEvent(origin, PENDING_EVENT_ID),
    state: await readState(origin, PENDING_EVENT_ID),
  };
  expect(afterSecondRun.eligible.billing_country_lookup_at)
    .toEqual(afterRerun.eligible.billing_country_lookup_at);
  expect(afterSecondRun.state.state).toBe("pending");
  expect(afterSecondRun.state.lease_owner).toBe("lease-worker-1");
  expect(afterSecondRun.state.fencing_token).toBe(7);
  expect(String(afterSecondRun.state.order_transaction)).toBe(String(TRANSACTION_LANE));
  expect(afterSecondRun.state.order_subscription ?? null).toBeNull();
}, 900_000);

independentTest("缺建表语句的旧工作区：发布前比对能拦下，115/116 补齐后与新建工作区完全一致", async () => {
  const { loadTemplateScripts } = await import("@surreal-ck/shared/workspace-template");
  const { migrateAllWorkspaces } = await import("./migration-runner");
  const { materializeWorkspaceMigrationSql } = await import("./workspace-migration-execution");
  const { buildTemplateCatalog, scanTemplateDrift } = await import("./schema-drift");
  const namespace = `legacy_gap_${RUN_ID}`;
  const db = await createOrigin(namespace);
  await ensureSystemSchema(db, { namespace });
  const scripts = await loadTemplateScripts({ oidcJwksUrl: env.OIDC_JWKS_URL });
  const client = { use: (scope: { namespace: string; database: string }) => db.use(scope),
    query: async (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect() };
  const install = async (database: string, version: number, change: (script: { version: number; sql: string }) => string) => {
    // 各工作区互不相关，各用一条连接同时建库。
    const session = await createOrigin(namespace);
    await session.query(`DEFINE DATABASE ${database}; CREATE workspace SET db_name = $database, slug = $database, name = 'Fixture',
      owner_subject = $database, status = 'active', quota_migration_state = 'cleanup_done';`, { database }).collect();
    await session.use({ namespace, database });
    // 与正式升级一样整段重做写冲突；脚本内的 LET 跨语句使用，不能拆开执行。
    const executor = { use: (scope: { namespace: string; database: string }) => session.use(scope),
      query: (sql: string, params?: Record<string, unknown>) => retryAtomicConflict(() => session.query(sql, params).collect()) };
    for (const script of scripts.filter((entry) => entry.version <= version)) {
      const sql = change(script);
      if (!sql) continue;
      await executor.query(await materializeWorkspaceMigrationSql(executor, { ...script, sql }));
      await executor.query("UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };", { version: script.version });
    }
  };
  // 甲：010 整个没有生效，随后旧版 115 执行到一半。
  // 乙：064 从建进度表起都没有生效，但版本号已继续前进。
  // 丙：客户在 050 之前自建过同名的企业账面表，长度校验没有补上，另有自己的列和记录。
  await Promise.all([install("ws_fresh", scripts.at(-1)!.version, ({ sql }) => sql),
    install("ws_no_activity", 114, ({ version, sql }) => version === 10 ? "" : sql),
    install("ws_no_progress", 115, ({ version, sql }) => version === 64
      ? sql.slice(0, sql.indexOf("DEFINE TABLE IF NOT EXISTS claim_progress_event")) : sql),
    install("ws_own_ledger", 114, ({ version, sql }) => version === 50 ? `DEFINE TABLE enterprise_ledger SCHEMAFULL;
    DEFINE FIELD identity_code ON TABLE enterprise_ledger TYPE string; DEFINE FIELD contract_ref ON TABLE enterprise_ledger TYPE option<string>;
    DEFINE FIELD note ON TABLE enterprise_ledger TYPE option<string>; DEFINE FIELD own_column ON TABLE enterprise_ledger TYPE option<string>;
    ${sql}` : sql)]);
  const history = scripts.find((script) => script.version === 115)!.sql;
  const legacyHistory = history.slice(history.indexOf("DEFINE FIELD IF NOT EXISTS change_source"));
  await db.use({ namespace, database: "ws_no_activity" });
  await expect(db.query(legacyHistory).collect()).rejects.toThrow("FLEXIBLE can only be used in SCHEMAFULL tables");
  await db.use({ namespace, database: "ws_own_ledger" });
  await db.query("CREATE enterprise_ledger:kept SET identity_code = 'A1', principal = 1, book_interest = 0, own_column = 'kept';").collect();
  const looseTables = async () => {
    const [info] = await db.query<[{ tables: Array<{ name: string; schemafull: boolean }> }]>("INFO FOR DB STRUCTURE;").collect();
    return info.tables.filter((table) => !table.schemafull).map((table) => table.name);
  };
  await db.use({ namespace, database: "ws_no_activity" });
  expect(await looseTables()).toContain("activity_event");
  await db.use({ namespace, database: "ws_no_progress" });
  expect(await looseTables()).toContain("claim_progress_event");

  // 旧内容（115 不建表、没有 116）会在比对时被拦下；现在的内容不会。
  const before = buildTemplateCatalog(scripts.filter((script) => script.version <= 115)
    .map((script) => script.version === 115 ? { ...script, sql: legacyHistory } : script));
  const now = buildTemplateCatalog(scripts);
  const drift = async (database: string, catalog = now) => scanTemplateDrift(client, namespace, database, catalog);
  expect((await drift("ws_no_activity", before)).blocking).toContain("activity_event(schemaless)");
  expect((await drift("ws_no_progress", before)).blocking).toContain("claim_progress_event(schemaless)");
  for (const database of ["ws_no_activity", "ws_no_progress"]) expect((await drift(database)).blocking).toEqual([]);
  expect(await drift("ws_fresh")).toEqual({ database: "ws_fresh", blocking: [], advisory: [] });

  const latest = scripts.at(-1)!.version;
  const result = await migrateAllWorkspaces(client, { namespace, loadScripts: async () => scripts });
  expect(result.migrated.map((entry) => entry.toVersion)).toEqual([latest, latest, latest]);

  const shape = async (database: string) => {
    await db.use({ namespace, database });
    const [info] = await db.query<[Record<string, unknown> & { tables: Array<{ name: string }> }]>("INFO FOR DB STRUCTURE;").collect();
    const tables = await db.query(info.tables.map(({ name }) => `INFO FOR TABLE \`${name}\` STRUCTURE;`).join("\n")).collect();
    const plain = tables.map((table, index) => {
      const { fields, indexes, events } = table as Record<string, unknown[]>;
      return [info.tables[index]!.name, JSON.stringify({ fields, indexes, events }, (key, value) => key === "id" ? undefined : value)];
    });
    return { tables: info.tables.map((table) => JSON.stringify(table, (key, value) => key === "id" ? undefined : value)),
      detail: Object.fromEntries(plain), functions: info.functions, apis: info.apis };
  };
  const fresh = await shape("ws_fresh");
  for (const database of ["ws_no_activity", "ws_no_progress"]) {
    expect(await shape(database)).toEqual(fresh);
    expect(await drift(database)).toEqual({ database, blocking: [], advisory: [] });
    // 补齐后普通保存照常留下活动记录。
    await db.query("CREATE workbook:after SET name = 'Fixture';").collect();
    expect(await db.query("SELECT VALUE verb FROM activity_event;").collect()).toEqual([["workbook.create"]]);
  }
  const own = (await shape("ws_own_ledger")).detail.enterprise_ledger!;
  const checks = (detail: string) => (JSON.parse(detail) as { fields: Array<{ name: string; assert?: string }> }).fields
    .filter((field) => ["identity_code", "contract_ref", "note"].includes(field.name)).map((field) => field.assert);
  expect(checks(own)).toEqual(checks(fresh.detail.enterprise_ledger!));
  await db.query("UPDATE enterprise_ledger:kept SET principal = 2;").collect();
  expect(await db.query("SELECT VALUE [identity_code, principal, own_column] FROM enterprise_ledger;").collect()).toEqual([[["A1", 2, "kept"]]]);
  await expect(db.query("UPDATE enterprise_ledger:kept SET identity_code = '';").collect()).rejects.toThrow();
}, 900_000);

independentTest("单个工作区升级失败：只有它转为只读并断开成员连接，其他照常升级；修好后恢复；两个失败则整体停止", async () => {
  const { loadTemplateScripts } = await import("@surreal-ck/shared/workspace-template");
  const { migrateAllWorkspaces } = await import("./migration-runner");
  const { materializeWorkspaceMigrationSql } = await import("./workspace-migration-execution");
  const { SignJWT } = await import("jose");
  const namespace = `upgrade_hold_${RUN_ID}`;
  const db = await createOrigin(namespace);
  await ensureSystemSchema(db, { namespace });
  const scripts = await loadTemplateScripts({ oidcJwksUrl: env.OIDC_JWKS_URL });
  const latest = scripts.at(-1)!.version;
  const client = { use: (scope: { namespace: string; database: string }) => db.use(scope),
    query: async (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect() };
  const names = ["ws_a", "ws_bad", "ws_c"];
  const key = crypto.randomUUID();
  // 各工作区互不相关，各用一条连接同时建库。
  await Promise.all(names.map(async (database) => {
    const session = await createOrigin(namespace);
    // 与正式升级一样整段重做写冲突；脚本内的 LET 跨语句使用，不能拆开执行。
    const executor = { use: (scope: { namespace: string; database: string }) => session.use(scope),
      query: (sql: string, params?: Record<string, unknown>) => retryAtomicConflict(() => session.query(sql, params).collect()) };
    await session.query(`DEFINE DATABASE ${database}; CREATE type::record("workspace", $database) SET db_name = $database, slug = $database,
      name = 'Fixture', owner_subject = $database, status = 'active', quota_migration_state = 'cleanup_done';`, { database }).collect();
    await session.use({ namespace, database });
    // 停在 115：失败时工作区里还没有 117 的写入开关，必须由打标记的步骤补上。
    for (const script of scripts.filter((entry) => entry.version < 116)) {
      await executor.query(await materializeWorkspaceMigrationSql(executor, script));
    }
    await session.query(`UPSERT schema_version:current CONTENT { version: 115, applied_at: time::now() };
      UPSERT workspace_write_state:current SET hosted = false;
      CREATE user:owner SET email = 'owner@example.test', subject = 'owner', kind = 'human', is_admin = true;
      CREATE user:member SET email = 'member@example.test', subject = 'member', kind = 'human', is_admin = false;
      CREATE meeting_v2_gateway:origin SET proof = $key;
      DEFINE ACCESS OVERWRITE admin ON DATABASE TYPE JWT ALGORITHM HS512 KEY '${key}';
      DEFINE ACCESS OVERWRITE participant ON DATABASE TYPE RECORD WITH JWT ALGORITHM HS512 KEY '${key}'
        AUTHENTICATE { RETURN (SELECT VALUE id FROM ONLY user WHERE subject = $token.sub LIMIT 1); };`, { key }).collect();
  }));
  // 与生产故障同类：脚本在某个工作区的数据上被数据库拒绝。
  const failing = async () => scripts.map((script) => script.version === 116
    ? { ...script, sql: `IF (SELECT VALUE name FROM ONLY workbook:poison) = 'Broken' { THROW 'fixture workspace fault'; };\n${script.sql}` } : script);
  const setPoison = async (database: string, on: boolean) => {
    await db.use({ namespace, database });
    await db.query("UPSERT workbook:poison SET name = $name;", { name: on ? "Broken" : "Healthy" }).collect();
  };
  const clients: Surreal[] = [];
  const open = async (database: string, authenticate: (session: Surreal) => Promise<unknown>) => {
    const session = new Surreal();
    clients.push(session);
    await session.connect(ENDPOINT.replace(/^http/, "ws"), { reconnect: false });
    await authenticate(session);
    await session.use({ namespace, database });
    return session;
  };
  /** 签发时间取数据库时钟，避免测试机与数据库的时钟差影响撤销判断。 */
  const ticket = async (database: string, ac: "admin" | "participant", role: string) => {
    const [now] = await db.query<[number]>("RETURN time::unix(time::now());").collect();
    return new SignJWT({ ns: namespace, db: database, ac, RL: [role] }).setSubject(ac === "admin" ? "owner" : "member")
      .setIssuedAt(now).setExpirationTime(now + 600).setProtectedHeader({ alg: "HS512" }).sign(new TextEncoder().encode(key));
  };
  const enter = (database: string, token: string) => open(database, (session) => session.authenticate(token));
  /** 管理员建工作簿；普通成员改自己的资料。 */
  const submit = (session: Surreal) => session.query<[unknown[], unknown[]]>(`CREATE workbook SET name = 'After' RETURN VALUE name;
    UPDATE user SET display_name = <string>rand::uuid() WHERE subject = "member" AND $auth.id = id RETURN VALUE display_name;`).collect()
    .then((results) => results.some((rows) => rows.length > 0));
  const write = (session: Surreal) => submit(session).catch(() => false);
  const alive = async (session: Surreal) => session.query("RETURN 1;").collect().then(() => true, () => false);
  const closed = async (session: Surreal) => {
    for (let i = 0; i < 100; i += 1) { if (!await alive(session)) return true; await Bun.sleep(50); }
    return false;
  };
  /** 撤销按整秒比较签发时间，等过这一秒再签新票。 */
  const nextTicket = () => Bun.sleep(2_100);
  const billing = async () => {
    await db.use({ namespace, database: "_system" });
    const control = await db.query(`SELECT * OMIT last_migration_at, last_migration_error, last_migration_version, updated_at, upgrade_hold FROM workspace:ws_bad;
      RETURN fn::hosted_workspace_write_state(workspace:ws_bad);`).collect();
    await db.use({ namespace, database: "ws_bad" });
    return JSON.stringify([control, await db.query("SELECT * FROM workspace_write_state:current;").collect()]);
  };
  const hold = async (database: string) => {
    await db.use({ namespace, database: "_system" });
    const [[held]] = await db.query<[[unknown]]>("SELECT VALUE upgrade_hold FROM type::record('workspace', $database);", { database }).collect();
    await db.use({ namespace, database });
    const [marker, [version]] = await db.query<[boolean, [number]]>("RETURN record::exists(workspace_write_state:upgrade); SELECT VALUE version FROM schema_version:current;").collect();
    return { held, marker, version };
  };
  try {
    await setPoison("ws_bad", true);
    const badOwner = await ticket("ws_bad", "admin", "Owner"), badMember = await ticket("ws_bad", "participant", "Editor");
    const owner = await enter("ws_bad", badOwner), member = await enter("ws_bad", badMember);
    const other = await enter("ws_a", await ticket("ws_a", "admin", "Owner"));
    const gateway = await open("ws_bad", (session) => session.signin({ namespace, database: "ws_bad", access: "meeting_v2_gateway", variables: { proof: key } }));
    expect(await Promise.all([owner, member, other].map(write))).toEqual([true, true, true]);
    const before = await billing();

    const first = await migrateAllWorkspaces(client, { namespace, loadScripts: failing, holdFailures: true });
    expect(first.held).toEqual(["ws_bad"]);
    expect(first.migrated.map(({ dbName, toVersion }) => [dbName, toVersion]).sort()).toEqual([["ws_a", latest], ["ws_c", latest]]);
    expect(await hold("ws_bad")).toMatchObject({ held: { version: 115, target: latest }, marker: true, version: 115 });
    expect(await hold("ws_a")).toEqual({ held: undefined, marker: false, version: latest });
    expect(await billing()).toBe(before);
    // 成员连接断开、旧票据作废；另一个工作区和会议网关的连接保持，会议照常写入。
    expect(await Promise.all([owner, member].map(closed))).toEqual([true, true]);
    expect(await Promise.all([other, gateway].map(alive))).toEqual([true, true]);
    expect(await write(other)).toBeTrue();
    expect(await gateway.query("CREATE meeting_v2_room:during SET revision = 0, state = {}, expires_at = time::now() + 1h RETURN VALUE revision;").collect()).toEqual([[0]]);
    await expect(enter("ws_bad", badOwner)).rejects.toThrow();
    await expect(enter("ws_bad", badMember)).rejects.toThrow();
    await nextTicket();
    const viewer = await enter("ws_bad", await ticket("ws_bad", "admin", "Viewer"));
    const reader = await enter("ws_bad", await ticket("ws_bad", "participant", "Editor"));
    for (const session of [viewer, reader]) {
      expect((await session.query<[unknown[]]>("SELECT VALUE id FROM workbook;").collect())[0].length).toBeGreaterThan(0);
      expect(await write(session)).toBeFalse();
      await expect(session.query("DEFINE TABLE fixture_ddl;").collect()).rejects.toThrow();
    }

    // 未修好时再次启动：仍只隔离这一个，不影响就绪检查。
    expect((await migrateAllWorkspaces(client, { namespace, loadScripts: failing, holdFailures: true })).held).toEqual(["ws_bad"]);
    expect((await migrateAllWorkspaces(client, { namespace, loadScripts: async () => scripts, readinessOnly: true })).migrated).toEqual([]);

    // 后台重试：没修好就保持原样且不再断开成员；旧版后端不能替新版解除。
    await nextTicket();
    const steady = await enter("ws_bad", await ticket("ws_bad", "admin", "Viewer"));
    expect(await migrateAllWorkspaces(client, { namespace, loadScripts: failing, retryHeld: true })).toMatchObject({ held: ["ws_bad"], migrated: [] });
    await setPoison("ws_bad", false);
    const older = async () => scripts.filter((script) => script.version < latest);
    expect(await migrateAllWorkspaces(client, { namespace, loadScripts: older, retryHeld: true })).toMatchObject({ held: [], migrated: [] });
    expect(await hold("ws_bad")).toMatchObject({ held: { target: latest }, marker: true, version: 115 });
    expect(await alive(steady)).toBeTrue();
    const waiting = await enter("ws_bad", await ticket("ws_bad", "admin", "Viewer"));
    const fixed = await migrateAllWorkspaces(client, { namespace, loadScripts: failing, retryHeld: true });
    expect(fixed).toMatchObject({ held: [], migrated: [{ dbName: "ws_bad", fromVersion: 115, toVersion: latest }] });
    expect(await hold("ws_bad")).toEqual({ held: undefined, marker: false, version: latest });
    expect(await billing()).toBe(before);
    expect(await closed(waiting)).toBeTrue();
    expect(await alive(gateway)).toBeTrue();
    await nextTicket();
    const [resumedOwner, resumedMember] = await Promise.all([enter("ws_bad", await ticket("ws_bad", "admin", "Owner")),
      enter("ws_bad", await ticket("ws_bad", "participant", "Editor"))]);
    expect(await Promise.all([resumedOwner, resumedMember].map(write))).toEqual([true, true]);

    // 同一次启动两个工作区失败：停止发布，本次刚转为只读的那个也恢复原状。
    for (const database of ["ws_a", "ws_c"]) await setPoison(database, true);
    for (const database of names) {
      await db.use({ namespace, database });
      await db.query("UPSERT schema_version:current SET version = 115;").collect();
    }
    await expect(migrateAllWorkspaces(client, { namespace, loadScripts: failing, holdFailures: true })).rejects.toThrow("ws_c");
    for (const database of ["ws_a", "ws_c"]) expect(await hold(database)).toEqual({ held: undefined, marker: false, version: 115 });
    await nextTicket();
    // 停止并恢复会在几秒内连续撤销两次，数据库心跳重放较早那次时，会把之后新登录的连接也断开一次。
    // 因此只在这里、只对「连接被关闭」重连一次；其他错误照样失败。
    // 撤掉条件：数据库重放撤销记录时跳过之后新登录的连接，且本仓库已换用该版本。
    const enterAndWrite = async () => submit(await enter("ws_a", await ticket("ws_a", "admin", "Owner")));
    let reconnects = 0;
    const resumed = await enterAndWrite().catch((error: unknown) => {
      if (!(error instanceof CallTerminatedError || error instanceof ConnectionUnavailableError)) throw error;
      reconnects += 1;
      return enterAndWrite();
    });
    console.info("[upgrade-hold] reconnects after abort", reconnects);
    expect(resumed).toBeTrue();
    // 关闭隔离时，一个失败就停止发布。
    await setPoison("ws_c", false);
    await expect(migrateAllWorkspaces(client, { namespace, loadScripts: failing, holdFailures: false })).rejects.toThrow("ws_a");
    expect(await hold("ws_a")).toMatchObject({ held: undefined, marker: false });
  } finally {
    await Promise.allSettled(clients.map((session) => session.close()));
  }
}, 900_000);

// 大批量旧数据写入与其它独立套件错峰。用例内部的双 origin、并发写入和租约竞争保持原样。
integrationTest("名册收尾 105/109 与续投快照 106/110、计票依据 108/111、归档计票 112、结果更正 113、名册账面活动记录 114、改动历史 115、系统表补齐 116、升级暂停 109/117 附加迁移：旧结构写入与新结构同时正常，回退就绪不降版本", async () => {
  const { loadTemplateScripts } = await import("@surreal-ck/shared/workspace-template");
  const { migrateAllWorkspaces } = await import("./migration-runner");
  const namespace = `settlement_migration_${RUN_ID}`;
  const oldDir = await mkdtemp(join(tmpdir(), "settlement-old-schema-"));
  const next = await createOrigin(namespace);
  const old = await createOrigin(namespace);
  const legacyWorkspaces = ["ws_small", "ws_large"];
  try {
    for (const name of (await readdir(MIGRATIONS_DIR)).filter(x => /^\d{3}-.+\.surql$/u.test(x) && Number(x.slice(0, 3)) <= 104)) {
      await writeFile(join(oldDir, name), await readFile(join(MIGRATIONS_DIR, name)));
    }
    expect((await ensureSystemSchema(next, { namespace, migrationsDir: oldDir })).toVersion).toBe(104);
    // This historical upgrade/rollback contract intentionally ends at 118.
    const scripts = (await loadTemplateScripts({ oidcJwksUrl: env.OIDC_JWKS_URL })).filter(x => x.version <= 118);
    const oldScripts = scripts.filter(x => x.version <= 108);
    await next.query(`DEFINE DATABASE ws_small; DEFINE DATABASE ws_large;
      CREATE workspace:small SET db_name='ws_small',slug='small',name='Small fixture',owner_subject='fixture-small',status='active',quota_migration_state='cleanup_done';
      CREATE workspace:large SET db_name='ws_large',slug='large',name='Large fixture',owner_subject='fixture-large',status='active',quota_migration_state='cleanup_done';`).collect();
    const oldReady = await migrateAllWorkspaces(next, { namespace, loadScripts: async () => oldScripts });
    expect(oldReady.migrated.map(x => x.toVersion)).toEqual([108, 108]);
    for (const [i, database] of legacyWorkspaces.entries()) {
      await next.use({ namespace, database });
      await next.query(`CREATE workbook:demo SET name='Fixture'; DEFINE TABLE ent_demo SCHEMALESS;
        CREATE sheet:demo SET workbook=workbook:demo,label='Fixture',table_name='ent_demo',column_defs=[{key:'name'}];`).collect();
      const count = i === 0 ? 5 : 500;
      for (let n = 0; n < count; n += 100) {
        await next.query("INSERT INTO roster_meeting $items;", { items: Array.from({ length: Math.min(100, count - n) }, (_, j) => ({
          id: new RecordId("roster_meeting", `fixture_${n+j}`), title: "Fixture", scheduled_at: new Date(), roster_sheet: new RecordId("sheet", "demo"),
          display_field: "name", admission: "direct", created_by: "fixture-owner",
        })) }).collect();
      }
    }
    await next.use({ namespace, database: "_system" });
    const systemAt = performance.now();
    expect((await ensureSystemSchema(next, { namespace })).appliedVersions).toEqual([105, 106, 107, 108, 109, 110, 111]);
    console.info("[settlement-migration] system105-111 ms", Math.round(performance.now()-systemAt));
    let current = "_system";
    const ddlMs: Record<string, number> = {};
    const client = { use: async (scope: { namespace: string; database: string }) => { current = scope.database; return next.use(scope); },
      query: async (sql: string, params?: Record<string, unknown>) => {
        if (!sql.includes("DEFINE FIELD IF NOT EXISTS settlement_pending ON TABLE roster_meeting")) return next.query(sql, params).collect();
        // Both independent sessions write the same old table during the actual
        // DDL. Keep the old statement shape unchanged and verify both results.
        await old.use({ namespace, database: current });
        const start = performance.now();
        const oldWrite = old.query(`CREATE roster_meeting:legacy_during SET title='Legacy during upgrade',scheduled_at=time::now(),
          roster_sheet=sheet:demo,display_field='name',admission='direct',created_by='fixture-owner';`).collect();
        const [result] = await Promise.all([next.query(sql, params).collect(), oldWrite]);
        ddlMs[current] = Math.round(performance.now()-start);
        return result;
      } };
    const migrated = await migrateAllWorkspaces(client, { namespace, loadScripts: async () => scripts });
    expect(migrated.migrated.map(x => ({ from: x.fromVersion, to: x.toVersion }))).toEqual([{ from: 108, to: 118 }, { from: 108, to: 118 }]);
    expect(Object.keys(ddlMs).sort()).toEqual(legacyWorkspaces.slice().sort());
    console.info("[settlement-migration] concurrent 109 DDL + legacy write ms", ddlMs);
    await old.use({ namespace, database: "_system" });
    expect((await ensureSystemSchema(old, { namespace, migrationsDir: oldDir, readinessOnly: true })).appliedVersions).toEqual([]);
    expect(await readStoredVersion(old)).toBe(111);
    expect((await migrateAllWorkspaces(old, { namespace, readinessOnly: true, loadScripts: async () => oldScripts })).migrated).toEqual([]);
    for (const database of legacyWorkspaces) {
      await old.use({ namespace, database });
      expect(await old.query("SELECT VALUE version FROM schema_version:current;").collect()).toEqual([[118]]);
      expect(await old.query("UPDATE roster_meeting:legacy_during SET status='closed' RETURN VALUE status;").collect()).toEqual([["closed"]]);
    }
    // Separate real TiKV sessions compete for the same protected receipt.
    const { RosterSettlementStore } = await import("../meeting/roster-settlement");
    const makeStore = (origin: Surreal) => new RosterSettlementStore(async (sql, vars) => {
      const session = await origin.forkSession();
      try { await session.use({ namespace, database: "_system" }); return await session.query(sql, vars).collect(); }
      finally { await session.closeSession(); }
    });
    const first = makeStore(next), second = makeStore(old), database = "ws_small", meeting = "roster_meeting:fixture_0", room = "fixture-room";
    const startProof = await first.reserveStart(database, meeting);
    await first.registerRoom(database, meeting, startProof, room);
    await next.use({ namespace, database });
    await next.query("UPDATE roster_meeting:fixture_0 SET room_id=$room;", { room }).collect();
    await first.confirmStart(database, meeting, startProof, room, { roster: { id: "sheet:demo", table: "ent_demo" } });
    const [one, two] = await Promise.all([first.requestClose(database, meeting, room, "fixture-one"), second.requestClose(database, meeting, room, "fixture-two")]);
    expect(String(one.closed_at)).toBe(String(two.closed_at));
    expect(one.closed_by).toBe(two.closed_by);
    const leases = await Promise.all([first.claim(one), second.claim(two)]);
    expect(leases.filter(Boolean)).toHaveLength(1);

    // 旧后端写表决时，两个新后端同时采集；只留下一个自洽版本，重复迁移不改变它。
    const ballotMeeting = "roster_meeting:fixture_1", ballotRoom = "ballot-room";
    const ballotProof = await first.reserveStart(database, ballotMeeting);
    await first.registerRoom(database, ballotMeeting, ballotProof, ballotRoom);
    await next.use({ namespace, database });
    await next.query("UPDATE roster_meeting:fixture_1 SET room_id=$room; CREATE ent_demo:one SET name='Fixture voter';", { room: ballotRoom }).collect();
    await first.confirmStart(database, ballotMeeting, ballotProof, ballotRoom, { roster: { id: "sheet:demo", table: "ent_demo" } });
    await old.use({ namespace, database });
    await old.query(`CREATE roster_meeting_poll:fixture SET meeting=roster_meeting:fixture_1,title='Fixture poll',version='v1',
      deadline=time::now()+1h,options=[{key:'yes',label:'Yes'},{key:'no',label:'No'}],allow_change=false;`).collect();
    const captures = await Promise.all([first.ballots.capture(database, ballotMeeting), second.ballots.capture(database, ballotMeeting)]);
    expect(captures).toContain("written");
    const readSnapshot = async () => {
      await next.use({ namespace, database: "_system" });
      const [[control]] = await next.query<[[{ digest: string; revision: number }]]>("SELECT digest, revision FROM roster_meeting_ballot_snapshot;").collect();
      await next.use({ namespace, database });
      const [[matches]] = await next.query<[[boolean]]>("SELECT VALUE crypto::sha256(content) = $digest FROM roster_meeting_ballot_snapshot;", { digest: control.digest }).collect();
      return { ...control, matches };
    };
    const captured = await readSnapshot();
    expect(captured).toMatchObject({ revision: 1, matches: true });
    for (const [scope, path] of [["_system", "106-roster-ballot-snapshot.surql"], ["_system", "107-roster-ballot-alert.surql"], ["_system", "108-roster-ballot-basis.surql"],
      ["_system", "110-test-workspace-quota-attempt-teardown.surql"],
      ["_system", "109-workspace-upgrade-hold.surql"], [database, "../workspace-template/117-workspace-upgrade-hold.surql"],
      [database, "../workspace-template/111-roster-ballot-basis.surql"], [database, "../workspace-template/112-roster-archive-tally.surql"],
      [database, "../workspace-template/113-roster-result-correction.surql"], [database, "../workspace-template/114-claims-record-activity.surql"], [database, "../workspace-template/115-claims-change-history.surql"],
      [database, "../workspace-template/116-system-table-reconcile.surql"],
      [database, "../workspace-template/110-roster-ballot-snapshot.surql"]] as const) {
      await next.use({ namespace, database: scope });
      await next.query(await readFile(join(MIGRATIONS_DIR, path), "utf8")).collect();
    }
    expect(await readSnapshot()).toEqual(captured);
    expect(await second.ballots.capture(database, ballotMeeting)).toBe("unchanged");

    // 一万人名册在 TiKV 上的采集耗时。只记录数值，不设时限断言。
    await next.use({ namespace, database });
    for (let start = 0; start < 9_999; start += 1_000) {
      await next.query("INSERT INTO ent_demo $rows RETURN NONE;", { rows: Array.from({ length: Math.min(1_000, 9_999 - start) }, (_, index) => ({
        id: new RecordId("ent_demo", `n${start + index}`), name: `Synthetic voter ${start + index}` })) }).collect();
    }
    const captureMs: Record<string, number> = {};
    for (const [step, change, outcome] of [["full", "", "written"], ["unchanged", "", "unchanged"],
      ["one", "UPDATE ent_demo:n5000 SET name = 'Changed';", "written"]] as const) {
      if (change) await next.query(change).collect();
      const at = performance.now();
      expect(await first.ballots.capture(database, ballotMeeting)).toBe(outcome);
      captureMs[step] = Math.round(performance.now() - at);
    }
    console.info("[ballot-snapshot] 10000 voters on storage backend ms", JSON.stringify(captureMs));

    // 到期后两个后端同时保留计票依据：只留下一份，续费后刷新快照不改变它。夹具直接替换期限判定。
    const authority = async (value: string) => {
      await next.use({ namespace, database: "_system" });
      await next.query(`DEFINE FUNCTION OVERWRITE fn::roster_settlement_authority($workspace: record<workspace>) { RETURN ${value}; };`).collect();
    };
    await authority(`{ normal: false, cutoff: d'${new Date().toISOString()}' }`);
    const basisAt = performance.now();
    expect(await Promise.all([first.ballots.preserve(database, ballotMeeting), second.ballots.preserve(database, ballotMeeting)])).toEqual([false, false]);
    console.info("[ballot-basis] 10000 voters preserve ms", Math.round(performance.now() - basisAt));
    const basisCounts = async () => {
      const counts: number[] = [];
      for (const [scope, table] of [["_system", "roster_meeting_ballot_basis"], [database, "roster_meeting_ballot_basis"], [database, "roster_meeting_ballot_basis_part"]] as const) {
        await next.use({ namespace, database: scope });
        counts.push((await next.query<[unknown[]]>("SELECT VALUE id FROM type::table($table);", { table }).collect())[0].length);
      }
      return counts;
    };
    expect(await basisCounts()).toEqual([1, 1, 64]);
    await authority("{ normal: true }");
    await next.use({ namespace, database });
    await next.query("UPDATE ent_demo:n1 SET name = 'After renewal';").collect();
    expect(await first.ballots.capture(database, ballotMeeting)).toBe("written");
    expect(await basisCounts()).toEqual([1, 1, 64]);
  } finally { await rm(oldDir, { recursive: true, force: true }); }
}, 900_000);

independentTest("工作区118退休收据：旧数据、DDL后检查点前中断、独立会话续迁及重启", async () => {
  const { loadTemplateScripts } = await import("@surreal-ck/shared/workspace-template");
  const { migrateAllWorkspaces } = await import("./migration-runner");
  const namespace=`retirement_receipt_${RUN_ID}`;
  const database="ws_retirement_118";
  const first=await createOrigin(namespace);
  await ensureSystemSchema(first,{namespace});
  await first.query(`DEFINE DATABASE ${database};
    CREATE workspace:retirement SET db_name=$database,slug=$database,name='Synthetic migration fixture',
      owner_subject='fixture-owner',status='active',quota_migration_state='cleanup_done';`,{database}).collect();
  // Preserve the exact 117→118 interrupted retirement-receipt scenario.
  const scripts=(await loadTemplateScripts({oidcJwksUrl:env.OIDC_JWKS_URL})).filter(x=>x.version<=118);
  expect(scripts.at(-1)?.version).toBe(118);
  const baseline=await migrateAllWorkspaces(first,{namespace,loadScripts:async()=>scripts.filter(x=>x.version<=117)});
  expect(baseline.migrated.map(({toVersion})=>toVersion)).toEqual([117]);
  await first.use({namespace,database});
  await first.query(`CREATE user:owner SET email='owner@example.invalid',subject='fixture-owner',kind='human',is_admin=true;
    CREATE user:pending SET email='pending@example.invalid',subject='fixture-pending',kind='virtual',virtual_profile={};
    CREATE user:staff SET email='staff@example.invalid',subject='fixture-staff',kind='virtual',virtual_profile={status:'active'};
    CREATE user:paused SET email='paused@example.invalid',subject='fixture-paused',kind='virtual',virtual_profile={status:'paused'};
    CREATE user:legacy SET email='legacy@example.invalid',subject='fixture-legacy',kind='virtual',virtual_profile={status:'retired'},disabled_at=d'2025-01-01T00:00:00Z';
    CREATE workbook:retained SET name='Synthetic pre-existing workbook';`).collect();
  const snapshot=async (db:Surreal)=>JSON.stringify(await db.query(`SELECT id,email,subject,kind,is_admin,virtual_profile,disabled_at FROM user ORDER BY id;
    SELECT id,name FROM workbook:retained; SELECT count() AS n FROM employee_credential GROUP ALL;`).collect());
  const version=async(db:Surreal)=>await db.query("SELECT VALUE version FROM schema_version:current;").collect();
  const fields=async(db:Surreal)=>{
    const [user,receipt,inventory]=await db.query<[Record<string,unknown>,Record<string,unknown>,Record<string,unknown>]>(
      "INFO FOR TABLE user; INFO FOR TABLE employee_retirement_receipt; INFO FOR DB;").collect();
    return {user:Object.fromEntries(Object.entries(user.fields as Record<string,unknown>).filter(([name])=>name.includes("retirement_"))),receipt:receipt.fields,
      table:(inventory.tables as Record<string,unknown>).employee_retirement_receipt};
  };
  const before=await snapshot(first);
  let ddlFinished=false,interrupted=0;
  const interruption=new Error("synthetic checkpoint interruption");
  const interruptedClient={use:(scope:{namespace:string;database:string})=>first.use(scope),
    query:async(sql:string,params?:Record<string,unknown>)=>{
      if(params?.version===118&&sql.startsWith("UPSERT schema_version:current")){
        expect(ddlFinished).toBeTrue();interrupted++;throw interruption;
      }
      const result=await first.query(sql,params).collect();
      if(sql.includes("DEFINE TABLE IF NOT EXISTS employee_retirement_receipt"))ddlFinished=true;
      return result;
    }};
  const failure=await migrateAllWorkspaces(interruptedClient,{namespace,loadScripts:async()=>scripts,holdFailures:false}).then(()=>null,(error:unknown)=>error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toBe(`workspace migration failed on ${database} (0/1 migrated before failure)`);
  expect((failure as Error).cause).toBe(interruption);
  expect(interrupted).toBe(1);
  const inspect=await createOrigin(namespace);await inspect.use({namespace,database});
  expect(await version(inspect)).toEqual([[117]]);
  const applied=await fields(inspect);
  expect(Object.keys(applied.user).sort()).toEqual(["virtual_profile.retirement_id","virtual_profile.retirement_source"]);
  for(const definition of Object.values(applied.user)) expect(String(definition)).toMatch(/FOR create, update NONE|FOR create NONE, FOR update NONE/);
  expect(Object.keys(applied.receipt as Record<string,unknown>).sort()).toEqual(["employee","outcome","retirement_id","source","verified_at"]);
  expect(String(applied.table)).toContain("PERMISSIONS NONE");
  expect(await snapshot(inspect)).toBe(before);
  expect(await inspect.query("SELECT id FROM employee_retirement_receipt;").collect()).toEqual([[]]);
  const resumed=await createOrigin(namespace);
  const done=await migrateAllWorkspaces(resumed,{namespace,loadScripts:async()=>scripts,holdFailures:false});
  expect(done.migrated.map(({fromVersion,toVersion})=>[fromVersion,toVersion])).toEqual([[117,118]]);
  await inspect.use({namespace,database});expect(await version(inspect)).toEqual([[118]]);expect(await fields(inspect)).toEqual(applied);expect(await snapshot(inspect)).toBe(before);
  const [checkpoint]=await inspect.query("SELECT version,applied_at FROM schema_version:current;").collect();
  const reboot=await createOrigin(namespace);let writes=0,summaryWrites=0;
  const rebootClient={use:(scope:{namespace:string;database:string})=>reboot.use(scope),query:async(sql:string,params?:Record<string,unknown>)=>{
    if(sql.includes("DEFINE TABLE IF NOT EXISTS employee_retirement_receipt")||(sql.startsWith("UPSERT schema_version:current")&&params?.version===118))writes++;
    if(sql.includes("last_migration_version = $version")&&params?.version===118)summaryWrites++;
    return reboot.query(sql,params).collect();
  }};
  expect((await migrateAllWorkspaces(rebootClient,{namespace,loadScripts:async()=>scripts,holdFailures:false})).migrated).toEqual([]);
  expect(writes).toBe(0);expect(summaryWrites).toBe(1);await reboot.use({namespace,database});expect(await version(reboot)).toEqual([[118]]);
  expect((await reboot.query("SELECT version,applied_at FROM schema_version:current;").collect())[0]).toEqual(checkpoint);expect(await snapshot(reboot)).toBe(before);
  console.info("[employee-retirement-migration] 117 DDL committed / checkpoint interrupted / 118 resumed / restart skipped; existing rows unchanged");
},900_000);


independentTest("成员清理附加定义在检查点前中断后可恢复，旧记录不补写", async () => {
  const namespace=`member_cleanup_upgrade_${RUN_ID}`;
  const oldDir=await mkdtemp(join(tmpdir(),"member-cleanup-schema-"));
  const old=await createOrigin(namespace);
  try {
    for(const name of (await readdir(MIGRATIONS_DIR)).filter(x=>/^\d{3}-.+\.surql$/u.test(x)&&Number(x.slice(0,3))<=110))
      await writeFile(join(oldDir,name),await readFile(join(MIGRATIONS_DIR,name)));
    expect((await ensureSystemSchema(old,{namespace,migrationsDir:oldDir})).toVersion).toBe(110);
    await old.query(`
      CREATE test_subject:active_fixture SET subject='fixture-active',email='active@example.invalid',origin='test-kit:fixture',
        expires_at=time::now()+2d;
      CREATE test_subject:old_claim SET subject='fixture-legacy',email='legacy@example.invalid',origin='test-kit:fixture',
        expires_at=time::now()+2d,purge_in_progress=true,purge_manifest=[];
      CREATE ops_invitation:old_receipt SET idempotency_key='test-kit:old-receipt',operator_subject='fixture',
        authorized_capability='test.provision',email='old@example.invalid',display_name='Synthetic fixture',
        workspace_slug='fixture-old',workspace_name='Synthetic fixture',plan_key='trial',reason='Synthetic fixture',
        request_digest='fixture-digest',status='completed',idp_user_id='fixture-old',test_kit_purged_at=time::now();
      CREATE workspace:member_fixture SET slug='fixture-workspace',name='Synthetic workspace',db_name='ws_member_fixture',
        owner_subject='fixture-active',status='active',test_origin='test-kit:fixture',test_expires_at=time::now()+2d;
      CREATE user_workspace_index:member_fixture SET subject='fixture-active',email='active@example.invalid',
        workspace=workspace:member_fixture,db_name='ws_member_fixture',role='admin';
      DEFINE DATABASE ws_member_fixture;
    `).collect();
    await old.use({namespace,database:"ws_member_fixture"});
    await old.query("DEFINE TABLE fixture_note SCHEMALESS; CREATE fixture_note:existing SET text='synthetic existing row';").collect();
    await old.use({namespace,database:"_system"});
    const snapshot=async (db:Surreal)=>{
      await db.use({namespace,database:"_system"});
      const system=JSON.stringify(await db.query(`
        SELECT * FROM test_subject ORDER BY id;
        SELECT * FROM ops_invitation:old_receipt;
        SELECT * FROM workspace:member_fixture;
        SELECT * FROM user_workspace_index:member_fixture;
      `).collect());
      await db.use({namespace,database:"ws_member_fixture"});
      const content=JSON.stringify(await db.query("SELECT * FROM fixture_note:existing;").collect());
      await db.use({namespace,database:"_system"});
      return {system,content};
    };
    const before=await snapshot(old);
    const fields=async (db:Surreal)=>{
      const [subject,invite]=await db.query<[{fields:Record<string,unknown>},{fields:Record<string,unknown>}]>(
        "INFO FOR TABLE test_subject; INFO FOR TABLE ops_invitation;").collect();
      return {member:subject.fields.purge_member_manifest,ref:subject.fields["purge_member_manifest.*.ref"],
        database:subject.fields["purge_member_manifest.*.database"],receipt:invite.fields.test_kit_member_cleanup_at};
    };
    expect(await fields(old)).toEqual({member:undefined,ref:undefined,database:undefined,receipt:undefined});
    const interrupted=await createOrigin(namespace);
    let interruptedCheckpoint=0, actualDdl=0;
    const wrapper={
      use:(scope:{namespace:string;database:string})=>interrupted.use(scope),
      async query(sql:string,params?:Record<string,unknown>){
        if(params?.version===111&&sql.includes("UPSERT _system_schema_version:current")){
          interruptedCheckpoint++;
          throw new Error("fixture interruption before migration checkpoint");
        }
        const result=await interrupted.query(sql,params).collect();
        if(sql.includes("DEFINE FIELD IF NOT EXISTS purge_member_manifest")||sql.includes("DEFINE FIELD IF NOT EXISTS test_kit_member_cleanup_at")) actualDdl++;
        return result;
      }
    };
    await expect(ensureSystemSchema(wrapper,{namespace})).rejects.toThrow("fixture interruption before migration checkpoint");
    expect(actualDdl).toBeGreaterThan(0);
    expect(interruptedCheckpoint).toBe(1);
    await interrupted.close();
    const inspect=await createOrigin(namespace);
    expect(await readStoredVersion(inspect)).toBe(110);
    const actualDefinitions=await fields(inspect);
    expect(Object.values(actualDefinitions).every(x=>typeof x==="string"&&x.length>0)).toBeTrue();
    expect(await snapshot(inspect)).toEqual(before);
    // Independent session replays real IF NOT EXISTS DDL and commits checkpoint 111.
    const resumed=await createOrigin(namespace);
    expect(await ensureSystemSchema(resumed,{namespace})).toEqual({fromVersion:110,toVersion:111,appliedVersions:[111]});
    expect(await readStoredVersion(inspect)).toBe(111);
    expect(await fields(inspect)).toEqual(actualDefinitions);
    expect(await snapshot(inspect)).toEqual(before);
    // No historical evidence is inferred; a normal restart must only read the checkpoint.
    const reboot=await createOrigin(namespace);
    let writes=0;
    const rebootResult=await ensureSystemSchema({
      use:scope=>reboot.use(scope),
      async query(sql,params) {
        if(sql.includes("DEFINE FIELD IF NOT EXISTS purge_member_manifest")||params?.version===111) writes++;
        return reboot.query(sql,params).collect();
      },
    },{namespace});
    expect(rebootResult).toEqual({fromVersion:111,toVersion:111,appliedVersions:[]});
    expect(writes).toBe(0);
    expect(await snapshot(reboot)).toEqual(before);
  } finally {await rm(oldDir,{recursive:true,force:true});}
},180_000);
