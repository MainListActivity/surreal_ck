import { expect, test } from "bun:test";
import { AlreadyExistsError } from "surrealdb";
import { readdir } from "node:fs/promises";
import { startupMigrationBudget, startupMigrationProgressReader, withStartupMigrationReadiness, StartupMigrationReadinessError } from "./startup-migration-readiness";

function fixture({ releaseAt = Infinity, progress = (at: number) => new Map([["system", Math.floor(at / 30_000)]]), verify = async () => {} } = {}) {
  let at = 0;
  let lease: string | undefined = "startup-holder";
  let writes = 0;
  let acquisitions = 0;
  let migrations = 0;
  let verified = 0;
  const progressLogs: number[] = [];
  const db = {
    async query(sql: string) {
      if (sql.startsWith("CREATE")) { acquisitions++; throw new AlreadyExistsError("held"); }
      if (sql.startsWith("DELETE")) { writes++; throw new Error("unexpected mutation"); }
      if (sql.startsWith("SELECT")) return [lease === undefined ? [] : [{ owner: lease }]];
      throw new Error("unexpected query");
    },
  };
  const run = () => withStartupMigrationReadiness(db, async () => { migrations++; }, async () => { verified++; await verify(); }, {
    ...startupMigrationBudget(0, false),
    now: () => at, leaseNow: () => at,
    wait: async ms => { at += ms; if (at >= releaseAt) lease = undefined; },
    readProgress: async () => progress(at),
    log: snapshot => progressLogs.push(snapshot.systemVersion),
  });
  return { run, state: () => ({ at, lease, acquisitions, writes, migrations, verified, progressLogs }) };
}

test("observed committed progress survives the original lease deadline without reacquiring", async () => {
  const f = fixture({ releaseAt: 145_000 });
  await f.run();
  expect(f.state()).toMatchObject({ at: 145_000, lease: undefined, acquisitions: 1, writes: 0, migrations: 0, verified: 1 });
  expect(f.state().progressLogs).toContain(4);
});

test("a registered holder with no checkpoint progress fails within exactly 90 seconds", async () => {
  const f = fixture({ progress: () => new Map([["system", 17]]) });
  await expect(f.run()).rejects.toMatchObject({ reason: "no-progress" });
  expect(f.state()).toMatchObject({ at: 90_000, lease: "startup-holder", writes: 0, migrations: 0, verified: 0 });
});

test("continued progress cannot extend the absolute deployment budget", async () => {
  const f = fixture();
  await expect(f.run()).rejects.toMatchObject({ reason: "deadline" });
  expect(f.state()).toMatchObject({ at: 180_000, lease: "startup-holder", acquisitions: 1, writes: 0, migrations: 0, verified: 0 });
  expect(startupMigrationBudget(100, true)).toEqual({ waitUntil: 260_100, readyUntil: 305_100 });
  expect(startupMigrationBudget(100, false)).toEqual({ waitUntil: 180_100, readyUntil: 225_100 });
});

test("new inventory and repeated values are not progress; old high water cannot be reset", async () => {
  const f = fixture({ progress: at => new Map([["system", 5], [`workspace:synthetic-${at}`, 100]]) });
  await expect(f.run()).rejects.toMatchObject({ reason: "no-progress" });
  expect(f.state()).toMatchObject({ at: 90_000, verified: 0, writes: 0 });
  const regressed = fixture({ progress: at => new Map([["system", at < 5_000 ? 5 : 4]]) });
  await expect(regressed.run()).rejects.toMatchObject({ reason: "regression" });
  expect(regressed.state()).toMatchObject({ at: 5_000, verified: 0, writes: 0 });
});

test("actual workspace or content checkpoint progress extends waiting independently", async () => {
  const f = fixture({ releaseAt: 145_000, progress: at => new Map([["system", 111], ["content", Math.min(3, Math.floor(at / 30_000))], ["workspace:synthetic", Math.floor(at / 50_000)]]) });
  await f.run();
  expect(f.state()).toMatchObject({ verified: 1, acquisitions: 1, migrations: 0, writes: 0 });
});

test("release is not proof of migration readiness; verification failure is fatal", async () => {
  const f = fixture({ releaseAt: 20_000, verify: async () => { throw new Error("schema is not ready"); } });
  await expect(f.run()).rejects.toMatchObject({ reason: "unverified" });
  expect(f.state()).toMatchObject({ verified: 1, migrations: 0, writes: 0 });
});

