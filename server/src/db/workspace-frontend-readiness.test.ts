import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import {
  checkWorkspaceFrontendReadiness, createFrontendReadinessReceipt, publicFrontendReadiness, waitForWorkspaceFrontendReadiness,
  FRONTEND_PROVISIONING_WAIT_MS, FRONTEND_PROVISIONING_POLL_MS,
  type FrontendReadinessSource,
} from "./workspace-frontend-readiness";

const workspace = (database: string, status = "active", paused = false) => ({
  id: new RecordId("workspace", database), db_name: database, status, paused, teardown: false,
});
const reserve = (database: string, ready = true) => ({
  id: new RecordId("workspace_reserve", database), db_name: database, physical_id: 103,
  marker: "fixture-reserve", version: 119, ready,
});
const inventory = (workspaces = [workspace("ws_fixture_live"), workspace("ws_fixture_archived", "archived")],
  reserves = [reserve("ws_fixture_reserve")]) => [workspaces, reserves, { databases: [
  { name: "_system", id: 1 }, { name: "content", id: 2 }, { name: "ws_fixture_live", id: 101 },
  { name: "ws_fixture_archived", id: 102 }, { name: "ws_fixture_reserve", id: 103, comment: "fixture-reserve" },
  { name: "separate_empty", id: 104 },
] }, { tables: { workspace: "definition", workspace_reserve: "definition" } }];
const excluded = ["_system", "content"];
function source(before: unknown, after = before, versions: Record<string, { version: unknown; seal?: unknown }> = {}) {
  const reads: string[] = [];
  let scans = 0;
  const adapter: FrontendReadinessSource = {
    async readInventory() { return scans++ === 0 ? before : after; },
    async readDatabase(db) { reads.push(db); return versions[db] ?? { version: 119, seal: 119 }; },
  };
  return { adapter, reads };
}
test("the verified catalog includes archived and ready reserve, excludes independent databases", async () => {
  const f = source(inventory());
  const result = await checkWorkspaceFrontendReadiness(f.adapter, 119, excluded);
  expect(result.pass).toBe(true);
  expect(f.reads).toEqual(["ws_fixture_live","ws_fixture_archived","ws_fixture_reserve"]);
  const publicResult = publicFrontendReadiness(result);
  expect(publicResult.counts).toEqual({ workspaces: 2, reserves: 1, checked: 3, paused: 0, blocked: 0,
    ignoredUnregistered: 1, minimumObserved: 119, maximumObserved: 119 });
  expect(JSON.stringify(publicResult)).not.toContain("ws_fixture");
  expect(JSON.stringify(publicResult)).not.toContain("fixture-reserve");
  const receipt = createFrontendReadinessReceipt(result, { sha: "a".repeat(40), deploymentId: "123-2" }, new Date("2026-01-02T03:04:05Z"));
  expect(receipt).toMatchObject({ format: "workspace-frontend-readiness-v1", targetSha: "a".repeat(40),
    deploymentId: "123-2", generatedAt: "2026-01-02T03:04:05.000Z", pass: true });
});
test("paused workspaces are read and evaluated by their actual version; reserve mismatch is blocked", async () => {
  const names = inventory([workspace("ws_fixture_live","active",true)]);
  const f = source(names, names, { ws_fixture_live: { version: 118 }, ws_fixture_reserve: { version: 118, seal: 119 } });
  const result = await checkWorkspaceFrontendReadiness(f.adapter, 119, excluded);
  expect(f.reads).toEqual(["ws_fixture_live","ws_fixture_reserve"]);
  expect(result.pass).toBe(false);
  expect(result.databases[0]).toMatchObject({ paused: true, actualVersion: 118, issues: ["below-minimum"] });
  expect(result.databases[1]!.issues).toEqual(["below-minimum","reserve-version-mismatch"]);
  expect(publicFrontendReadiness(result).counts.paused).toBe(1);
  const alreadyCurrent = await checkWorkspaceFrontendReadiness(source(names).adapter, 119, excluded);
  expect(alreadyCurrent.pass).toBe(true);
  expect(alreadyCurrent.databases[0]).toMatchObject({ paused: true, actualVersion: 119, issues: [] });
});
test("unknown, unreadable, missing and pending registrations fail closed", async () => {
  const v = inventory([workspace("ws_fixture_live","provisioning"), workspace("ws_fixture_archived"), workspace("ws_missing")], [reserve("ws_fixture_reserve",false)]);
  const f = source(v, v, { ws_fixture_archived: { version: null } });
  const baseRead = f.adapter.readDatabase;
  f.adapter.readDatabase = async (db, marker) => { if (db === "ws_fixture_live") throw new Error("private detail"); return baseRead(db, marker); };
  const result = await checkWorkspaceFrontendReadiness(f.adapter, 119, excluded);
  expect(result.pass).toBe(false);
  expect(result.databases[0]!.issues).toEqual(["pending-registration","read-failed"]);
  expect(result.databases[1]!.issues).toEqual(["version-unconfirmed"]);
  expect(result.databases[2]!.issues).toEqual(["implicated-database-missing"]);
  expect(result.databases[3]!.issues).toContain("pending-registration");
  expect(JSON.stringify(publicFrontendReadiness(result))).not.toContain("private detail");
});
test("same-size replaced registration or physical identity changes the catalog digest", async () => {
  const before = inventory(), after = inventory([workspace("ws_fixture_live"), workspace("ws_fixture_archived","active",true)]);
  const one = await checkWorkspaceFrontendReadiness(source(before, after).adapter, 119, excluded);
  expect(one.stable).toBe(false); expect(one.issues).toContain("inventory-changed"); expect(one.pass).toBe(false);
  const replacement = inventory();
  (replacement[2] as { databases: { id: number }[] }).databases[2]!.id = 999;
  const two = await checkWorkspaceFrontendReadiness(source(before, replacement).adapter, 119, excluded);
  expect(two.pass).toBe(false); expect(two.issues).toContain("inventory-changed");
});
test("catalog with missing table, duplicate name or false identity cannot pass", async () => {
  const missing = inventory(); missing[3] = { tables: { workspace: "definition" } };
  expect((await checkWorkspaceFrontendReadiness(source(missing).adapter, 119, excluded)).issues).toEqual(["inventory-unreadable"]);
  const duplicate = inventory([workspace("ws_fixture_live"), workspace("ws_fixture_live")]);
  expect((await checkWorkspaceFrontendReadiness(source(duplicate).adapter, 119, excluded)).databases[0]!.issues).toEqual(["duplicate-registration"]);
  const wrongIdentity = inventory();
  (wrongIdentity[2] as { databases: { comment?: string }[] }).databases[4]!.comment = "different";
  const f = source(wrongIdentity);
  const result = await checkWorkspaceFrontendReadiness(f.adapter, 119, excluded);
  expect(result.pass).toBe(false);
  expect(result.databases[2]!.issues).toEqual(["physical-identity-mismatch"]);
  expect(f.reads).not.toContain("ws_fixture_reserve");
  await expect(checkWorkspaceFrontendReadiness(source(inventory()).adapter, 118, excluded)).rejects.toThrow("invalid minimum");
});

