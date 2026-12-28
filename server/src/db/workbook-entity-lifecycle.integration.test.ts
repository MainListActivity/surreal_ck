import { expect, test } from "bun:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { AuthenticationError, ConnectionUnavailableError, NotAllowedError, QueryError, RecordId, ServerError, Surreal, isRetryableConflict } from "surrealdb";
import { loadTemplateScripts, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { ENTITY_TABLE_MEMBER_PERMISSIONS, buildEntityTableMemberPermissions } from "@surreal-ck/shared/entity-table-permissions";
import { decideOfficeDdl, type DdlConnection, type DdlTransactionWriter } from "@surreal-ck/shared/office-ddl-execution";
import { officeDdlFingerprint, type OfficeDdlChange } from "@surreal-ck/shared/office-ddl";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { countWorkbookLifecyclePreflight } from "../../../scripts/qa/workbook-lifecycle-preflight";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const tiKv = process.env.RUN_LOCAL_WORKBOOK_ENTITY_TIKV === "1";
const sessionTiming = new WeakMap<Surreal, { issuedMs: number; expiresMs: number }>();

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
      try {
        const materialized = await materializeWorkspaceMigrationSql({ query }, script);
        await query(materialized);
        if (script.version >= 2) await query("UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };", { version: script.version });
      } catch (error) {
        console.log("WORKBOOK_FIXTURE_MIGRATION_FAILURE", JSON.stringify({ version: script.version, category: failureCategory(error) }));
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
      sessionTiming.set(session, { issuedMs: issued * 1000, expiresMs: (issued + lifetimeSeconds) * 1000 });
      return session;
    };
    return { query, scripts, apply, member, close, scope, http };
  } catch (cause) { await close(); throw cause; }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type MetricSnapshot = { count: number; sum: number; successCount: number; successSum: number };
