import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import {
  checkWorkspaceFrontendReadiness, createFrontendReadinessReceipt, publicFrontendReadiness,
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
