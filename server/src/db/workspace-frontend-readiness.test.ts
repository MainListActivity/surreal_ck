import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import {
  checkWorkspaceFrontendReadiness, createFrontendReadinessReceipt, publicFrontendReadiness, waitForWorkspaceFrontendReadiness,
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
function waitingFixture(rounds: Round[], maxWaitMs = 30_000) {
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
    maxWaitMs, pollMs: 10_000, now: () => now,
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