const initial = () => inventory([workspace("ws_fixture_live"), workspace("ws_fixture_archived", "provisioning")], [
  { ...reserve("ws_fixture_reserve", false), id: new RecordId("workspace_reserve", "builder") },
]);
const buildVersions = { ws_fixture_archived: { version: 91 }, ws_fixture_reserve: { version: 91 } };
type Round = { before: unknown; after?: unknown; versions?: Record<string, { version: unknown; seal?: unknown }>; unavailable?: string[] };
function waitingFixture(rounds: Round[], maxWaitMs = 30_000, pollMs = 10_000) {
  let scans = 0, now = 0;
  const readings: string[][] = [];
  const waits: number[] = [];
  const adapter: FrontendReadinessSource = {
    async readInventory() {
      const index = Math.floor(scans / 2);
      const round = rounds[Math.min(index, rounds.length - 1)]!;
      if (scans++ % 2 === 0) { readings.push([]); return round.before; }
      return round.after ?? round.before;
    },
    async readDatabase(name) {
      const round = rounds[Math.min(readings.length - 1, rounds.length - 1)]!;
      readings.at(-1)!.push(name);
      if (round.unavailable?.includes(name)) throw new Error("private fixture failure");
      return round.versions?.[name] ?? { version: 119, seal: 119 };
    },
  };
  const run = () => waitForWorkspaceFrontendReadiness(adapter, 119, excluded, {
    maxWaitMs, pollMs, now: () => now,
    sleep: async ms => { waits.push(ms); now += ms; },
  });
  return { adapter, run, readings, waits, scans: () => scans };
}

