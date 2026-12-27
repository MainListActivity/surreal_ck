import { expect, test } from "bun:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { RecordId, Surreal } from "surrealdb";
import { loadTemplateScripts, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { ENTITY_TABLE_MEMBER_PERMISSIONS, buildEntityTableMemberPermissions } from "@surreal-ck/shared/entity-table-permissions";
import { decideOfficeDdl, type DdlConnection, type DdlTransactionWriter } from "@surreal-ck/shared/office-ddl-execution";
import { officeDdlFingerprint, type OfficeDdlChange } from "@surreal-ck/shared/office-ddl";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";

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
  const close = async () => {
    try {
      await Promise.allSettled(clients.map(client => client.close()));
      if (tiKv && root && created) await root.query(`REMOVE NAMESPACE ${scope.namespace};`).collect();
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
      const materialized = await materializeWorkspaceMigrationSql({ query }, script);
      await query(materialized);
      if (script.version >= 2) await query("UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };", { version: script.version });
    };
    const member = async (sub: string, ac: "admin" | "participant") => {
      const session = new Surreal(); clients.push(session);
      await session.connect(url, { reconnect: false });
      const token = await new SignJWT({ ns: scope.namespace, db: scope.database, ac, RL: [ac === "admin" ? "Owner" : "Editor"], email: `${sub}@example.test` })
        .setSubject(sub).setIssuer(issuer).setIssuedAt().setExpirationTime("10m").setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
      await session.authenticate(token);
      return session;
    };
    return { query, scripts, apply, member, close };
  } catch (cause) { await close(); throw cause; }
}

// Previous standard generated event in an isolated pre-119 workspace fixture.
function previousActivity(table: string): string {
  return `DEFINE EVENT OVERWRITE record_activity ON TABLE ${table}
    WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE" THEN {
      LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" };
      LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
      CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id };
    };`;
}

