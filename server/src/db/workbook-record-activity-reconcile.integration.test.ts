import { expect, test } from "bun:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { Surreal } from "surrealdb";
import { loadTemplateScripts, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { buildEntityTableMemberPermissions } from "@surreal-ck/shared/entity-table-permissions";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { buildWorkbookRecordActivity } from "@surreal-ck/shared/workbook-record-activity";
import { reconcileWorkbookRecordActivity, officialFixedActivityEvents } from "./workbook-record-activity-reconcile";
const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const tiKv = process.env.RUN_LOCAL_WORKBOOK_ENTITY_TIKV === "1";


// Only generated local fixture identity material and new, disposable namespaces.
// The external mode is the repository's local TiKV harness, never a live workspace.
async function fixture() {
  const http = tiKv ? process.env.SURREAL_PROVISIONING_TIKV_HTTP : undefined;
  if (tiKv && !/^http:\/\/127\.0\.0\.1:\d+$/u.test(http ?? "")) throw new Error("local TiKV fixture required");
  const memory = tiKv ? undefined : startMemorySurrealFork(process.env.SURREAL_BINARY ?? "surreal", { allowAll: true });
  const keys = await generateKeyPair("ES256");
  const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => Response.json({
    keys: [{ ...await exportJWK(keys.publicKey), kid: "fixture", alg: "ES256", use: "sig" }],
  }) });
  const issuer = `http://127.0.0.1:${jwks.port}`;
  const scope = { namespace: `lifecycle_fixture_${crypto.randomUUID().replaceAll("-", "")}`, database: "ordinary_workbook" };
  const clients: Surreal[] = [];
  let root: Surreal | undefined;
  let created = false;
  const close = async (preserve = false) => {
    try {
      await Promise.allSettled(clients.map(client => client.close()));
      if (!preserve && tiKv && root && created) await root.query(`REMOVE NAMESPACE ${scope.namespace};`).collect();
      if (root) await root.close();
    } finally { await memory?.close(); jwks.stop(true); }
  };
  try {
    await memory?.ready();
    const url = http ? `${http.replace(/^http/u, "ws")}/rpc` : memory!.url;
    root = new Surreal();
    await root.connect(url, { reconnect: false, authentication: memory?.authentication ?? { username: "root", password: "root" } });
    await root.query(`DEFINE NAMESPACE ${scope.namespace}; USE NS ${scope.namespace}; DEFINE DATABASE ${scope.database};`).collect();
    created = true;
    await root.use(scope);
    const query = (sql: string, params?: Record<string, unknown>) => root!.query(sql, params).collect();
    const scripts = await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` });
    const apply = async (script: WorkspaceTemplateScript) => {
      try {
        const materialized = await materializeWorkspaceMigrationSql({ query }, script);
        await query(materialized);
        if (script.version >= 2) await query("UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };", { version: script.version });
      } catch (error) {
        console.log("WORKBOOK_FIXTURE_MIGRATION_FAILURE", JSON.stringify({ version: script.version, category: "setup-failure" }));
        throw error;
      }
    };
    const member = async (sub: string, ac: "admin" | "participant", lifetimeSeconds = 1800) => {
      const session = new Surreal(); clients.push(session);
      await session.connect(url, { reconnect: false });
      const issued = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({ ns: scope.namespace, db: scope.database, ac, RL: [ac === "admin" ? "Owner" : "Editor"], email: `${sub}@example.test` })
        .setSubject(sub).setIssuer(issuer).setIssuedAt(issued).setExpirationTime(issued + lifetimeSeconds).setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
      await session.authenticate(token);
      return session;
    };
    return { query, scripts, apply, member, close, scope, http };
  } catch (cause) { await close(); throw cause; }
}

// Exact event literal from the production workbook generator: base 3ad5f53c,
// latest checked main 499c44f2, and the parent of the 106 migration all match.
function formal118Event(tableName: string): string {
  return `DEFINE EVENT OVERWRITE record_activity ON TABLE ${tableName} WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE" THEN { LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" }; LET $rec = IF $event = "DELETE" { $before } ELSE { $after }; CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id }; };`;
}


localTest("record activity maintenance only replaces the confirmed former standard definition", async () => {
  const f = await fixture();
  try {
    for (const script of f.scripts.filter(s => s.version <= 119)) await f.apply(script);
    const official = await officialFixedActivityEvents();
    // True metadata readback checks both report-only and exact classification
    // against the actual fork's official static definitions.
    const untouched = await reconcileWorkbookRecordActivity({ query: f.query });
    expect(untouched.version).toBe(119);
    expect(untouched.guardEnabled).toBe(true);
    expect(untouched.rows.filter(row => ["workbook","creditor_roster","enterprise_ledger"].includes(row.table)).map(row => row.definition)).toEqual(["current","current","current"]);
    await f.query(`CREATE user:owner CONTENT { subject: "maintenance-owner", email: "maintenance-owner@example.test", kind: "human", is_admin: true };
      CREATE workbook:fixture SET name = "Ordinary maintenance fixture";`);
    const owner = await f.member("maintenance-owner", "admin");
    const make = async (name: string, binding: boolean, event: string) => {
      await owner.query(`DEFINE TABLE ${name} SCHEMALESS CHANGEFEED 7d ${buildEntityTableMemberPermissions(name)};
        DEFINE FIELD value ON TABLE ${name} TYPE int;
        ${event}
        ${binding ? `CREATE sheet:${name} SET workbook = workbook:fixture, table_name = '${name}', label = 'Ordinary table';` : ""}
        CREATE ${name}:fixture SET value = 1;`).collect();
    };
    await make("ent_maintenance_legacy", true, formal118Event("ent_maintenance_legacy"));
    await make("ent_maintenance_current", true, buildWorkbookRecordActivity("ent_maintenance_current"));
    await make("ent_maintenance_unbound", false, formal118Event("ent_maintenance_unbound"));
    await make("ent_maintenance_custom", true,
      `DEFINE EVENT OVERWRITE record_activity ON TABLE ent_maintenance_custom WHEN $event = "CREATE" THEN {
        CREATE activity_event CONTENT { verb: "record.write", target_kind: "record", target: $after.id };
      };`);
    await make("ent_maintenance_missing", true, "");
    // A separate synthetic existing metadata state uses the actual preceding
    // official rich definitions. The repair must preserve their history.
    for (const definition of official) await f.query(definition.legacy);
    await owner.query(`CREATE creditor_roster:maintenance SET subject_type="person", name="Synthetic person", identity_code="reconcile-fixture";
      CREATE enterprise_ledger:maintenance SET identity_code="reconcile-fixture", principal=10, book_interest=1;`).collect();
    const tables = ["workbook","sheet","creditor_roster","enterprise_ledger","activity_event",
      "ent_maintenance_legacy","ent_maintenance_current","ent_maintenance_unbound","ent_maintenance_custom","ent_maintenance_missing","schema_version"];
    const snapshot = async () => JSON.stringify(await f.query(tables.map(t => `SELECT * FROM ${t} ORDER BY id;`).join("\n")));
    const metadata = async () => {
      const info = await f.query(tables.map(t => `INFO FOR TABLE ${t};`).join("\n")) as Array<Record<string, unknown>>;
      return JSON.stringify(info.map(({ events: _, ...rest }) => rest));
    };
    const beforeData = await snapshot(), beforeMetadata = await metadata();
    const before = await reconcileWorkbookRecordActivity({ query: f.query });
    const lookup = (result: typeof before, table: string) => result.rows.find(row => row.table === table);
    expect(before.updated).toBe(0);
    expect(lookup(before, "ent_maintenance_legacy")).toMatchObject({ definition: "legacy", bound: true, eligible: true });
    expect(lookup(before, "ent_maintenance_current")).toMatchObject({ definition: "current", eligible: false });
    expect(lookup(before, "ent_maintenance_unbound")).toMatchObject({ definition: "legacy", bound: false, eligible: false });
    expect(lookup(before, "ent_maintenance_custom")).toMatchObject({ definition: "custom", eligible: false });
    expect(lookup(before, "ent_maintenance_missing")).toMatchObject({ definition: "missing", eligible: false });
    expect(before.rows.filter(row => ["workbook","creditor_roster","enterprise_ledger"].includes(row.table)).map(row => row.definition)).toEqual(["legacy","legacy","legacy"]);
    expect(await snapshot()).toBe(beforeData);
    expect(await metadata()).toBe(beforeMetadata);
    const applied = await reconcileWorkbookRecordActivity({ query: f.query }, { apply: true });
    expect(applied.updated).toBe(4);
    expect(await snapshot()).toBe(beforeData);
    expect(await metadata()).toBe(beforeMetadata);
    const after = await reconcileWorkbookRecordActivity({ query: f.query });
    expect(lookup(after, "ent_maintenance_legacy")).toMatchObject({ definition: "current", eligible: false });
    expect(lookup(after, "ent_maintenance_unbound")).toMatchObject({ definition: "legacy", eligible: false });
    expect(lookup(after, "ent_maintenance_custom")).toMatchObject({ definition: "custom", eligible: false });
    expect(lookup(after, "ent_maintenance_missing")).toMatchObject({ definition: "missing", eligible: false });
    expect(after.rows.filter(row => ["workbook","creditor_roster","enterprise_ledger"].includes(row.table)).map(row => row.definition)).toEqual(["current","current","current"]);
    expect((await reconcileWorkbookRecordActivity({ query: f.query }, { apply: true })).updated).toBe(0);
    await owner.query("UPDATE ent_maintenance_legacy:fixture SET value = 2;").collect();
    expect(await f.query("SELECT VALUE verb FROM activity_event WHERE target = ent_maintenance_legacy:fixture ORDER BY verb;")).toEqual([["record.update","record.write"]]);
    // Isolated forward-disable rehearsal only. There is intentionally no
    // migration 120 product file in this PR.
    await f.query(`BEGIN TRANSACTION;
      DEFINE FUNCTION OVERWRITE fn::workbook_entity_guard_enabled() -> bool { RETURN false; } PERMISSIONS NONE;
      UPSERT schema_version:current CONTENT {version: 120, applied_at: time::now()};
      COMMIT TRANSACTION;`);
    await make("ent_maintenance_after_disable", true, formal118Event("ent_maintenance_after_disable"));
    const offBefore = await snapshot();
    const off = await reconcileWorkbookRecordActivity({ query: f.query }, { apply: true });
    expect(off.version).toBe(120);
    expect(off.guardEnabled).toBe(false);
    expect(off.updated).toBe(1);
    expect(await f.query("RETURN fn::workbook_entity_guard_enabled(); SELECT VALUE version FROM ONLY schema_version:current;")).toEqual([false,120]);
    expect(await snapshot()).toBe(offBefore);
    expect((await reconcileWorkbookRecordActivity({ query: f.query }, { apply: true })).updated).toBe(0);
  } finally { await f.close(); }
}, 180_000);