test("normal provisioning uses a new complete and stable verification after finishing", async () => {
  const old = await checkWorkspaceFrontendReadiness(source(initial(), initial(), buildVersions).adapter, 119, excluded);
  expect(old.pass).toBe(false);
  expect(publicFrontendReadiness(old).issues["pending-registration"]).toBe(2);
  const f = waitingFixture([{ before: initial(), versions: buildVersions }, { before: inventory() }]);
  const final = await f.run();
  expect(final.pass).toBe(true);
  expect(final.stable).toBe(true);
  expect(f.scans()).toBe(4);
  expect(f.waits).toEqual([10_000]);
  expect(f.readings).toEqual(Array.from({ length: 2 }, () => ["ws_fixture_live", "ws_fixture_archived", "ws_fixture_reserve"]));
  expect(publicFrontendReadiness(final).counts).toMatchObject({ checked: 3, blocked: 0, minimumObserved: 119 });
  const receipt = createFrontendReadinessReceipt(final, { sha: "a".repeat(40), deploymentId: "123-2" });
  expect(JSON.stringify(receipt)).not.toContain("normalProvisioning");
  expect(JSON.stringify(receipt)).not.toContain("ws_fixture");
});

test("unfinished provisioning exhausts a single deadline; the wait does not certify it", async () => {
  const f = waitingFixture([{ before: initial(), versions: buildVersions }], 25_000);
  const result = await f.run();
  expect(result.pass).toBe(false);
  expect(f.scans()).toBe(6);
  expect(f.waits).toEqual([10_000, 10_000, 5_000]);
  expect(publicFrontendReadiness(result).issues).toMatchObject({ "pending-registration": 2, "below-minimum": 2 });
});

test("provisioning completion at an insufficient actual version stops without another wait", async () => {
  const f = waitingFixture([{ before: initial(), versions: buildVersions },
    { before: inventory(), versions: { ws_fixture_archived: { version: 118 } } }, { before: inventory() }]);
  const result = await f.run();
  expect(result.pass).toBe(false);
  expect(f.scans()).toBe(4);
  expect(f.waits).toEqual([10_000]);
  expect(publicFrontendReadiness(result).issues).toMatchObject({ "pending-registration": 0, "below-minimum": 1 });
});

test("a newly provisioning registration during the wait receives its own complete verification, within the original budget", async () => {
  const withArrival = (status: string) => {
    const rows = inventory([workspace("ws_fixture_live"), workspace("ws_fixture_archived", "archived"), workspace("ws_fixture_arrival", status)]);
    (rows[2] as { databases: { name: string; id: number }[] }).databases.push({ name: "ws_fixture_arrival", id: 105 });
    return rows;
  };
  const next = withArrival("provisioning"), finished = withArrival("active");
  const f = waitingFixture([{ before: initial(), after: next, versions: buildVersions },
    { before: next, versions: { ws_fixture_arrival: { version: 91 } } }, { before: finished }]);
  const result = await f.run();
  expect(result.pass).toBe(true);
  expect(f.scans()).toBe(6);
  expect(f.waits).toEqual([10_000, 10_000]);
  expect(f.readings).toEqual([
    ["ws_fixture_live", "ws_fixture_archived", "ws_fixture_reserve"],
    ["ws_fixture_live", "ws_fixture_archived", "ws_fixture_arrival", "ws_fixture_reserve"],
    ["ws_fixture_live", "ws_fixture_archived", "ws_fixture_arrival", "ws_fixture_reserve"],
  ]);
  expect(publicFrontendReadiness(result).counts.checked).toBe(4);
  const stuck = waitingFixture([{ before: initial(), after: next, versions: buildVersions },
    { before: next, versions: { ws_fixture_arrival: { version: 91 } } }], 15_000);
  expect((await stuck.run()).pass).toBe(false);
  expect(stuck.waits).toEqual([10_000, 5_000]);
});

test("active read failure during the wait blocks immediately even while another target is still provisioning", async () => {
  const f = waitingFixture([{ before: initial(), versions: buildVersions },
    { before: initial(), versions: buildVersions, unavailable: ["ws_fixture_live"] }, { before: inventory() }]);
  const result = await f.run();
  expect(result.pass).toBe(false);
  expect(f.scans()).toBe(4);
  expect(f.waits).toEqual([10_000]);
  expect(publicFrontendReadiness(result).issues["read-failed"]).toBe(1);
  expect(JSON.stringify(publicFrontendReadiness(result))).not.toContain("private fixture failure");
});