async function readQueryBatchMetrics(fixtures: readonly Fixture[]): Promise<MetricSnapshot[] | undefined> {
  const http = fixtures[0]?.http;
  if (!tiKv || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(http ?? "") || fixtures.some(f => f.http !== http)) return;
  // This is the repository's disposable loopback fixture authentication,
  // never a real account or production metrics connection.
  const response = await fetch(`${http}/metrics`, {
    headers: { Authorization: `Basic ${btoa("root:root")}` }, redirect: "error",
  });
  if (!response.ok) return;
  const snapshots = fixtures.map(() => ({ count: 0, sum: 0, successCount: 0, successSum: 0 }));
  const found = fixtures.map(() => new Set<string>());
  const metrics = await response.text();
  for (const line of metrics.split("\n")) {
    const match = /^surrealdb_query_duration_seconds_(sum|count)\{([^}]*)\}\s+([0-9.eE+-]+)(?:\s+\d+)?$/u.exec(line);
    if (!match) continue;
    const [, kind, labels, raw] = match;
    const index = fixtures.findIndex(f => labels.includes(`namespace="${f.scope.namespace}"`) && labels.includes(`database="${f.scope.database}"`));
    if (index < 0) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) return;
    found[index].add(kind);
    const out = snapshots[index];
    if (kind === "count") out.count += value;
    else out.sum += value;
    if (labels.includes('outcome="success"')) {
      found[index].add(`success-${kind}`);
      if (kind === "count") out.successCount += value;
      else out.successSum += value;
    }
  }
  return found.every(kinds => kinds.size === 4) ? snapshots : undefined;
}
async function readQueryBatchMetric(f: Fixture): Promise<MetricSnapshot | undefined> {
  return (await readQueryBatchMetrics([f]))?.[0];
}
function sameMetric(a: MetricSnapshot, b: MetricSnapshot): boolean {
  return a.count === b.count && a.sum === b.sum && a.successCount === b.successCount && a.successSum === b.successSum;
}
function attributableMetricDelta(before: readonly MetricSnapshot[], after: readonly MetricSnapshot[], arm: number): number | undefined {
  if (before.length !== after.length || arm < 0 || arm >= before.length) return;
  if (!before.every((snapshot, index) => index === arm || sameMetric(snapshot, after[index]))) return;
  const a = before[arm], b = after[arm];
  const elapsed = (b.sum - a.sum) * 1000;
  if (!Number.isFinite(elapsed) || elapsed <= 0 || b.count - a.count !== 1 || b.successCount - a.successCount !== 1
      || Math.abs((b.successSum - a.successSum) * 1000 - elapsed) > 0.001) return;
  return elapsed;
}
test("ordinary internal batch metric must have exactly one attributable successful completion", () => {
  const initial = { count: 10, sum: 1, successCount: 10, successSum: 1 };
  const one = { count: 11, sum: 1.2, successCount: 11, successSum: 1.2 };
  const fail = { count: 11, sum: 1.2, successCount: 10, successSum: 1 };
  expect(attributableMetricDelta([initial, initial], [one, initial], 0)).toBeCloseTo(200, 6);
  expect(attributableMetricDelta([initial, initial], [one, one], 0)).toBeUndefined();
  expect(attributableMetricDelta([initial, initial], [initial, initial], 0)).toBeUndefined();
  expect(attributableMetricDelta([initial, initial], [fail, initial], 0)).toBeUndefined();
  expect(attributableMetricDelta([initial, initial], [one, initial], 1)).toBeUndefined();
});
class BatchMetricTracker {
  private previous: MetricSnapshot[] | undefined;
  private constructor(private readonly fixtures: readonly Fixture[]) {}
  static async open(fixtures: readonly Fixture[]) {
    const tracker = new BatchMetricTracker(fixtures);
    const before = await readQueryBatchMetrics(fixtures);
    const quiet = await readQueryBatchMetrics(fixtures);
    if (!before || !quiet || !before.every((snapshot, index) => sameMetric(snapshot, quiet[index]))) {
      throw new Error("ordinary batch metric quiet interval is not attributable");
    }
    tracker.previous = quiet;
    return tracker;
  }
  async completed(arm: number, success: boolean): Promise<number | undefined> {
    let current: MetricSnapshot[] | undefined;
    try { current = await readQueryBatchMetrics(this.fixtures); } catch { current = undefined; }
    const before = this.previous;
    this.previous = current;
    return success && before && current ? attributableMetricDelta(before, current, arm) : undefined;
  }
}
async function ordinaryMetricProbe(f: Fixture, session: Surreal, role: string, rows: RecordId[]) {
  for (const mode of ["single", "batch"] as const) {
    const before = await readQueryBatchMetric(f);
    const quiet = await readQueryBatchMetric(f);
    const start = performance.now();
    const responses = mode === "single"
      ? await session.query("UPDATE $row SET value = value + 1 RETURN AFTER;", { row: rows[0] }).responses()
      : await session.query("BEGIN TRANSACTION; UPDATE ent_current_fixture SET value = value + 1 WHERE id INSIDE $rows RETURN AFTER; COMMIT TRANSACTION;", { rows }).responses();
    const endToEndMs = performance.now() - start;
    const after = await readQueryBatchMetric(f);
    expect(responses.every(result => result.success)).toBe(true);
    expect(responses.reduce((total, result) => total + (result.success && Array.isArray(result.result) ? result.result.length : 0), 0))
      .toBe(mode === "single" ? 1 : 20);
    const delta = quiet && after ? {
      count: after.count - quiet.count, durationMs: (after.sum - quiet.sum) * 1000,
      successCount: after.successCount - quiet.successCount, successDurationMs: (after.successSum - quiet.successSum) * 1000,
    } : undefined;
    console.log("WORKBOOK_METRIC_AVAILABILITY", JSON.stringify({ role, mode, endToEndMs,
      quiet: before && quiet ? { count: quiet.count - before.count, sum: quiet.sum - before.sum } : null,
      batch: delta ?? null, responseSlots: responses.map(result => ({
        success: result.success, durationNs: result.stats?.duration.nanoseconds.toString() ?? null,
        scanned: result.stats?.recordsScanned ?? null, received: result.stats?.recordsReceived ?? null,
      })),
    }));
    const [values] = await f.query("SELECT VALUE value FROM ent_current_fixture WHERE id INSIDE $rows;", { rows: mode === "single" ? [rows[0]] : rows });
    expect(Array.isArray(values) && values.length === (mode === "single" ? 1 : 20)).toBe(true);
  }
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
    console.log("WORKBOOK_LIFECYCLE_PHASE", "pre106-ready");
    await f.query(`CREATE user:owner CONTENT { subject: 'fixture-owner', email: 'owner@example.test', kind: 'human', is_admin: true };
      CREATE user:member CONTENT { subject: 'fixture-member', email: 'member@example.test', kind: 'human', is_admin: false };
      CREATE workbook:legacy SET name = 'Existing workbook';
      DEFINE TABLE ent_legacy_fixture SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      ${previousActivity("ent_legacy_fixture")}
      CREATE sheet:legacy SET workbook = workbook:legacy, table_name = 'ent_legacy_fixture', label = 'Existing table';
      CREATE ent_legacy_fixture:existing SET value = 'existing';`);
    console.log("WORKBOOK_LIFECYCLE_PHASE", "legacy-data-ready");
    for (const script of f.scripts.filter(s => s.version >= 106 && s.version <= 118)) await f.apply(script);
    console.log("WORKBOOK_LIFECYCLE_PHASE", "schema-118-ready");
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
    console.log("WORKBOOK_LIFECYCLE_PHASE", "existing-data-ready");
    // Read-only audit counts real reference targets, not their display form.
    await f.query(`CREATE sheet:missing_physical SET workbook = workbook:current,
      table_name = 'ent_absent_fixture', label = 'Missing physical table';`);
    const auditSnapshotSql = "SELECT * FROM workbook ORDER BY id; SELECT * FROM sheet ORDER BY id; SELECT * FROM activity_event ORDER BY id;";
    const auditSnapshot = JSON.stringify(await f.query(auditSnapshotSql));
    const preflight = await countWorkbookLifecyclePreflight(f.query);
    expect(JSON.stringify(await f.query(auditSnapshotSql))).toBe(auditSnapshot);
    expect(preflight).toMatchObject({
      schema_version: 118, registered_sheets: 5, missing_physical: 1, missing_workbook: 1,
      valid_bindings: 3, archived_bindings: 1, static_unbound_tables: 2,
      unsafeRegistered: 0, namedUnregistered: 1, legacyUnregistered: 1, customDynamic: 0,
    });
    expect(preflight).toMatchObject({ fixed_event_status: { workbook: "match", roster: "match", ledger: "match" } });
    console.log("WORKBOOK_LIFECYCLE_PREFLIGHT", JSON.stringify(preflight));
    const referenceSql = await Bun.file(new URL("../../../scripts/qa/workbook-lifecycle-preflight.surql", import.meta.url)).text();
    // A different reference definition must be reported, not silently matched.
    // Change only the comparison literal in this test, never a database event.
    const differentReference = referenceSql.replace("DEFINE EVENT workbook_activity ON workbook WHEN", "DEFINE EVENT reference_example ON workbook WHEN");
    expect(differentReference).not.toBe(referenceSql);
    expect((await f.query(differentReference)).at(-1)).toMatchObject({
      fixed_event_status: { workbook: "different", roster: "match", ledger: "match" },
    });
    expect(JSON.stringify(await f.query(auditSnapshotSql))).toBe(auditSnapshot);

    // A normal isolated custom metadata definition is counted, not replaced.
    await f.query(`DEFINE TABLE ent_custom_fixture SCHEMALESS;
      DEFINE EVENT record_activity ON TABLE ent_custom_fixture WHEN $event = "CREATE" THEN { RETURN NONE; };`);
    expect(await countWorkbookLifecyclePreflight(f.query)).toMatchObject({ customDynamic: 1 });
    await f.query("REMOVE TABLE ent_custom_fixture;");
    expect(await countWorkbookLifecyclePreflight(f.query)).toEqual(preflight);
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
    const [bindings] = await f.query(`RETURN [fn::workbook_entity_binding_state('ent_unbound_fixture'), fn::workbook_entity_binding_state('legacy_unbound_fixture'),
      fn::workbook_entity_binding_state('ent_missing_owner_fixture'), fn::workbook_entity_binding_state('ent_legacy_fixture'),
      fn::workbook_entity_binding_state('ent_current_fixture'), fn::workbook_entity_binding_state('ent_old_archive')];`);
    expect(bindings).toEqual(["unbound", "unbound", "unbound", "active", "active", "trash"]);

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
    await act(participant, "CREATE ent_unbound_fixture:member_ordinary SET value = 'allowed member write';");
    expect(await f.query("SELECT verb, actor, workbook_binding_unresolved FROM activity_event WHERE target = ent_unbound_fixture:member_ordinary;")).toEqual([[{ verb: "record.create", actor: new RecordId("user", "member"), workbook_binding_unresolved: true }]]);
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

    // A workbook that was already archived on 118 is still archived after
    // 119; normal recovery remains the only way to resume ordinary edits.
    const priorArchiveSql = "SELECT * FROM ent_old_archive ORDER BY id; SELECT * FROM activity_event ORDER BY id;";
    const priorArchive = JSON.stringify(await f.query(priorArchiveSql));
    await expect(act(owner, "UPDATE ent_old_archive:existing SET value = 'fixture change';")).rejects.toThrow(/workbook:trash-read-only/);
    expect(JSON.stringify(await f.query(priorArchiveSql))).toBe(priorArchive);
    await act(owner, restore("already_archived"));
    expect(await f.query("SELECT VALUE value FROM ent_old_archive:existing;")).toEqual([["archive kept"]]);
    await act(participant, "UPDATE ent_old_archive:existing SET value = 'after ordinary restore';");
    expect(await f.query("SELECT VALUE value FROM ent_old_archive:existing;")).toEqual([["after ordinary restore"]]);
    expect(await f.query("SELECT VALUE verb FROM activity_event WHERE target = workbook:already_archived ORDER BY verb;"))
      .toEqual([["workbook.create", "workbook.rename", "workbook.restore"]]);
    expect(await f.query("SELECT verb, actor FROM activity_event WHERE target = ent_old_archive:existing AND verb = 'record.update';"))
      .toEqual([[{ verb: "record.update", actor: new RecordId("user", "member") }]]);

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

    // The reserved forward-stop version 120 is a disposable fixture script,
    // not shipped in the migration directory or applied to any real workspace.
    // Previous lifecycle guards and new activity history remain.
    const beforeStop = JSON.stringify(await f.query(snapshotSql));
    const stopRehearsal = { version: 120, name: "120-fixture-forward-stop.surql",
      sql: "BEGIN TRANSACTION; DEFINE FUNCTION OVERWRITE fn::workbook_entity_guard_enabled() -> bool { RETURN false; } PERMISSIONS NONE; COMMIT TRANSACTION;" };
    await f.apply(stopRehearsal);
    await f.apply(stopRehearsal);
    expect(await f.query("SELECT VALUE version FROM ONLY schema_version:current;")).toEqual([120]);
    expect(await f.query("RETURN fn::workbook_entity_guard_enabled();")).toEqual([false]);
    expect(JSON.stringify(await f.query(snapshotSql))).toBe(beforeStop);
    // Even a deliberate replay of the preceding definition cannot re-enable
    // the forward setting; restore the test's version to 120 after rehearsal.
    await f.apply(migration!);
    expect(await f.query("RETURN fn::workbook_entity_guard_enabled();")).toEqual([false]);
    await f.apply(stopRehearsal);
    expect(await f.query("SELECT VALUE version FROM ONLY schema_version:current;")).toEqual([120]);
    await act(owner, "CREATE ent_current_fixture:after_stop SET code = 'after-stop', value = 'normal';");
    expect(await f.query("SELECT VALUE verb FROM activity_event WHERE target = ent_current_fixture:after_stop;")).toEqual([["record.create"]]);
    await act(owner, archive("legacy"));
    await expect(act(owner, "UPDATE ent_legacy_fixture:existing SET value = 'changed';")).rejects.toThrow(/workbook:trash-read-only/);
    expect(await f.query("SELECT VALUE value FROM ent_legacy_fixture:existing;")).toEqual([["existing"]]);
  } finally { await f.close(); }
}, 180_000);

