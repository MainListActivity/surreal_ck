import { expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { ensureSystemSchema } from "./system-schema";
import { checkWorkspaceFrontendReadiness, createWorkspaceFrontendReadinessSource, publicFrontendReadiness } from "./workspace-frontend-readiness";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
localTest("frontend release reads actual registered workspace and reserve versions from the real catalog", async () => {
  const tiKv = process.env.RUN_LOCAL_WORKBOOK_ENTITY_TIKV === "1";
  const http = tiKv ? process.env.SURREAL_PROVISIONING_TIKV_HTTP : undefined;
  if (tiKv && !/^http:\/\/127\.0\.0\.1:\d+$/u.test(http ?? "")) throw new Error("local TiKV fixture required");
  const memory = tiKv ? undefined : startMemorySurrealFork(process.env.SURREAL_BINARY ?? "surreal", { allowAll: true });
  const namespace = `frontend_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
  const root = new Surreal();
  let created = false;
  try {
    await memory?.ready();
    const endpoint = memory?.url ?? `${http!.replace(/^http/u,"ws")}/rpc`;
    await root.connect(endpoint, { reconnect: false, authentication: memory?.authentication ?? { username: "root", password: "root" } });
    await root.query(`DEFINE NAMESPACE ${namespace}; USE NS ${namespace}; DEFINE DATABASE _system;`).collect();
    created = true;
    await root.use({ namespace, database: "_system" });
    const db = { use: (scope: { namespace: string; database: string }) => root.use(scope),
      query: (sql: string, params?: Record<string, unknown>) => root.query(sql, params).collect() };
    await ensureSystemSchema(db, { namespace });
    const excluded = ["_system", "fixture_content"];
    const source = createWorkspaceFrontendReadinessSource(db, namespace);
    const useSystem = () => db.use({ namespace, database: "_system" });
    const createPhysical = async (name: string, version?: number, marker?: string) => {
      await useSystem();
      await db.query(`DEFINE DATABASE ${name}${marker ? " COMMENT $marker" : ""};`, marker ? { marker } : undefined);
      if (version !== undefined) {
        await db.use({ namespace, database: name });
        await db.query(`DEFINE TABLE schema_version SCHEMAFULL PERMISSIONS FOR select WHERE $auth.is_admin = true, FOR create, update, delete NONE;
          DEFINE FIELD version ON TABLE schema_version TYPE int;
          DEFINE FIELD applied_at ON TABLE schema_version TYPE datetime VALUE time::now();
          CREATE schema_version:current SET version=$version;
          ${marker ? "CREATE type::record('schema_version', $marker) SET version=$version;" : ""}`, { version, marker });
      }
    };
    const register = async (name: string, status = "active", held = false) => {
      await useSystem();
      await db.query(`CREATE type::record("workspace", $name) CONTENT {
        db_name: $name, slug: $name, name: $name, owner_subject: $name, status: $status,
        ${held ? "upgrade_hold: {version: 118, target: 119, reason: 'fixture', since: time::now()}," : ""}
      };`, { name, status });
    };
    const marker = `reserve-${crypto.randomUUID()}`;
    await createPhysical("ws_fixture_active",119); await register("ws_fixture_active");
    await createPhysical("ws_fixture_archived",119); await register("ws_fixture_archived","archived");
    await createPhysical("fixture_content");
    await createPhysical("separate_empty");
    await createPhysical("ws_fixture_reserve",119,marker);
    await useSystem();
    const [catalog] = await db.query("INFO FOR NS STRUCTURE;") as [{ databases: { name: string; id: number }[] }];
    const physical = catalog.databases.find(row => row.name === "ws_fixture_reserve")!;
    await db.query("CREATE workspace_reserve:fixture SET db_name='ws_fixture_reserve',physical_id=$physical,marker=$marker,version=119,ready=true;",
      { physical: physical.id, marker });
    const before = JSON.stringify(await source.readInventory());
    const ready = await checkWorkspaceFrontendReadiness(source,119,excluded);
    expect(ready.pass).toBe(true);
    expect(publicFrontendReadiness(ready).counts).toEqual({ workspaces: 2, reserves: 1, checked: 3, paused: 0, blocked: 0,
      ignoredUnregistered: 1, minimumObserved: 119, maximumObserved: 119 });
    expect(JSON.stringify(await source.readInventory())).toBe(before);
    await createPhysical("ws_fixture_held_current",119); await register("ws_fixture_held_current","active",true);
    const currentHeld = await checkWorkspaceFrontendReadiness(source,119,excluded);
    expect(currentHeld.pass).toBe(true);
    expect(currentHeld.databases.find(row => row.database === "ws_fixture_held_current")).toMatchObject({ paused: true, actualVersion:119, issues:[] });
    await createPhysical("ws_fixture_held",118); await register("ws_fixture_held","active",true);
    const lower = await checkWorkspaceFrontendReadiness(source,119,excluded);
    expect(lower.pass).toBe(false);
    expect(lower.databases.find(row => row.database === "ws_fixture_held")).toMatchObject({ paused: true, actualVersion:118, issues:["below-minimum"] });
    await createPhysical("ws_fixture_unknown"); await register("ws_fixture_unknown");
    await register("ws_fixture_pending","provisioning");
    const unknown = await checkWorkspaceFrontendReadiness(source,119,excluded);
    expect(unknown.pass).toBe(false);
    expect(unknown.databases.find(row => row.database === "ws_fixture_unknown")).toMatchObject({ actualVersion:null, issues:["version-unconfirmed"] });
    expect(unknown.databases.find(row => row.database === "ws_fixture_pending")!.issues).toContain("implicated-database-missing");
    const stableRead = source.readInventory;
    let reads = 0;
    const changed = await checkWorkspaceFrontendReadiness({
      ...source,
      async readInventory() {
        if (reads++ === 1) {
          await createPhysical("ws_fixture_added",119);
          await register("ws_fixture_added");
        }
        return stableRead();
      },
    },119,excluded);
    expect(changed.stable).toBe(false);
    expect(changed.issues).toContain("inventory-changed");
    expect(changed.pass).toBe(false);
    // No gate query should create a missing registered physical database.
    await useSystem();
    const [after] = await db.query("INFO FOR NS STRUCTURE;") as [{ databases: { name: string }[] }];
    expect(after.databases.some(row => row.name === "ws_fixture_pending")).toBe(false);
  } finally {
    if (created && tiKv) {
      await root.use({ namespace, database: "_system" });
      await root.query(`REMOVE NAMESPACE ${namespace};`).collect();
    }
    await root.close();
    await memory?.close();
  }
}, 180_000);