test("an available lower-version target prevents starting the provisioning wait", async () => {
  const f = waitingFixture([{ before: initial(), versions: { ...buildVersions, ws_fixture_live: { version: 118 } } }]);
  const result = await f.run();
  expect(result.pass).toBe(false);
  expect(f.scans()).toBe(2);
  expect(f.waits).toEqual([]);
  expect(publicFrontendReadiness(result).issues["below-minimum"]).toBe(3);
});

test("only authoritative normal provisioning can wait; other lifecycle and read failures remain immediate", async () => {
  const workspaceCases = [workspace("ws_fixture_live", "provisioning_error"), workspace("ws_fixture_live", "unknown"),
    workspace("ws_fixture_live", "provisioning", true), { ...workspace("ws_fixture_live", "provisioning"), teardown: true }];
  const cases: Round[] = workspaceCases.map(row => ({ before: inventory([row]) }));
  cases.push({ before: inventory([], [reserve("ws_fixture_reserve", false)]) });
  const missingIdentity = workspace("ws_missing", "provisioning");
  cases.push({ before: inventory([{ ...missingIdentity, provisioning_database_id: 100, provisioning_database_marker: "fixture" }]) });
  cases.push({ before: initial(), unavailable: ["ws_fixture_archived"] });
  const wrongIdentity = initial();
  (wrongIdentity[2] as { databases: { comment?: string }[] }).databases[4]!.comment = "different";
  cases.push({ before: wrongIdentity });
  cases.push({ before: inventory(), after: initial() });
  for (const round of cases) {
    const f = waitingFixture([round]);
    expect((await f.run()).pass).toBe(false);
    expect(f.scans()).toBe(2);
    expect(f.waits).toEqual([]);
  }
});

test("a not-yet-created normal workspace waits, but only a fully verified new database can pass", async () => {
  const v = inventory([workspace("ws_fixture_live", "provisioning")]);
  (v[2] as { databases: { name: string }[] }).databases = (v[2] as { databases: { name: string }[] }).databases.filter(row => row.name !== "ws_fixture_live");
  const f = waitingFixture([{ before: v }, { before: inventory([workspace("ws_fixture_live")]) }]);
  const result = await f.run();
  expect(result.pass).toBe(true);
  expect(f.readings).toEqual([["ws_fixture_reserve"], ["ws_fixture_live", "ws_fixture_reserve"]]);
  expect(f.waits).toEqual([10_000]);
});

test("a scan not completed within the remaining deadline cannot return a successful or partial receipt", async () => {
  let reads = 0;
  const adapter: FrontendReadinessSource = {
    async readInventory() { return inventory(); },
    async readDatabase() { reads++; return new Promise(() => {}); },
  };
  const result = await waitForWorkspaceFrontendReadiness(adapter, 119, excluded, { maxWaitMs: 25, pollMs: 5 });
  expect(result.pass).toBe(false);
  expect(result.stable).toBe(false);
  expect(publicFrontendReadiness(result).issues["read-failed"]).toBe(1);
  expect(publicFrontendReadiness(result).counts.checked).toBe(0);
  expect(reads).toBe(1);
});

// A normal refill may finish and start the next one while the release is
// still verifying. Keep each finished target in the fresh registered inventory
// after a normal claim; a new builder has a different actual physical identity.
function sequentialRefills(total: number): Round[] {
  const oneBuildMs = 121_000;
  return Array.from({ length: Math.ceil(FRONTEND_PROVISIONING_WAIT_MS / FRONTEND_PROVISIONING_POLL_MS) + 1 }, (_, round) => {
    const finished = Math.min(total, Math.floor(round * FRONTEND_PROVISIONING_POLL_MS / oneBuildMs));
    const name = (index: number) => `ws_fixture_refill_${index}`;
    const marker = (index: number) => `fixture-refill-${index}`;
    const physicalId = (index: number) => 200 + index;
    const ready = Array.from({ length: finished }, (_, index) => ({ ...workspace(name(index)),
      provisioning_database_id: physicalId(index), provisioning_database_marker: marker(index) }));
    const builder = finished < total ? [{ ...reserve(name(finished), false), id: new RecordId("workspace_reserve", "builder"),
      physical_id: physicalId(finished), marker: marker(finished) }] : [];
    const before = inventory([workspace("ws_fixture_live"), ...ready], builder);
    (before[2] as { databases: { name: string; id: number; comment?: string }[] }).databases.push(
      ...Array.from({ length: finished + builder.length }, (_, index) => ({ name: name(index), id: physicalId(index), comment: marker(index) })));
    return { before, versions: builder.length ? { [name(finished)]: { version: 91 } } : {} };
  });
}