// The historical frontend store is deliberately fixed to the last database-only
// release; the new frontend must instead use its declared database version.
for (const historical of [true, false] as const) {
localTest(historical ? "workspace migration preserves ordinary client flows across versions" : "current workbook client preserves ordinary flows for its declared schema", async () => {
  const [{ createWorkbooksStore }, { createEditorStore }, { createBrowserConn },
    { createWorkbookTemplatesStore, templateSheetsForCreate }, { loadTemplatePackScripts }] = await Promise.all([
    historical ? import("../../../web/test-fixtures/workbooks-118") : import("../../../web/src/lib/workbooks"),
    import("../../../web/src/lib/editor-store"),
    import("../../../web/src/lib/surreal"),
    import("../../../web/src/lib/workbook-templates"),
    import("@surreal-ck/shared/template-packs"),
  ]);
  const left = await fixture();
  let right: Fixture | undefined;
  const readVersion = async (f: Fixture) =>
    (await f.query("SELECT VALUE version FROM ONLY schema_version:current;"))[0];
  async function setup(f: Fixture) {
    for (const script of f.scripts.filter(s => s.version <= (historical ? 118 : 119))) await f.apply(script);
    await f.query("CREATE user:fixture_client CONTENT {subject:'fixture-client', email:'synthetic@example.invalid', kind:'human', is_admin:true};");
    const [pack] = await loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims"] });
    await f.query(pack!.sql);
    const conn = createBrowserConn(await f.member("fixture-client", "admin") as never);
    return { conn, workbooks: createWorkbooksStore({ getConn: () => conn }) };
  }
  type Client = Awaited<ReturnType<typeof setup>>;
  async function exercise(f: Fixture, c: Client, label: string, version: number) {
    expect(await readVersion(f)).toBe(version);
    const workbook = await c.workbooks.createBlank("Synthetic " + label, "Name");
    expect(workbook).not.toBeNull();
    const [records] = await f.query("SELECT id FROM workbook WHERE name = $name;", { name: "Synthetic " + label }) as [{ id: RecordId }[]];
    expect(records).toHaveLength(1);
    const [sheets] = await f.query("SELECT table_name FROM sheet WHERE workbook = $id;", { id: records[0]!.id }) as [{ table_name: string }[]];
    expect(sheets).toHaveLength(1);
    const table = sheets[0]!.table_name;
    const editor = createEditorStore({ getConn: () => c.conn });
    const initial = "Synthetic entry " + label;
    const edited = initial + " edited";
    try {
      await editor.loadWorkbook(workbook!.id);
      expect(editor.sheets).toHaveLength(1);
      expect(await editor.saveRows([{ values: { name: initial } }])).toBe(true);
      await editor.reloadRows();
      const rows = editor.rows.filter(row => row.values.name === initial);
      expect(rows).toHaveLength(1);
      expect(await editor.saveRows([{ id: rows[0]!.id, values: { name: edited }, baseValues: { name: initial } }])).toBe(true);
      await editor.reloadRows();
      expect(editor.rows.map(row => row.values.name)).toEqual([edited]);
      expect(await f.query("SELECT VALUE name FROM type::table($table);", { table })).toEqual([[edited]]);
    } finally { editor.reset(); }
    expect(await c.workbooks.trash(workbook!.id)).toBe(true);
    expect(await f.query("SELECT VALUE lifecycle FROM ONLY $record;", { record: records[0]!.id })).toEqual(["trash"]);
    expect(await c.workbooks.restore(workbook!.id)).toBe(true);
    expect(await f.query("SELECT VALUE lifecycle FROM ONLY $record;", { record: records[0]!.id })).toEqual(["active"]);
    const reopened = createEditorStore({ getConn: () => c.conn });
    try {
      await reopened.loadWorkbook(workbook!.id);
      expect(reopened.rows.map(row => row.values.name)).toEqual([edited]);
      const row = reopened.rows[0]!;
      const restoredName = edited + " restored";
      expect(await reopened.saveRows([{ id: row.id, values: { name: restoredName }, baseValues: { name: edited } }])).toBe(true);
      await reopened.reloadRows();
      expect(reopened.rows.map(r => r.values.name)).toEqual([restoredName]);
      expect(await f.query("SELECT VALUE name FROM type::table($table);", { table })).toEqual([[restoredName]]);
    } finally { reopened.reset(); }
    if (!historical) {
      const [verbs] = await f.query("SELECT VALUE verb FROM activity_event WHERE target_kind = 'record' AND target INSIDE (SELECT VALUE id FROM type::table($table));", { table }) as [string[]];
      expect(verbs.sort()).toEqual(["record.create", "record.update", "record.update"]);
    }
    const templates = createWorkbookTemplatesStore({ getConn: () => c.conn });
    await templates.load();
    const template = templates.byKey("bankruptcy-claims");
    expect(template).toBeDefined();
    const sampleName = "Synthetic template " + label;
    expect(await c.workbooks.createFromTemplate({ ...template!, sheets: templateSheetsForCreate(template!) }, sampleName)).not.toBeNull();
    const [sample] = await f.query("SELECT id FROM workbook WHERE name = $name;", { name: sampleName }) as [{ id: RecordId }[]];
    expect(sample).toHaveLength(1);
    const [sampleSheets] = await f.query("SELECT table_name FROM sheet WHERE workbook = $id;", { id: sample[0]!.id }) as [{ table_name: string }[]];
    const counts = [];
    for (const sheet of sampleSheets) {
      const [result] = await f.query("SELECT count() AS n FROM type::table($table) GROUP ALL;", { table: sheet.table_name }) as [{ n: number }[]];
      counts.push(result[0]?.n ?? 0);
    }
    expect(counts.sort((a, b) => a - b)).toEqual([6, 12]);
    console.log("WORKBOOK_COMPATIBILITY_FLOW", JSON.stringify({ label, version, utc: new Date().toISOString(), templateRows: counts, ordinaryWrites: 3, restored: true }));
  }
  try {
    const first = await setup(left);
    if (!historical) {
      await exercise(left, first, "declared-schema", 119);
      return;
    }
    right = await fixture();
    const second = await setup(right);
    await exercise(left, first, "before-upgrade", 118);
    await left.apply(left.scripts.find(s => s.version === 119)!);
    expect([await readVersion(left), await readVersion(right)]).toEqual([119, 118]);
    // Both old clients stay connected while one workspace has been upgraded.
    await exercise(left, first, "mixed-upgraded", 119);
    await exercise(right, second, "mixed-pending", 118);
    await right.apply(right.scripts.find(s => s.version === 119)!);
    expect([await readVersion(left), await readVersion(right)]).toEqual([119, 119]);
    await exercise(right, second, "after-upgrade", 119);
  } finally {
    if (right) await right.close();
    await left.close();
  }
}, 600_000);
}

