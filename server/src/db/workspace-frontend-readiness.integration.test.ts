import { expect, test } from "bun:test";
import { WORKSPACE_TEMPLATE_VERSION } from "@surreal-ck/shared/workspace-template";
import { RecordId, Surreal } from "surrealdb";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { ensureSystemSchema } from "./system-schema";
import { checkWorkspaceFrontendReadiness, createWorkspaceFrontendReadinessSource, publicFrontendReadiness, waitForWorkspaceFrontendReadiness } from "./workspace-frontend-readiness";
import { buildOneReserve } from "../workspaces/workspace-reserve";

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

localTest("an actual reserve template build is verified only after its registration and seal are complete", async () => {
  const tiKv = process.env.RUN_LOCAL_WORKBOOK_ENTITY_TIKV === "1";
  const http = tiKv ? process.env.SURREAL_PROVISIONING_TIKV_HTTP : undefined;
  if (tiKv && !/^http:\/\/127\.0\.0\.1:\d+$/u.test(http ?? "")) throw new Error("local TiKV fixture required");
  const memory = tiKv ? undefined : startMemorySurrealFork(process.env.SURREAL_BINARY ?? "surreal", { allowAll: true });
  const namespace = `frontend_reserve_${crypto.randomUUID().replaceAll("-", "")}`;
  const observer = new Surreal();
  const sessions: Surreal[] = [];
  const controller = new AbortController();
  const registered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let created = false;
  let building: Promise<string | undefined> | undefined;
  try {
    await memory?.ready();
    const endpoint = memory?.url ?? `${http!.replace(/^http/u,"ws")}/rpc`;
    const authentication = memory?.authentication ?? { username: "root", password: "root" };
    await observer.connect(endpoint, { reconnect: false, authentication });
    await observer.query(`DEFINE NAMESPACE ${namespace}; USE NS ${namespace}; DEFINE DATABASE _system;`).collect();
    created = true;
    await observer.use({ namespace, database: "_system" });
    const connection = { use: (scope: { namespace: string; database: string }) => observer.use(scope),
      query: (sql: string, params?: Record<string, unknown>) => observer.query(sql, params).collect() };
    await ensureSystemSchema(connection, { namespace });
    const source = createWorkspaceFrontendReadinessSource(connection, namespace);
    const excluded = ["_system", "fixture_content"];
    const started = performance.now();
    building = buildOneReserve(async database => {
      const session = new Surreal();
      sessions.push(session);
      await session.connect(endpoint, { reconnect: false, authentication });
      await session.use({ namespace, database });
      if (database !== "_system") {
        // Let the real catalog witness one normal in-progress registration
        // before allowing the real template installer to continue.
        registered.resolve();
        await proceed.promise;
      }
      return { query: (sql, params) => session.query(sql, params).collect() };
    }, namespace, controller.signal);
    await Promise.race([registered.promise, building.then(() => { throw new Error("reserve completed before registration was observed"); })]);
    const pending = await checkWorkspaceFrontendReadiness(source,WORKSPACE_TEMPLATE_VERSION,excluded);
    expect(pending.pass).toBe(false);
    expect(pending.databases).toHaveLength(1);
    expect(pending.databases[0]).toMatchObject({ kind: "reserve", normalProvisioning: true, issues: ["pending-registration", "version-unconfirmed"] });
    const [pendingWorkspace, pendingReserve] = await source.readInventory() as [unknown[], { id: RecordId; ready: boolean }[]];
    expect(pendingWorkspace).toEqual([]);
    expect(pendingReserve).toHaveLength(1);
    expect(pendingReserve[0]!.id.id).toBe("builder");
    expect(pendingReserve[0]!.ready).toBe(false);
    let waits = 0, releasedAt = 0;
    const completed = building.then(value => ({ value, finished: performance.now() }));
    const final = await waitForWorkspaceFrontendReadiness(source,WORKSPACE_TEMPLATE_VERSION,excluded, {
      maxWaitMs: 120_000, pollMs: 10_000,
      sleep: async ms => {
        waits++;
        if (waits === 1) { releasedAt = performance.now(); proceed.resolve(); }
        await Bun.sleep(ms);
      },
    });
    expect(waits).toBeGreaterThan(0);
    const built = await completed;
    expect(typeof built.value).toBe("string");
    expect(final.pass).toBe(true);
    expect(final.stable).toBe(true);
    expect(publicFrontendReadiness(final).counts).toMatchObject({ reserves: 1, checked: 1, blocked: 0, minimumObserved: WORKSPACE_TEMPLATE_VERSION });
    const [, readyReserve] = await source.readInventory() as [unknown[], { id: RecordId; ready: boolean }[]];
    expect(readyReserve).toHaveLength(1);
    expect(readyReserve[0]!.id.id).not.toBe("builder");
    expect(readyReserve[0]!.ready).toBe(true);
    expect(final.inventoryDigest).not.toBe(pending.inventoryDigest);
    // All times below describe the disposable local build, not production or
    // an SLA. Distinguish fixture observation time from the real install.
    console.info("[fixture] reserve lifecycle verified", { elapsedMs: Math.round(built.finished - started),
      observationMs: Math.round(releasedAt - started), installAfterObservationMs: Math.round(built.finished - releasedAt), waits });
  } finally {
    proceed.resolve();
    controller.abort();
    await building?.catch(() => {});
    await Promise.allSettled(sessions.map(session => session.close()));
    if (created && tiKv) {
      await observer.use({ namespace, database: "_system" });
      await observer.query(`REMOVE NAMESPACE ${namespace};`).collect();
    }
    await observer.close();
    await memory?.close();
  }
}, 360_000);