test("successive normal reserve completions and new registrations are covered within the single budget", async () => {
  const f = waitingFixture(sequentialRefills(6), FRONTEND_PROVISIONING_WAIT_MS, FRONTEND_PROVISIONING_POLL_MS);
  const result = await f.run();
  expect(result.pass).toBe(true);
  expect(result.stable).toBe(true);
  expect(f.waits.reduce((sum, ms) => sum + ms, 0)).toBe(735_000);
  expect(f.scans()).toBe(2 * (f.waits.length + 1));
  expect(f.readings.at(-1)).toEqual(["ws_fixture_live", ...Array.from({ length: 6 }, (_, index) => `ws_fixture_refill_${index}`)]);
  expect(publicFrontendReadiness(result).counts).toMatchObject({ workspaces: 7, reserves: 0, checked: 7, blocked: 0 });
});

test("successive newly registered builders cannot renew the absolute deadline", async () => {
  const f = waitingFixture(sequentialRefills(7), FRONTEND_PROVISIONING_WAIT_MS, FRONTEND_PROVISIONING_POLL_MS);
  const result = await f.run();
  expect(result.pass).toBe(false);
  expect(f.waits.reduce((sum, ms) => sum + ms, 0)).toBe(FRONTEND_PROVISIONING_WAIT_MS);
  expect(f.scans()).toBe(2 * f.waits.length);
  expect(publicFrontendReadiness(result).issues).toMatchObject({ "pending-registration": 1, "below-minimum": 1 });
  expect(f.readings.at(-1)).toContain("ws_fixture_refill_6");
});

test("a complete successful result arriving after the deadline is not accepted", async () => {
  let scanned = 0, clock = 0;
  const f = source(inventory());
  const adapter: FrontendReadinessSource = {
    ...f.adapter,
    async readInventory() { if (++scanned === 2) clock = 101; return inventory(); },
  };
  const result = await waitForWorkspaceFrontendReadiness(adapter,119,excluded,{ maxWaitMs: 100, pollMs: 10, now: () => clock });
  expect(scanned).toBe(2);
  expect(result.pass).toBe(false);
  expect(result.stable).toBe(false);
  expect(publicFrontendReadiness(result).counts.checked).toBe(0);
});


test("time spent before the first scan consumes the same absolute release budget", async () => {
  const f = source(inventory());
  const result = await waitForWorkspaceFrontendReadiness(f.adapter,119,excluded,{
    maxWaitMs: 100, pollMs: 15, startedAt: 0, now: () => 100,
  });
  expect(result.pass).toBe(false);
  expect(f.reads).toEqual([]);
  expect(publicFrontendReadiness(result).counts.checked).toBe(0);
});

test("reserve preparation spans a release and still needs an actual sealed version", async () => {
  const preparing = inventory([workspace("ws_fixture_live")], [
    { ...reserve("ws_fixture_reserve", false), version:118, id:new RecordId("workspace_reserve","builder") },
  ]);
  const build = {before:preparing,versions:{ws_fixture_reserve:{version:25}}};
  const complete = waitingFixture([build,{before:inventory()}]);
  expect((await complete.run()).pass).toBe(true);
  expect(complete.waits).toEqual([10_000]);
  expect(complete.readings.at(-1)).toEqual(["ws_fixture_live","ws_fixture_archived","ws_fixture_reserve"]);
  const stuck = waitingFixture([build]);
  const result = await stuck.run();
  expect(result).toMatchObject({pass:false,reserveWaitExpired:true});
  expect(stuck.waits).toEqual([10_000,10_000,10_000]);
  expect(publicFrontendReadiness(result).counts).toMatchObject({blocked:1,minimumObserved:25});
  expect(publicFrontendReadiness(result)).not.toHaveProperty("reserveWaitExpired");
  const lag = waitingFixture([{before:preparing,versions:{...build.versions,ws_fixture_live:{version:118}}}]);
  expect((await lag.run()).pass).toBe(false);
  expect(lag.waits).toEqual([]);
  const stale = waitingFixture([build,{before:inventory(),versions:{ws_fixture_reserve:{version:118,seal:118}}}]);
  expect((await stale.run()).pass).toBe(false);
  expect(stale.waits).toEqual([10_000]);
});