const metricAvailabilityTest = test.skipIf(!tiKv || process.env.LOCAL_WORKBOOK_ENTITY_METRIC_PROBE !== "1");
metricAvailabilityTest("ordinary write query timing is observable on the local fixture", async () => {
  const f = await fixture();
  try {
    for (const script of f.scripts.filter(s => s.version <= 118)) await f.apply(script);
    console.log("WORKBOOK_METRIC_PROBE_PHASE", "schema-118-ready");
    await f.query(`CREATE user:owner CONTENT { subject: 'fixture-owner', email: 'owner@example.test', kind: 'human', is_admin: true };
      CREATE user:member CONTENT { subject: 'fixture-member', email: 'member@example.test', kind: 'human', is_admin: false };
      CREATE workbook:metric SET name = 'Ordinary metric fixture';
      DEFINE TABLE ent_current_fixture SCHEMALESS ${buildEntityTableMemberPermissions("ent_current_fixture")};
      ${previousActivity("ent_current_fixture")}
      CREATE sheet:metric SET workbook = workbook:metric, table_name = 'ent_current_fixture', label = 'Metric table';`);
    const metricRows = Array.from({ length: 20 }, (_, index) => new RecordId("ent_current_fixture", `metric_${index}`));
    await f.query(`BEGIN TRANSACTION; ${Array.from({ length: 20 }, (_, index) => `CREATE ent_current_fixture:metric_${index} SET value = 0;`).join("\n")} COMMIT TRANSACTION;`);
    console.log("WORKBOOK_METRIC_PROBE_PHASE", "ordinary-data-ready");
    for (const role of ["admin", "participant"] as const) {
      const session = await f.member(role === "admin" ? "fixture-owner" : "fixture-member", role);
      await ordinaryMetricProbe(f, session, role, metricRows);
    }
    const [values] = await f.query("SELECT VALUE value FROM ent_current_fixture ORDER BY value;");
    expect(values).toEqual([...Array.from({ length: 19 }, () => 2), 4]);
  } finally { await f.close(); }
}, 180_000);

// A separate opt-in cost experiment. The normal gate exercises the lifecycle
// contract above; same-engine timing requires the explicitly owned TiKV fixture.
// Identical fresh 118/119 datasets; pair the rounds in alternating order and do
// not automatically retry writes. Nothing from this test is existing user data.
const localCostTest = test.skipIf(!tiKv || process.env.RUN_LOCAL_WORKBOOK_ENTITY_COST !== "1");
const costTables = ["ent_perf_legacy", "ent_perf_modern"] as const;
type CostTable = typeof costTables[number];
type CostMode = "single" | "batch";
type FailureCategory = "conflict" | "token-expired" | "session-expired" | "auth" | "not-allowed" | "timeout" | "cancelled" | "not-executed" | "connection" | "wrong-row-count" | "server-other" | "unknown";
type Observations = { ms: number[]; internalMs: number[]; metricFailures: number; failures: number; conflicts: number; rows: number; categories: Partial<Record<FailureCategory, number>> };
const observations = (): Observations => ({ ms: [], internalMs: [], metricFailures: 0, failures: 0, conflicts: 0, rows: 0, categories: {} });