const act = (db: Surreal, sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect();
const archive = (name: string, revision = 1) => `UPDATE workbook:${name} SET lifecycle = 'trash', lifecycle_revision = ${revision},
  deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
  trash_operation_id = 'fixture-archive-${revision}', trash_fingerprint = 'fixture-archive-${revision}';`;
const restore = (name: string, revision = 2) => `UPDATE workbook:${name} SET lifecycle = 'active', lifecycle_revision = ${revision},
  deleted_at = NONE, deleted_by = NONE, trash_expires_at = NONE,
  trash_operation_id = 'fixture-restore-${revision}', trash_fingerprint = 'fixture-restore-${revision}';`;

function ddlConnection(db: Surreal): DdlConnection {
  const firstRows = <T>(value: unknown[]): T[] => {
    const first = value[0]; return Array.isArray(first) ? first as T[] : first == null ? [] : [first as T];
  };
  return {
    async query<T>(sql: string, params?: Record<string, unknown>) { return firstRows<T>(await db.query(sql, params).collect()); },
    async transaction<T>(run: (tx: DdlTransactionWriter) => Promise<T>): Promise<T> {
      const tx = await db.beginTransaction();
      try {
        const result = await run({ async query<R>(sql: string, params?: Record<string, unknown>) {
          return firstRows<R>(await tx.query(sql, params).collect());
        } });
        await tx.commit();
        return result;
      } catch (cause) { await tx.cancel().catch(() => undefined); throw cause; }
    },
  };
}

localTest("119 resumes and replays over existing workbooks, preserving row history and classifying ordinary writes", async () => {
  const f = await fixture();
  try {
    for (const script of f.scripts.filter(s => s.version < 106)) await f.apply(script);
    await f.query(`CREATE user:owner CONTENT { subject: 'fixture-owner', email: 'owner@example.test', kind: 'human', is_admin: true };
      CREATE user:member CONTENT { subject: 'fixture-member', email: 'member@example.test', kind: 'human', is_admin: false };
      CREATE workbook:legacy SET name = 'Existing workbook';
      DEFINE TABLE ent_legacy_fixture SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      ${previousActivity("ent_legacy_fixture")}
      CREATE sheet:legacy SET workbook = workbook:legacy, table_name = 'ent_legacy_fixture', label = 'Existing table';
      CREATE ent_legacy_fixture:existing SET value = 'existing';`);
    for (const script of f.scripts.filter(s => s.version >= 106 && s.version <= 118)) await f.apply(script);
    await f.query(`CREATE workbook:current SET name = 'Current workbook';
      CREATE workbook:already_archived SET name = 'Old archive';
      DEFINE TABLE ent_current_fixture SCHEMALESS ${buildEntityTableMemberPermissions("ent_current_fixture")};
      DEFINE INDEX fixture_unique ON TABLE ent_current_fixture COLUMNS code UNIQUE;
      ${previousActivity("ent_current_fixture")}
      CREATE sheet:current SET workbook = workbook:current, table_name = 'ent_current_fixture', label = 'Current table';
      CREATE ent_current_fixture:existing SET value = 'keep', code = 'original';
      DEFINE TABLE ent_old_archive SCHEMALESS ${buildEntityTableMemberPermissions("ent_old_archive")};
      ${previousActivity("ent_old_archive")}
      CREATE sheet:old_archive SET workbook = workbook:already_archived, table_name = 'ent_old_archive', label = 'Archived table';
      CREATE ent_old_archive:existing SET value = 'archive kept';
      ${archive("already_archived")}
      DEFINE TABLE ent_unbound_fixture SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      ${previousActivity("ent_unbound_fixture")}
      DEFINE TABLE legacy_unbound_fixture SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      ${previousActivity("legacy_unbound_fixture")}
      DEFINE TABLE ent_missing_owner_fixture SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      ${previousActivity("ent_missing_owner_fixture")}
      CREATE sheet:missing_owner SET workbook = workbook:missing, table_name = 'ent_missing_owner_fixture', label = 'Old binding';`);
    const snapshotSql = `SELECT * FROM workbook ORDER BY id; SELECT * FROM sheet ORDER BY id;
      SELECT * FROM ent_legacy_fixture ORDER BY id; SELECT * FROM ent_current_fixture ORDER BY id;
      SELECT * FROM ent_old_archive ORDER BY id; SELECT * FROM activity_event ORDER BY id;`;
    const snapshot = JSON.stringify(await f.query(snapshotSql));
    const migration = f.scripts.find(s => s.version === 119);
    expect(migration).toBeDefined();
    const candidate = await materializeWorkspaceMigrationSql({ query: f.query }, migration!);
    expect(candidate).toContain("ON TABLE legacy_unbound_fixture");
    expect(await f.query("SELECT VALUE version FROM ONLY schema_version:current;")).toEqual([118]);
    const canceled = candidate.replace(/COMMIT TRANSACTION;\s*$/u, "CANCEL TRANSACTION;");
    expect(canceled).not.toBe(candidate);
    await expect(f.query(canceled)).rejects.toThrow(/cancel/i);
    expect(await f.query("SELECT VALUE version FROM ONLY schema_version:current;")).toEqual([118]);
    expect(JSON.stringify(await f.query(snapshotSql))).toBe(snapshot);
    await f.apply(migration!);
    await f.apply(migration!);
    expect(await f.query("SELECT VALUE version FROM ONLY schema_version:current;")).toEqual([119]);
    expect(JSON.stringify(await f.query(snapshotSql))).toBe(snapshot);
    // Binding inspection is read-only, including all three legal legacy cases.
    const [bindings] = await f.query(`RETURN [fn::workbook_entity_binding_state('ent_unbound_fixture'), fn::workbook_entity_binding_state('legacy_unbound_fixture'), fn::workbook_entity_binding_state('ent_missing_owner_fixture')];`);
    expect(bindings).toEqual(["unbound", "unbound", "unbound"]);

    const owner = await f.member("fixture-owner", "admin");
    const participant = await f.member("fixture-member", "participant");
    await act(owner, "CREATE ent_current_fixture:normal SET value = 'created', code = 'unique';");
    await act(owner, "UPDATE ent_current_fixture:normal SET value = 'updated';");
    await act(owner, "DELETE ent_current_fixture:normal;");
    const [verbs] = await f.query("SELECT VALUE verb FROM activity_event WHERE target = ent_current_fixture:normal ORDER BY verb;");
    expect(verbs).toEqual(["record.create", "record.delete", "record.update"]);
    const [members] = await act(participant, "CREATE ent_current_fixture:member_row SET value = 'ordinary member', code = 'member';");
    expect(members).toHaveLength(1);
    const [memberAudits] = await f.query("SELECT verb, actor, workbook_binding_unresolved FROM activity_event WHERE target = ent_current_fixture:member_row;");
    expect(memberAudits).toEqual([{ verb: "record.create", actor: new RecordId("user", "member") }]);
    const beforeUnique = JSON.stringify(await f.query("SELECT * FROM ent_current_fixture ORDER BY id; SELECT * FROM activity_event ORDER BY id;"));
    await expect(act(owner, "CREATE ent_current_fixture:duplicate SET code = 'original', value = 'duplicate';")).rejects.toThrow();
    expect(JSON.stringify(await f.query("SELECT * FROM ent_current_fixture ORDER BY id; SELECT * FROM activity_event ORDER BY id;"))).toBe(beforeUnique);
    for (const table of ["ent_unbound_fixture", "legacy_unbound_fixture", "ent_missing_owner_fixture"]) {
      await act(owner, `CREATE ${table}:ordinary SET value = 'allowed legacy write';`);
      const [activity] = await f.query(`SELECT verb, workbook_binding_unresolved FROM activity_event WHERE target = ${table}:ordinary;`);
      expect(activity).toEqual([{ verb: "record.create", workbook_binding_unresolved: true }]);
    }
    expect(await f.query("SELECT VALUE table_name FROM sheet WHERE table_name IN ['ent_unbound_fixture', 'legacy_unbound_fixture'];")).toEqual([[]]);
    expect(await f.query("SELECT VALUE workbook FROM sheet:missing_owner;")).toEqual([[new RecordId("workbook", "missing")]]);

    await act(owner, "UPDATE workbook:current SET name = 'Renamed workbook';");
    await act(owner, archive("current"));
    const archived = JSON.stringify(await f.query("SELECT * FROM ent_current_fixture ORDER BY id; SELECT * FROM activity_event ORDER BY id;"));
    for (const sql of ["CREATE ent_current_fixture:next SET code = 'next';", "UPDATE ent_current_fixture:existing SET value = 'changed';", "DELETE ent_current_fixture:existing;"]) {
      await expect(act(owner, sql)).rejects.toThrow(/workbook:trash-read-only/);
      expect(JSON.stringify(await f.query("SELECT * FROM ent_current_fixture ORDER BY id; SELECT * FROM activity_event ORDER BY id;"))).toBe(archived);
    }
    await act(owner, restore("current"));
    await act(owner, "UPDATE ent_current_fixture:existing SET value = 'restored';");
    expect(await f.query("SELECT VALUE value FROM ent_current_fixture:existing;")).toEqual([["restored"]]);
    expect(await f.query("SELECT VALUE verb FROM activity_event WHERE target = workbook:current ORDER BY verb;")).toEqual([["workbook.create", "workbook.rename", "workbook.restore", "workbook.trash"]]);
    expect(await f.query("SELECT VALUE value FROM ent_old_archive:existing;")).toEqual([["archive kept"]]);

    // Normal approved structure changes, using an inert synthetic intent from
    // an existing legitimate task author. No employee authentication is used.
    await f.query(`CREATE user:analyst CONTENT { subject: 'fixture-analyst', email: 'analyst@example.test', kind: 'virtual', is_admin: false, virtual_profile: { role_key: 'data-analyst', status: 'active' } };`);
    const ddl = ddlConnection(owner);
    let intentNum = 0;
    async function proposal(change: OfficeDdlChange) {
      const suffix = `fixture_${++intentNum}`;
      const intent = `office_ddl_intent:${suffix}`;
      const task = `office_task:${suffix}`;
      await f.query(`CREATE ${task} CONTENT { goal: 'Ordinary proposal', assigner: user:owner, assignee: user:analyst };`);
      const fingerprint = await officeDdlFingerprint(task, "user:analyst", change);
      await f.query(`CREATE ${intent} CONTENT { author: user:analyst, task: ${task}, op: $op, spec: $change, rationale: 'Normal change', impact: 'No existing field rewrite', fingerprint: $fingerprint };`, { op: change.op, change, fingerprint });
      return decideOfficeDdl(ddl, intent, "approve");
    }
    expect((await proposal({ op: "define_table", table: "ent_office_fixture" })).status).toBe("succeeded");
    expect((await proposal({ op: "define_field", table: "ent_office_fixture", field: "title", type: "string" })).status).toBe("succeeded");
    await act(owner, "CREATE sheet:office SET workbook = workbook:current, label = 'Office table', table_name = 'ent_office_fixture'; CREATE ent_office_fixture:normal SET title = 'ordinary';");
    expect(await f.query("SELECT VALUE verb FROM activity_event WHERE target = ent_office_fixture:normal;")).toEqual([["record.create"]]);
    await act(owner, archive("current", 3));
    const rejected = await proposal({ op: "define_field", table: "ent_office_fixture", field: "detail", type: "string" });
    expect(rejected.status).toBe("failed");
    expect(rejected.result).toMatchObject({ code: "workbook-write-archived" });
    const [archivedInfo] = await f.query("INFO FOR TABLE ent_office_fixture;") as [{ fields: Record<string, string> }];
    expect(archivedInfo.fields.detail).toBeUndefined();
    await act(owner, restore("current", 4));
    expect((await proposal({ op: "define_field", table: "ent_office_fixture", field: "detail", type: "string" })).status).toBe("succeeded");

    // Isolated forward-stop rehearsal; do not reserve or add a real migration
    // number here. Previous lifecycle guards and new activity history remain.
    await f.query("DEFINE FUNCTION OVERWRITE fn::workbook_entity_guard_enabled() -> bool { RETURN false; } PERMISSIONS NONE;");
    expect(await f.query("RETURN fn::workbook_entity_guard_enabled();")).toEqual([false]);
    await f.apply(migration!);
    expect(await f.query("RETURN fn::workbook_entity_guard_enabled();")).toEqual([false]);
    await act(owner, "CREATE ent_current_fixture:after_stop SET code = 'after-stop', value = 'normal';");
    expect(await f.query("SELECT VALUE verb FROM activity_event WHERE target = ent_current_fixture:after_stop;")).toEqual([["record.create"]]);
    await act(owner, archive("legacy"));
    await expect(act(owner, "UPDATE ent_legacy_fixture:existing SET value = 'changed';")).rejects.toThrow(/workbook:trash-read-only/);
    expect(await f.query("SELECT VALUE value FROM ent_legacy_fixture:existing;")).toEqual([["existing"]]);
  } finally { await f.close(); }
}, 180_000);