test("unavailable/malformed progress is not evidence of advancement", async () => {
  const f = fixture({ progress: () => { throw new Error("database disconnected"); } });
  await expect(f.run()).rejects.toBeInstanceOf(StartupMigrationReadinessError);
  expect(f.state()).toMatchObject({ writes: 0, migrations: 0, verified: 0 });
  const malformed = fixture({ progress: () => new Map([["system", NaN]]) });
  await expect(malformed.run()).rejects.toMatchObject({ reason: "unverified" });
});

test("owner path remains the same and never observes its own checkpoints", async () => {
  let held: unknown;
  let observed = 0;
  const db = { async query(sql: string, params?: Record<string, unknown>) {
    if (sql.startsWith("CREATE")) held = params?.owner;
    else if (sql.startsWith("DELETE")) { expect(params?.owner).toBe(held); held = undefined; }
    else throw new Error("unexpected read");
    return [[]];
  } };
  await withStartupMigrationReadiness(db, async lease => { expect(lease.owner).toBe(held); }, async () => { throw new Error("unexpected readiness"); }, {
    ...startupMigrationBudget(0, false), readProgress: async () => { observed++; return new Map(); },
  });
  expect(held).toBeUndefined();
  expect(observed).toBe(0);
});

test("reader uses persisted checkpoints including held workspaces, ignores removed/provisioning databases, and closes its own session", async () => {
  const systemVersion = (await readdir(new URL("../../../shared/sql/system/", import.meta.url)))
    .filter(file => /^\d{3}-.+\.surql$/u.test(file)).length;
  const uses: string[] = [];
  let closed = 0;
  const queries: string[] = [];
  const read = startupMigrationProgressReader(async () => ({
    async use(scope) { uses.push(scope.database); },
    async query(sql) {
      queries.push(sql);
      if (sql.includes("_system_schema_version")) return [[systemVersion]];
      if (sql === "INFO FOR NS;") return [{ databases: { _system: "", platform_content: "", ws_ready: "", ws_held: "", ws_provision: "" } }];
      if (sql.includes("FROM workspace;")) return [[{ db_name: "ws_ready" }, { db_name: "ws_held", upgrade_hold: {} }, { db_name: "ws_missing" }, { db_name: "ws_provision", status: "provisioning" }]];
      if (sql.includes("platform_content_schema_version")) return [[13]];
      if (sql.includes("schema_version:current")) return [[uses.at(-1) === "ws_held" ? 115 : 118]];
      throw new Error("unknown query");
    },
    async closeSession() {},
  }), "synthetic", "platform_content", async session => { await session.closeSession(); closed++; });
  const result = await read(new AbortController().signal);
  expect([...result]).toEqual([["system", systemVersion], ["content", 13], ["workspace:ws_ready", 118], ["workspace:ws_held", 115]]);
  expect(uses).toEqual(["_system", "platform_content", "ws_ready", "ws_held"]);
  expect(queries.every(sql => sql.startsWith("SELECT") || sql.startsWith("INFO"))).toBeTrue();
  expect(closed).toBe(1);
});

test("unknown lease ownership read fails closed without a second acquire or delete", async () => {
  let creates = 0;
  let writes = 0;
  const db = { async query(sql: string) {
    if (sql.startsWith("CREATE")) { creates++; throw new AlreadyExistsError("held"); }
    if (sql.startsWith("DELETE")) { writes++; throw new Error("unexpected write"); }
    throw new Error("read unavailable");
  } };
  await expect(withStartupMigrationReadiness(db, async () => { throw new Error("unexpected migration"); }, async () => { throw new Error("unexpected readiness"); }, {
    ...startupMigrationBudget(performance.now(), false),
    readProgress: async () => new Map([["system", 1]]),
  })).rejects.toMatchObject({ reason: "unverified" });
  expect(creates).toBe(1);
  expect(writes).toBe(0);
});

test("verification that overruns its absolute ready deadline cannot make a contender ready", async () => {
  let at = 0;
  let created = 0;
  const db = { async query(sql: string) {
    if (sql.startsWith("CREATE")) { created++; throw new AlreadyExistsError("held"); }
    if (sql.startsWith("SELECT")) return [[]];
    throw new Error("unexpected write");
  } };
  await expect(withStartupMigrationReadiness(db, async () => { throw new Error("unexpected migration"); }, async () => { at = 225_001; }, {
    ...startupMigrationBudget(0, false), now: () => at, leaseNow: () => at,
    readProgress: async () => new Map([["system", 1]]),
  })).rejects.toMatchObject({ reason: "deadline" });
  expect(created).toBe(1);
});