// Report only fixed, non-sensitive categories, never the server's raw
// exception text, data, identifiers, or authentication material.
function failureCategory(error: unknown): FailureCategory {
  const seen = new Set<Error>();
  let fallback: FailureCategory = "unknown";
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (error instanceof NotAllowedError) {
      if (error.details?.kind === "Auth") {
        if (error.details.details.kind === "TokenExpired") return "token-expired";
        if (error.details.details.kind === "SessionExpired") return "session-expired";
        fallback = "auth";
      } else fallback = "not-allowed";
    } else if (isRetryableConflict(error)) return "conflict";
    else if (error instanceof QueryError) {
      if (error.isTimedOut) return "timeout";
      if (error.isCancelled) return "cancelled";
      if (error.isNotExecuted) fallback = "not-executed";
      else if (fallback === "unknown") fallback = "server-other";
    } else if (error instanceof ConnectionUnavailableError) return "connection";
    else if (error instanceof AuthenticationError) fallback = "auth";
    else if (error instanceof ServerError && fallback === "unknown") fallback = error.kind === "Connection" ? "connection" : "server-other";
    error = error.cause;
  }
  return fallback;
}
function failed(out: Observations, category: FailureCategory) {
  out.failures++;
  out.categories[category] = (out.categories[category] ?? 0) + 1;
  if (category === "conflict") out.conflicts++;
}
function concurrencyValid(before: Observations, after: Observations, needed: number): boolean {
  // A completely failed or otherwise invalid comparison never establishes
  // a valid baseline. Only definite conflicts may be compared as such.
  return before.ms.length > 0 && after.ms.length > 0
    && before.ms.length + before.failures === needed && after.ms.length + after.failures === needed
    && before.failures === before.conflicts && after.failures === after.conflicts;
}
function concurrencyPassed(before: Observations, after: Observations, needed: number): boolean {
  return concurrencyValid(before, after, needed) && after.conflicts <= before.conflicts && after.failures <= before.failures;
}
test("ordinary concurrency comparison requires a valid baseline", () => {
  const yes = observations(), allFailed = observations(), invalid = observations(), oneConflict = observations();
  yes.ms.push(1, 2);
  failed(allFailed, "conflict"); failed(allFailed, "conflict");
  failed(invalid, "session-expired"); invalid.ms.push(1);
  failed(oneConflict, "conflict"); oneConflict.ms.push(1);
  expect(concurrencyPassed(allFailed, yes, 2)).toBe(false);
  expect(concurrencyPassed(yes, allFailed, 2)).toBe(false);
  expect(concurrencyPassed(invalid, yes, 2)).toBe(false);
  expect(concurrencyPassed(oneConflict, yes, 2)).toBe(true);
  expect(concurrencyPassed(yes, oneConflict, 2)).toBe(false);
  expect(concurrencyPassed(yes, yes, 2)).toBe(true);
});
function percentile(values: number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (fraction === 0.5 && sorted.length % 2 === 0) return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
const summarize = (s: Observations) => ({ samples: s.ms.length, failures: s.failures, conflicts: s.conflicts, rows: s.rows, categories: s.categories,
  p50: Number(percentile(s.ms, 0.5).toFixed(3)), p95: Number(percentile(s.ms, 0.95).toFixed(3)),
  internal: { samples: s.internalMs.length, metricFailures: s.metricFailures,
    p50: Number(percentile(s.internalMs, 0.5).toFixed(3)), p95: Number(percentile(s.internalMs, 0.95).toFixed(3)) } });
function mergeSamples(target: Observations, source: Observations) {
  target.ms.push(...source.ms); target.internalMs.push(...source.internalMs); target.metricFailures += source.metricFailures; target.failures += source.failures; target.conflicts += source.conflicts; target.rows += source.rows;
  for (const [category, count] of Object.entries(source.categories) as [FailureCategory, number][]) {
    target.categories[category] = (target.categories[category] ?? 0) + count;
  }
}
const rowsPerCostTable = 128;
const seedRows = (table: string, count: number) => Array.from({ length: count }, (_, i) => `CREATE ${table}:row_${i} SET value = 0;`).join("\n");

// Progress is emitted after whole fixture phases or paired rounds, never in
// measureWrite's timed interval. Aggregate counts/elapsed only.
function costProgress(stage: string, start: number, detail: Record<string, unknown> = {}) {
  console.log("WORKBOOK_LIFECYCLE_PROGRESS", JSON.stringify({
    utc: new Date().toISOString(), stage, elapsedMs: Math.round(performance.now() - start), ...detail,
  }));
}

async function seedPerfFixture(candidate: boolean, arm: "left" | "right" | "control-a" | "control-b" | "candidate") {
  const phaseStart = performance.now();
  const version = candidate ? 119 : 118;
  costProgress("setup-start", phaseStart, { arm, version });
  const f = await fixture();
  costProgress("setup-connection", phaseStart, { arm, version });
  try {
    for (const script of f.scripts.filter(s => s.version < 106)) await f.apply(script);
    costProgress("setup-migrations-pre106", phaseStart, { arm, version });
    await f.query(`CREATE user:owner CONTENT { subject: 'perf-owner', email: 'perf-owner@example.test', kind: 'human', is_admin: true };
      ${Array.from({ length: 4 }, (_, i) => `CREATE user:editor_${i} CONTENT { subject: 'perf-editor-${i}', email: 'perf-editor-${i}@example.test', kind: 'human', is_admin: false };`).join("\n")}
      CREATE workbook:perf_legacy SET name = 'Existing cost workbook';
      DEFINE TABLE ent_perf_legacy SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      ${previousActivity("ent_perf_legacy")}
      CREATE sheet:perf_legacy SET workbook = workbook:perf_legacy, table_name = 'ent_perf_legacy', label = 'Existing cost table';
      BEGIN TRANSACTION; ${seedRows("ent_perf_legacy", rowsPerCostTable)} COMMIT TRANSACTION;`);
    costProgress("setup-legacy-data", phaseStart, { arm, version });
    for (const script of f.scripts.filter(s => s.version >= 106 && s.version <= 118)) await f.apply(script);
    costProgress("setup-through118", phaseStart, { arm, version });
    await f.query(`CREATE workbook:perf_modern SET name = 'Current cost workbook';
      DEFINE TABLE ent_perf_modern SCHEMALESS ${buildEntityTableMemberPermissions("ent_perf_modern")};
      ${previousActivity("ent_perf_modern")}
      CREATE sheet:perf_modern SET workbook = workbook:perf_modern, table_name = 'ent_perf_modern', label = 'Current cost table';
      BEGIN TRANSACTION; ${seedRows("ent_perf_modern", rowsPerCostTable)} COMMIT TRANSACTION;`);
    costProgress("setup-modern-data", phaseStart, { arm, version });
    // Exercise metadata lookup in a realistically populated catalog, not only
    // an empty or single-sheet workspace. The data is intentionally all inert.
    for (let w = 0; w < 18; w++) {
      const workbook = `perf_catalog_${w}`;
      const data = Array.from({ length: 11 }, (_, i) => {
        const table = `ent_perf_catalog_${w}_${i}`;
        return `DEFINE TABLE ${table} SCHEMALESS ${buildEntityTableMemberPermissions(table)};
          ${previousActivity(table)}
          CREATE sheet:perf_catalog_${w}_${i} SET workbook = workbook:${workbook}, table_name = '${table}', label = 'Catalog';
          ${seedRows(table, 5)}`;
      });
      await f.query(`BEGIN TRANSACTION; CREATE workbook:${workbook} SET name = 'Catalog workbook'; ${data.join("\n")} COMMIT TRANSACTION;`);
      if ((w + 1) % 3 === 0) costProgress("setup-catalog", phaseStart, { arm, version, catalogWorkbooks: w + 1 });
    }
    if (candidate) await f.apply(f.scripts.find(s => s.version === 119)!);
    costProgress("setup-schema-ready", phaseStart, { arm, version });
    const [size] = await f.query("RETURN { workbooks: count(SELECT id FROM workbook), sheets: count(SELECT id FROM sheet), rows: count(SELECT id FROM ent_perf_legacy) + count(SELECT id FROM ent_perf_modern) };");
    expect(size).toEqual({ workbooks: 20, sheets: 200, rows: rowsPerCostTable * 2 });
    const [initialActivity] = await f.query("RETURN count(SELECT id FROM activity_event);");
    expect(typeof initialActivity).toBe("number");
    costProgress("setup-ready", phaseStart, { arm, version, workbooks: 20, sheets: 200, seededRows: 1246 });
    return { ...f, initialActivity: Number(initialActivity), written: 0 };
  } catch (error) { await f.close(); throw error; }
}

type PerfFixture = Awaited<ReturnType<typeof seedPerfFixture>>;

async function measureWrite(f: PerfFixture, session: Surreal, table: CostTable, ids: number[], value: number, out: Observations, metric?: { tracker: BatchMetricTracker; arm: number }) {
  const records = ids.map(i => new RecordId(table, `row_${i}`));
  const begin = performance.now();
  let success = false;
  try {
    const result = ids.length === 1
      ? await session.query("UPDATE $row SET value = $value RETURN AFTER;", { row: records[0], value }).collect()
      : await session.query(`BEGIN TRANSACTION; UPDATE ${table} SET value = $value WHERE id INSIDE $records RETURN AFTER; COMMIT TRANSACTION;`, { records, value }).collect();
    const elapsed = performance.now() - begin;
    const returned = result.filter(Array.isArray).reduce((sum, rows) => sum + rows.length, 0);
    if (returned !== ids.length) { failed(out, "wrong-row-count"); return; }
    out.ms.push(elapsed);
    out.rows += returned;
    f.written += returned;
    success = true;
  } catch (error) {
    // No retries; preserve definite conflicts and all other failed/unknown results
    // in the measured denominator rather than excluding them from the report.
    failed(out, failureCategory(error));
  } finally {
    if (metric) {
      const duration = await metric.tracker.completed(metric.arm, success);
      if (success && duration !== undefined) out.internalMs.push(duration);
      else out.metricFailures++;
    }
  }
}

type PairedSessions = readonly [Surreal[], Surreal[]];
async function openAlignedSessions(versions: readonly PerfFixture[]): Promise<Surreal[][]> {
  return Promise.all(versions.map(async f => Promise.all([
    f.member("perf-owner", "admin"),
    ...Array.from({ length: 4 }, (_, i) => f.member(`perf-editor-${i}`, "participant")),
  ])));
}
async function openPairedSessions(versions: readonly [PerfFixture, PerfFixture]): Promise<PairedSessions> {
  return await openAlignedSessions(versions) as [Surreal[], Surreal[]];
}
async function closePairedSessions(sessions: readonly Surreal[][] | undefined) {
  if (sessions) await Promise.all(sessions.flat().map(session => session.close()));
}
function sessionAges(sessions: readonly Surreal[][]) {
  const now = Date.now();
  const times = sessions.flat().map(session => sessionTiming.get(session)!);
  const ages = times.map(t => now - t.issuedMs);
  return { minAgeMs: Math.min(...ages), maxAgeMs: Math.max(...ages),
    issueSkewMs: Math.max(...ages) - Math.min(...ages), minRemainingMs: Math.min(...times.map(t => t.expiresMs - now)) };
}
// An ordinary read-only local session of the original 30 minute lifetime
// provides expiry evidence without reusing or changing measured sessions.
async function observeSession(session: Surreal) {
  const timing = sessionTiming.get(session)!;
  let category: FailureCategory | "ok";
  try {
    const result = await session.query("SELECT VALUE value FROM ent_perf_modern:row_0;").collect();
    category = Array.isArray(result[0]) && result[0].length === 1 ? "ok" : "wrong-row-count";
  } catch (error) { category = failureCategory(error); }
  return { category, observedAgeMs: Date.now() - timing.issuedMs, remainingMs: timing.expiresMs - Date.now() };
}
function pairedBlockOrder(order: readonly [0, 1] | readonly [1, 0], block: number) {
  return block % 2 ? [order[1], order[0]] as const : order;
}
function balancedOrder(round: number, offset: number) {
  const cell = (round + offset) % 4;
  return { order: cell % 2 ? [1, 0] as const : [0, 1] as const,
    modes: cell >= 2 ? ["batch", "single"] as const : ["single", "batch"] as const };
}
test("ordinary paired write experiment balances both orders independently", () => {
  for (const offset of [0, 1, 2, 3]) {
    const cells = Array.from({ length: 8 }, (_, round) => balancedOrder(round, offset));
    for (const first of [0, 1]) for (const mode of ["single", "batch"]) {
      expect(cells.filter(cell => cell.order[0] === first && cell.modes[0] === mode)).toHaveLength(2);
    }
    for (const { order } of cells) for (const blocks of [8, 10]) {
      expect(Array.from({ length: blocks }, (_, block) => pairedBlockOrder(order, block)[0]).filter(first => first === 0)).toHaveLength(blocks / 2);
    }
  }
});

// Same-version calibration is fixed before measurement. A subsequent
// comparison plan must be recorded from calibration evidence first.
const calibrationRounds = 8;
const comparisonRounds: number | undefined = undefined;

localCostTest("119 paired ordinary TiKV write cost and concurrent editors", async () => {
  const experimentStart = performance.now();
  const mode = process.env.LOCAL_WORKBOOK_ENTITY_COST_MODE;
  if (mode !== "internal-calibration" && mode !== "comparison") throw new Error("explicit cost experiment mode required");
  const calibration = mode === "internal-calibration";
  const rounds = calibration ? calibrationRounds : comparisonRounds;
  if (!rounds || rounds < 8 || rounds % 4 !== 0) throw new Error("calibrated comparison plan required");
  costProgress("experiment-start", experimentStart, { mode, rounds, design: "short-paired-blocks", primary: "internal-batch" });
  const baseline = await seedPerfFixture(false, "left");
  let candidate: PerfFixture | undefined;
  let sessions: PairedSessions | undefined;
  try {
    candidate = await seedPerfFixture(!calibration, "right");
    const versions = [baseline, candidate] as const;
    expect(candidate.initialActivity).toBe(baseline.initialActivity);
    costProgress("both-arms-ready", experimentStart);
    const expiryWitnesses = calibration ? await Promise.all(versions.map(f => f.member("perf-editor-0", "participant"))) : [];
    if (calibration) {
      const before = await Promise.all(expiryWitnesses.map(observeSession));
      costProgress("ordinary-session-witness-start", experimentStart, { before });
      expect(before.every(result => result.category === "ok")).toBe(true);
    }
    const singles = 80, batches = 10, batchSize = 20;
    let groupOrdinal = 0;
    const refresh = async () => {
      await closePairedSessions(sessions);
      sessions = await openPairedSessions(versions);
      const ages = sessionAges(sessions);
      costProgress("paired-sessions-ready", experimentStart, ages);
      expect(ages.issueSkewMs).toBeLessThanOrEqual(10_000);
      expect(ages.minRemainingMs).toBeGreaterThan(1_700_000);
      return sessions;
    };
    const reports: Array<Record<string, unknown>> = [];
    const concurrencyReports: Array<Record<string, unknown>> = [];
    const costs: Array<{ p50IncreasePct: number; limit: number; failures: number; enough: boolean }> = [];
    const concurrencyChecks: Array<{ baseline: Observations; candidate: Observations }> = [];
    for (const table of costTables) {
      const tableClass = table === "ent_perf_legacy" ? "prior-106-guard" : "newer-table";
      for (const actor of ["owner", "member"] as const) {
        const pairedSessions = await refresh();
        const actorStart = performance.now();
        costProgress("warmup-start", experimentStart, { tableClass, actor });
        const activeSession = (arm: number) => pairedSessions[arm][actor === "owner" ? 0 : 1];
        const offset = groupOrdinal++;
        // Untimed warmup in both arms, identical normal writes.
        for (const arm of [0, 1]) {
          const f = versions[arm], warm = observations();
          for (let i = 0; i < 10; i++) await measureWrite(f, activeSession(arm), table, [i], i + 1, warm);
          for (let i = 0; i < 3; i++) await measureWrite(f, activeSession(arm), table, Array.from({ length: batchSize }, (_, n) => (i * batchSize + n) % rowsPerCostTable), 100 + i, warm);
          expect(warm.failures).toBe(0);
        }
        costProgress("warmup-complete", actorStart, { tableClass, actor });
        const tracker = await BatchMetricTracker.open(versions);
        costProgress("internal-metric-ready", actorStart, { tableClass, actor });
        const whole = { single: [observations(), observations()], batch: [observations(), observations()] };
        const perRound: Record<CostMode, Array<unknown>> = { single: [], batch: [] };
        for (let round = 0; round < rounds; round++) {
          const { order, modes } = balancedOrder(round, offset);
          for (const mode of modes) {
            const roundStart = performance.now();
            costProgress("paired-round-start", experimentStart, { tableClass, actor, mode, round: round + 1 });
            const samples = [observations(), observations()];
            const count = mode === "single" ? singles : batches;
            const blockSize = mode === "single" ? 10 : 1;
            // Short serial pairs: same workload and row order in the two arms,
            // with the first arm alternating within a full factorial round.
            // No concurrent work between arms or timed login/diagnostics.
            for (let start = 0; start < count; start += blockSize) {
              for (const arm of pairedBlockOrder(order, start / blockSize)) {
                const f = versions[arm];
                for (let i = start; i < start + blockSize; i++) {
                  const ids = mode === "single" ? [(round * singles + i) % rowsPerCostTable]
                    : Array.from({ length: batchSize }, (_, n) => ((round * batches + i) * batchSize + n) % rowsPerCostTable);
                  await measureWrite(f, activeSession(arm), table, ids, 1000 * (round + 1) + i + (mode === "batch" ? 500 : 0), samples[arm], { tracker, arm });
                }
              }
            }
            for (const arm of [0, 1]) mergeSamples(whole[mode][arm], samples[arm]);
            const paired = { round: round + 1, order, workloadFirst: modes[0], blockSize, blocksPerArm: count / blockSize,
              baseline: summarize(samples[0]), candidate: summarize(samples[1]), samplesMs: samples.map(arm => arm.ms),
              internalSamplesMs: samples.map(arm => arm.internalMs) };
            perRound[mode].push(paired);
            costProgress("paired-round-complete", roundStart, { tableClass, actor, mode, ...paired });
          }
        }
        for (const mode of ["single", "batch"] as const) {
          const [before, after] = whole[mode], a = summarize(before), b = summarize(after);
          const rawBaseP50 = percentile(before.internalMs, 0.5);
          const p50IncreasePct = rawBaseP50 > 0 ? (percentile(after.internalMs, 0.5) / rawBaseP50 - 1) * 100 : Number.POSITIVE_INFINITY;
          const baseEnd = percentile(before.ms, 0.5);
          const endToEndIncreasePct = baseEnd > 0 ? (percentile(after.ms, 0.5) / baseEnd - 1) * 100 : Number.POSITIVE_INFINITY;
          const limit = mode === "single" ? 10 : 15;
          const needed = rounds * (mode === "single" ? singles : batches);
          const failures = a.failures + b.failures, enough = a.samples === needed && b.samples === needed
            && a.internal.samples === needed && b.internal.samples === needed && a.internal.metricFailures + b.internal.metricFailures === 0;
          costs.push({ p50IncreasePct, limit, failures, enough });
          const report = { table: tableClass, actor, mode, limit, baseline: a, candidate: b,
            p50IncreasePct: Number(p50IncreasePct.toFixed(3)), endToEndIncreasePct: Number(endToEndIncreasePct.toFixed(3)), rounds: perRound[mode] };
          reports.push(report);
          // All six rounds are combined from their original observations, not
          // averaged round medians. Preserve the exact decision at this stage.
          costProgress("cost-complete", actorStart, { ...report, enough, failures,
            passed: failures === 0 && enough && (calibration || p50IncreasePct <= limit) });
        }
        costProgress("actor-complete", actorStart, { tableClass, actor, ...sessionAges(pairedSessions) });
      }
      const concurrentSessions = await refresh();
      const concurrent = [observations(), observations()];
      const roundResults = [];
      for (let round = 0; round < 4; round++) {
        const roundStart = performance.now();
        costProgress("concurrency-round-start", experimentStart, { tableClass, round: round + 1 });
        const order = round % 2 ? [1, 0] as const : [0, 1] as const;
        const roundSamples = [observations(), observations()];
        for (const arm of order) {
          const f = versions[arm];
          const lanes = Array.from({ length: 4 }, () => observations());
          await Promise.all(concurrentSessions[arm].slice(1).map(async (editor, lane) => {
            for (let i = 0; i < 40; i++) {
              // Four normal editors of the same workbook, disjoint row lanes.
              await measureWrite(f, editor, table, [lane * 32 + i % 32], 10000 + round * 100 + i, lanes[lane]);
            }
          }));
          for (const lane of lanes) mergeSamples(roundSamples[arm], lane);
          mergeSamples(concurrent[arm], roundSamples[arm]);
        }
        const paired = { round: round + 1, order, baseline: summarize(roundSamples[0]), candidate: summarize(roundSamples[1]) };
        roundResults.push(paired);
        costProgress("concurrency-round-complete", roundStart, { tableClass, ...paired });
      }
      const [before, after] = concurrent;
      concurrencyChecks.push({ baseline: before, candidate: after });
      const concurrencyReport = { table: tableClass, editors: 4, disjointRows: rowsPerCostTable,
        baseline: summarize(before), candidate: summarize(after), rounds: roundResults };
      concurrencyReports.push(concurrencyReport);
      costProgress("concurrency-complete", experimentStart, { ...concurrencyReport,
        ...sessionAges(concurrentSessions), valid: concurrencyValid(before, after, 640),
        passed: calibration ? concurrencyValid(before, after, 640) : concurrencyPassed(before, after, 640) });
    }
    if (calibration) {
      const after = await Promise.all(expiryWitnesses.map(observeSession));
      costProgress("ordinary-session-witness-end", experimentStart, { after });
    }
    // Print the full measured result before asserting gates, preserving red
    // evidence if any workload exceeds either threshold or has extra failures.
    console.log("WORKBOOK_LIFECYCLE_COST", JSON.stringify({ workbooks: 20, sheets: 200, seededRows: 1246,
      engine: "local TiKV", mode, design: "short-paired-blocks", primary: "internal-batch", counts: { rounds, singles, batches, batchSize }, costs: reports, concurrency: concurrencyReports }));
    costProgress("readback-start", experimentStart);
    for (const f of versions) {
      const [finalActivity] = await f.query("RETURN count(SELECT id FROM activity_event);");
      expect(Number(finalActivity) - f.initialActivity).toBe(f.written);
    }
    costProgress("readback-complete", experimentStart);
    for (const cost of costs) {
      expect(cost.failures).toBe(0);
      expect(cost.enough).toBe(true);
      if (!calibration) expect(cost.p50IncreasePct).toBeLessThanOrEqual(cost.limit);
    }
    for (const { baseline: before, candidate: after } of concurrencyChecks) {
      expect(before.ms.length + before.failures).toBe(640);
      expect(after.ms.length + after.failures).toBe(640);
      expect(calibration ? concurrencyValid(before, after, 640) : concurrencyPassed(before, after, 640)).toBe(true);
    }
  } finally {
    const cleanupStart = performance.now();
    costProgress("cleanup-start", experimentStart);
    try { await closePairedSessions(sessions); }
    finally {
      try { await candidate?.close(); } finally { await baseline.close(); }
    }
    costProgress("cleanup-complete", cleanupStart);
  }
// Opt-in only: full catalog initialization and all alternating samples
// exceed fifteen minutes on the isolated TiKV fixture.
}, 3_600_000);

// The only predeclared three-arm end-to-end fallback. Both 118 arms are
// independent controls; 119 is a separate fixture with identical data and
// workload. Internal query duration is retained as a reference only.
type TripleArm = 0 | 1 | 2;
type TripleOrder = readonly [TripleArm, TripleArm, TripleArm];
const triplePermutations: readonly TripleOrder[] = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const tripleRounds = 12, tripleSingles = 80, tripleBatches = 10, tripleBatchSize = 20;
const triplePairs = [[0, 1, "B/A"], [0, 2, "C/A"], [1, 2, "C/B"]] as const;
function tripleSchedule(round: number, offset: number) {
  const cell = (round + offset) % 12;
  return { order: triplePermutations[cell % 6],
    modes: cell >= 6 ? ["batch", "single"] as const : ["single", "batch"] as const };
}
function tripleBlockOrder(order: TripleOrder, block: number): TripleOrder {
  const index = block % 3;
  return [order[index], order[(index + 1) % 3], order[(index + 2) % 3]];
}
const tripleConcurrencyOrders: readonly (readonly TripleOrder[])[] = [
  [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]],
  [[0, 2, 1], [1, 0, 2], [0, 1, 2], [1, 2, 0]],
];
test("ordinary triple write schedule balances every position and directed adjacency", () => {
  for (const offset of [0, 1, 2, 3]) {
    const cells = Array.from({ length: tripleRounds }, (_, round) => tripleSchedule(round, offset));
    expect(new Set(cells.map(cell => `${cell.order.join("")}:${cell.modes[0]}`)).size).toBe(12);
    for (const blocks of [8, 10]) {
      const orders = cells.flatMap(cell => Array.from({ length: blocks }, (_, block) => tripleBlockOrder(cell.order, block)));
      for (const arm of [0, 1, 2]) {
        for (const position of [0, 1, 2]) expect(orders.filter(order => order[position] === arm)).toHaveLength(orders.length / 3);
        for (const next of [0, 1, 2].filter(other => other !== arm)) {
          const adjacent = orders.filter(order => order.indexOf(arm as TripleArm) + 1 === order.indexOf(next as TripleArm));
          expect(adjacent).toHaveLength(orders.length / 3);
        }
      }
    }
  }
  const orders = tripleConcurrencyOrders.flat();
  for (const arm of [0, 1, 2]) {
    const positions = [0, 1, 2].map(position => orders.filter(order => order[position] === arm).length);
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(1);
  }
});
function tripleSummary(samples: readonly Observations[]) {
  return triplePairs.map(([left, right, label]) => {
    const b = samples[left], c = samples[right], baseline = percentile(b.ms, 0.5), candidate = percentile(c.ms, 0.5);
    const baseInternal = percentile(b.internalMs, 0.5), candidateInternal = percentile(c.internalMs, 0.5);
    return { comparison: label, p50IncreasePct: baseline > 0 ? (candidate / baseline - 1) * 100 : null,
      internalReferenceP50IncreasePct: baseInternal > 0 && b.internalMs.length === b.ms.length && c.internalMs.length === c.ms.length
        ? (candidateInternal / baseInternal - 1) * 100 : null };
  });
}
const tripleEndpointTest = test.skipIf(!tiKv || process.env.RUN_LOCAL_WORKBOOK_ENTITY_COST !== "1" || process.env.LOCAL_WORKBOOK_ENTITY_COST_MODE !== "triple-endpoint");
tripleEndpointTest("ordinary three-arm TiKV write comparison and concurrent editors", async () => {
  const experimentStart = performance.now();
  costProgress("triple-experiment-start", experimentStart, { mode: "triple-endpoint", rounds: tripleRounds,
    arms: [118, 118, 119], design: "short-serial-triple-blocks", primary: "end-to-end", internal: "reference-only" });
  const versions: PerfFixture[] = [];
  let sessions: Surreal[][] | undefined;
  try {
    versions.push(await seedPerfFixture(false, "control-a"));
    versions.push(await seedPerfFixture(false, "control-b"));
    versions.push(await seedPerfFixture(true, "candidate"));
    expect(versions.every(f => f.initialActivity === versions[0].initialActivity)).toBe(true);
    const costs: Array<{ enough: boolean; failures: number }> = [];
    const reports: Array<Record<string, unknown>> = [];
    const concurrency: Array<Record<string, unknown>> = [];
    const concurrencyChecks: boolean[] = [];
    async function refresh() {
      await closePairedSessions(sessions);
      sessions = await openAlignedSessions(versions);
      const ages = sessionAges(sessions);
      costProgress("triple-sessions-ready", experimentStart, ages);
      expect(ages.issueSkewMs).toBeLessThanOrEqual(10_000);
      expect(ages.minRemainingMs).toBeGreaterThan(1_700_000);
      return sessions;
    }
    let ordinal = 0;
    for (const [tableIndex, table] of costTables.entries()) {
      const tableClass = table === "ent_perf_legacy" ? "prior-106-guard" : "newer-table";
      for (const actor of ["owner", "member"] as const) {
        let aligned = await refresh();
        const actorStart = performance.now();
        const session = (arm: number) => aligned[arm][actor === "owner" ? 0 : 1];
        const offset = ordinal++;
        for (const arm of [0, 1, 2]) {
          const f = versions[arm], warm = observations();
          for (let i = 0; i < 10; i++) await measureWrite(f, session(arm), table, [i], i + 1, warm);
          for (let i = 0; i < 3; i++) await measureWrite(f, session(arm), table,
            Array.from({ length: tripleBatchSize }, (_, n) => (i * tripleBatchSize + n) % rowsPerCostTable), 100 + i, warm);
          expect(warm.failures).toBe(0);
        }
        // Metric collection is outside the endpoint timer. It is only a
        // reference, and a missing reference is never a successful metric
        // sample. Every measured arm follows the same collection schedule.
        let tracker: BatchMetricTracker | undefined;
        const openReference = async () => {
          try { tracker = await BatchMetricTracker.open(versions); }
          catch {
            tracker = undefined;
            costProgress("triple-reference-unavailable", experimentStart, { tableClass, actor });
          }
        };
        await openReference();
        const whole = { single: versions.map(() => observations()), batch: versions.map(() => observations()) };
        const perRound: Record<CostMode, Array<unknown>> = { single: [], batch: [] };
        for (let round = 0; round < tripleRounds; round++) {
          if (round === 4 || round === 8) {
            aligned = await refresh(); // fixed, synchronous, outside timed writes
            await openReference();
          }
          const { order, modes } = tripleSchedule(round, offset);
          for (const mode of modes) {
            const roundStart = performance.now();
            costProgress("triple-round-start", experimentStart, { tableClass, actor, mode, round: round + 1 });
            const samples = versions.map(() => observations());
            const count = mode === "single" ? tripleSingles : tripleBatches;
            const blockSize = mode === "single" ? 10 : 1;
            for (let start = 0; start < count; start += blockSize) {
              for (const arm of tripleBlockOrder(order, start / blockSize)) {
                for (let i = start; i < start + blockSize; i++) {
                  const ids = mode === "single" ? [(round * tripleSingles + i) % rowsPerCostTable]
                    : Array.from({ length: tripleBatchSize }, (_, n) => ((round * tripleBatches + i) * tripleBatchSize + n) % rowsPerCostTable);
                  await measureWrite(versions[arm], session(arm), table, ids, 1000 * (round + 1) + i + (mode === "batch" ? 500 : 0),
                    samples[arm], tracker ? { tracker, arm } : undefined);
                }
              }
            }
            for (const arm of [0, 1, 2]) mergeSamples(whole[mode][arm], samples[arm]);
            const paired = { round: round + 1, order, workloadFirst: modes[0], blockSize, blocksPerArm: count / blockSize,
              arms: samples.map(summarize), samplesMs: samples.map(s => s.ms), internalSamplesMs: samples.map(s => s.internalMs) };
            perRound[mode].push(paired);
            costProgress("triple-round-complete", roundStart, { tableClass, actor, mode, ...paired });
          }
        }
        for (const mode of ["single", "batch"] as const) {
          const samples = whole[mode], needed = tripleRounds * (mode === "single" ? tripleSingles : tripleBatches);
          const failures = samples.reduce((n, arm) => n + arm.failures, 0), enough = samples.every(arm => arm.ms.length === needed);
          costs.push({ enough, failures });
          const report = { table: tableClass, actor, mode, arms: samples.map(summarize), pairs: tripleSummary(samples),
            needed, failures, enough, rounds: perRound[mode] };
          reports.push(report);
          costProgress("triple-cost-complete", actorStart, report);
        }
        costProgress("triple-actor-complete", actorStart, { tableClass, actor, ...sessionAges(aligned) });
      }
      const aligned = await refresh();
      const totals = versions.map(() => observations());
      const concurrencyRounds = [];
      for (let round = 0; round < 4; round++) {
        const roundStart = performance.now(), order = tripleConcurrencyOrders[tableIndex][round];
        const observationsByArm = versions.map(() => observations());
        for (const arm of order) {
          const lanes = Array.from({ length: 4 }, () => observations());
          await Promise.all(aligned[arm].slice(1).map(async (editor, lane) => {
            for (let i = 0; i < 40; i++) {
              await measureWrite(versions[arm], editor, table, [lane * 32 + i % 32], 10000 + round * 100 + i, lanes[lane]);
            }
          }));
          for (const lane of lanes) mergeSamples(observationsByArm[arm], lane);
          mergeSamples(totals[arm], observationsByArm[arm]);
        }
        const result = { round: round + 1, order, arms: observationsByArm.map(summarize) };
        concurrencyRounds.push(result);
        costProgress("triple-concurrency-round", roundStart, { tableClass, ...result });
      }
      const [a, b, c] = totals;
      const validControl = concurrencyValid(a, b, 640);
      const candidateNotWorse = concurrencyPassed(a, c, 640) && concurrencyPassed(b, c, 640);
      concurrencyChecks.push(validControl && candidateNotWorse);
      const report = { table: tableClass, arms: totals.map(summarize), validControl, candidateNotWorse, rounds: concurrencyRounds };
      concurrency.push(report);
      costProgress("triple-concurrency-complete", experimentStart, { ...report, ...sessionAges(aligned) });
    }
    console.log("WORKBOOK_LIFECYCLE_TRIPLE", JSON.stringify({ arms: [118, 118, 119], workbooks: 20, sheets: 200,
      seededRows: 1246, rounds: tripleRounds, singles: tripleSingles, batches: tripleBatches, batchSize: tripleBatchSize,
      costs: reports, concurrency, internalReferenceOnly: true, operatorDecisionRequired: true }));
    for (const [arm, f] of versions.entries()) {
      const [current] = await f.query("RETURN count(SELECT id FROM activity_event);");
      const observed = Number(current) - f.initialActivity;
      costProgress("triple-readback", experimentStart, { arm, expected: f.written, observed });
      expect(observed).toBe(f.written);
    }
    for (const result of costs) { expect(result.enough).toBe(true); expect(result.failures).toBe(0); }
    for (const passed of concurrencyChecks) expect(passed).toBe(true);
    // Unqualified end-to-end cost estimates and their intervals are for the
    // operator's decision. This functional assertion cannot authorize release.
  } finally {
    const cleanupStart = performance.now();
    try { await closePairedSessions(sessions); }
    finally {
      const outcomes = await Promise.allSettled(versions.map(f => f.close()));
      expect(outcomes.every(result => result.status === "fulfilled")).toBe(true);
    }
    costProgress("triple-cleanup-complete", cleanupStart);
  }
// Only this single explicit triple opt-in has a larger outer fixture budget.
}, 10_800_000);
