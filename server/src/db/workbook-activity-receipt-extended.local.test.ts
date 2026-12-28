import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { RecordId, Surreal, isRetryableConflict } from "surrealdb";
import { loadTemplateScripts, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { ENTITY_TABLE_MEMBER_PERMISSIONS, buildEntityTableMemberPermissions } from "@surreal-ck/shared/entity-table-permissions";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { isAtomicConflict, retryAtomicConflict } from "./atomic-conflict-retry";
import { isGeneratedWorkbookRecordActivity } from "../../../shared/src/workbook-record-activity";
const localTest = test.skipIf(process.env.RUN_LOCAL_WORKBOOK_RECEIPT_EXTENDED !== "1");
const sessionIssues = new WeakMap<Surreal, number>();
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
      sessionIssues.set(session, issued * 1000);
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


type Fixture = Awaited<ReturnType<typeof fixture>>;
type Row = { id: RecordId; value: number; created_at?: unknown; updated_at?: unknown };
type Activity = { id: RecordId; target?: RecordId; actor?: RecordId; verb: string; target_kind?: string; created_at?: unknown };
type Context = { table: string; role: string; stage: string; round?: number; index: number; lane?: number };
const tables = ["ent_perf_legacy", "ent_perf_modern"] as const;
const rowsPerTable = 128;
const form = process.env.LOCAL_WORKBOOK_RECEIPT_SCHEMA;
const evidencePath = process.env.LOCAL_WORKBOOK_RECEIPT_EVIDENCE;
const rawId = (id?: RecordId) => id instanceof RecordId ? [id.table.name, id.id] : null;
const key = (id: RecordId) => JSON.stringify(rawId(id));
const rowView = (row: Row | undefined) => row === undefined ? null : ({ id: rawId(row.id), value: row.value, created_at: row.created_at === undefined ? null : String(row.created_at), updated_at: row.updated_at === undefined ? null : String(row.updated_at) });
const activityView = (ev: Activity) => ({ id: rawId(ev.id), target: rawId(ev.target), actor: rawId(ev.actor), verb: ev.verb, target_kind: ev.target_kind, created_at: String(ev.created_at) });
const rowProjection = "id, value, created_at, updated_at";
const activityProjection = "id, target, actor, verb, target_kind, created_at";
function record(event: Record<string, unknown>, visible = false) {
  if (!evidencePath) throw new Error("private evidence path required");
  const e = { utc: new Date().toISOString(), version: 118, form, ...event };
  appendFileSync(evidencePath, JSON.stringify(e) + "\n");
  if (visible) console.log("ORDINARY_RECEIPT_EXTENDED", JSON.stringify(e));
}
const seedRows = (table: string, n: number) => Array.from({ length: n }, (_, i) => `CREATE ${table}:row_${i} SET value = 0;`).join("\n");
function priorFixtureEvent(table: string) {
  return `DEFINE EVENT OVERWRITE record_activity ON TABLE ${table}
    WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE" THEN {
      LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" };
      LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
      CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id };
    };`;
}
function definition(table: string, legacy = false) {
  const permissions = legacy ? ENTITY_TABLE_MEMBER_PERMISSIONS : buildEntityTableMemberPermissions(table);
  if (form === "standard") return `DEFINE TABLE IF NOT EXISTS ${table} SCHEMALESS CHANGEFEED 7d ${permissions};
    DEFINE FIELD IF NOT EXISTS created_at ON TABLE ${table} TYPE datetime VALUE time::now() READONLY;
    DEFINE FIELD IF NOT EXISTS updated_at ON TABLE ${table} TYPE datetime VALUE time::now();
    DEFINE FIELD IF NOT EXISTS value ON TABLE ${table} TYPE int;
    ${formal118Event(table)}`;
  return `DEFINE TABLE ${table} SCHEMALESS ${permissions}; ${priorFixtureEvent(table)}`;
}
function ages(sessions: Surreal[]) {
  const issued = sessions.map(s => sessionIssues.get(s)!);
  return { minAgeMs: Date.now() - Math.max(...issued), maxAgeMs: Date.now() - Math.min(...issued), issueSkewMs: Math.max(...issued) - Math.min(...issued) };
}
function category(error: unknown) {
  if (isRetryableConflict(error)) return "transaction-conflict";
  if (error instanceof Error) {
    if (/expired/i.test(error.message)) return "session-expired";
    return error.name;
  }
  return "unknown-failure";
}
async function seed(f: Fixture) {
  record({ stage: "seed-start" }, true);
  for (const script of f.scripts.filter(s => s.version < 106)) await f.apply(script);
  await f.query(`CREATE user:owner CONTENT { subject: 'perf-owner', email: 'perf-owner@example.test', kind: 'human', is_admin: true };
    ${Array.from({ length: 4 }, (_, i) => `CREATE user:editor_${i} CONTENT { subject: 'perf-editor-${i}', email: 'perf-editor-${i}@example.test', kind: 'human', is_admin: false };`).join("\n")}
    CREATE workbook:perf_legacy SET name = 'Existing cost workbook';
    ${definition(tables[0], true)}
    CREATE sheet:perf_legacy SET workbook = workbook:perf_legacy, table_name = 'ent_perf_legacy', label = 'Existing cost table';
    BEGIN TRANSACTION; ${seedRows(tables[0], rowsPerTable)} COMMIT TRANSACTION;`);
  for (const script of f.scripts.filter(s => s.version >= 106 && s.version <= 118)) await f.apply(script);
  await f.query(`CREATE workbook:perf_modern SET name = 'Current cost workbook';
    ${definition(tables[1])}
    CREATE sheet:perf_modern SET workbook = workbook:perf_modern, table_name = 'ent_perf_modern', label = 'Current cost table';
    BEGIN TRANSACTION; ${seedRows(tables[1], rowsPerTable)} COMMIT TRANSACTION;`);
  for (let w = 0; w < 18; w++) {
    const workbook = `perf_catalog_${w}`;
    const data = Array.from({ length: 11 }, (_, i) => {
      const table = `ent_perf_catalog_${w}_${i}`;
      return `${definition(table)}
        CREATE sheet:perf_catalog_${w}_${i} SET workbook = workbook:${workbook}, table_name = '${table}', label = 'Catalog';
        ${seedRows(table, 5)}`;
    });
    const statement = `BEGIN TRANSACTION; CREATE workbook:${workbook} SET name = 'Catalog workbook'; ${data.join("\n")} COMMIT TRANSACTION;`;
    // Catalog fixture setup only, one explicit transaction per workbook.
    // Use the existing definite-rollback conflict contract; all subsequent
    // ordinary write/receipt verification operations are never repeated.
    let attempt = 0;
    await retryAtomicConflict(async () => {
      attempt++;
      try { await f.query(statement); }
      catch (error) {
        record({ stage: "seed-transaction-rejected", catalogIndex: w, attempt,
          knownRollback: isAtomicConflict(error), category: category(error) }, true);
        throw error;
      }
    }, undefined, 4);
    if (attempt > 1) record({ stage: "seed-transaction-recovered", catalogIndex: w, attempts: attempt }, true);
    if ((w + 1) % 3 === 0) record({ stage: "seed-catalog", workbooks: w + 3 }, true);
  }
  const [size] = await f.query("RETURN { workbooks: count(SELECT id FROM workbook), sheets: count(SELECT id FROM sheet), rows: count(SELECT id FROM ent_perf_legacy) + count(SELECT id FROM ent_perf_modern) };");
  expect(size).toEqual({ workbooks: 20, sheets: 200, rows: rowsPerTable * 2 });
  const [v] = await f.query("SELECT VALUE version FROM ONLY schema_version:current;");
  expect(v).toBe(118);
  for (const table of tables) {
    const [info] = await f.query(`INFO FOR TABLE ${table};`) as [{ events: Record<string, string> | undefined; fields?: Record<string, string> }];
    const recordActivity = info.events?.record_activity;
    expect(recordActivity && isGeneratedWorkbookRecordActivity(table, recordActivity)).toBe(true);
    expect(recordActivity?.includes("record.write")).toBe(true);
    expect(recordActivity?.includes("workbook_entity_write_unbound")).toBe(false);
    record({ stage: "official-definition", table, activity: recordActivity, timestampFields: Object.keys(info.fields ?? {}).filter(k => k.endsWith("_at")) }, true);
  }
}
localTest("ordinary workspace row and activity receipt history reconciles over successive writes", async () => {
  expect(tiKv).toBe(true);
  expect(["standard", "prior-fixture"]).toContain(form);
  const f = await fixture();
  let normalFinish = false, stopped = false;
  let alarm: Record<string, unknown> | undefined;
  let sessions: Surreal[] = [];
  const totals = { requests: 0, plannedRows: 0, changedRows: 0, businessChanged: 0, sameContent: 0, activities: 0 };
  const rows = new Map<string, Row>();
  const known = new Map<string, Activity>();
  const byTarget = new Map<string, Map<string, Activity>>();
  const preserve = (ev: Activity) => {
    known.set(key(ev.id), ev);
    if (ev.target instanceof RecordId) {
      const t = key(ev.target);
      if (!byTarget.has(t)) byTarget.set(t, new Map());
      byTarget.get(t)!.set(key(ev.id), ev);
    }
  };
  async function diagnosticReadback() {
    try {
      const [actual, count] = await f.query("SELECT VALUE id FROM activity_event; RETURN count(SELECT id FROM activity_event);");
      const listed = actual as RecordId[];
      const readKeys = new Set(listed.map(key));
      const missing = [...known.keys()].filter(id => !readKeys.has(id));
      const extra = [...readKeys].filter(id => !known.has(id));
      record({ stage: "readback-count-diagnostic", enumerated: listed.length, aggregate: count,
        known: known.size, missing, extra });
      record({ stage: "readback-count-summary", enumerated: listed.length, aggregate: count,
        known: known.size, missing: missing.length, extra: extra.length }, true);
      if (listed.length !== known.size || count !== known.size || missing.length || extra.length) {
        markAlarm({ kind: "independent-count", enumerated: listed.length, aggregate: count, known: known.size,
          missing: missing.length, extra: extra.length });
      }
    } catch (error) {
      record({ stage: "readback-count-diagnostic-failed", category: category(error) }, true);
      markAlarm({ kind: "readback-count-diagnostic-failed", category: category(error) });
    }
  }
  function markAlarm(event: Record<string, unknown>) {
    if (!stopped) { stopped = true; alarm = event; record({ stage: "first-discrepancy", ...event }, true); }
  }
  async function refresh(label: string) {
    if (stopped) throw new Error("prior discrepancy");
    if (sessions.length) record({ stage: "session-close", label, ...ages(sessions) }, true);
    await Promise.allSettled(sessions.map(client => client.close()));
    sessions = await Promise.all([
      f.member("perf-owner", "admin"),
      ...Array.from({ length: 4 }, (_, i) => f.member(`perf-editor-${i}`, "participant")),
    ]);
    const range = ages(sessions);
    expect(range.issueSkewMs).toBeLessThanOrEqual(10_000);
    record({ stage: "session-refresh", label, ...range, nominalLifetimeMs: 1_800_000 }, true);
  }
  async function verify(table: string, indexes: number[], value: number, session: Surreal, actor: RecordId, ctx: Context, transactional: boolean, concurrent: boolean) {
    if (stopped) return false;
    const records = indexes.map(i => new RecordId(table, `row_${i}`));
    const targetKeys = new Set(records.map(key));
    const baseline = records.map(id => rows.get(key(id))!);
    if (baseline.some(row => !row)) {
      markAlarm({ context: ctx, kind: "missing-previous-confirmed-row" });
      return false;
    }
    const previousEvents = records.flatMap(id => [...(byTarget.get(key(id))?.values() ?? [])]);
    const previousEventMap = new Map(previousEvents.map(ev => [key(ev.id), ev]));
    const beganAt = new Date().toISOString();
    const ageAtStartMs = Date.now() - sessionIssues.get(session)!;
    let returned: Row[] = [], writeError: string | undefined;
    try {
      const result = await (transactional
        ? session.query(`BEGIN TRANSACTION; UPDATE ${table} SET value = $value WHERE id INSIDE $records RETURN AFTER; COMMIT TRANSACTION;`, { records, value })
        : session.query("UPDATE $row SET value = $value RETURN AFTER;", { row: records[0], value })).collect();
      returned = result.filter(Array.isArray).flat() as Row[];
    } catch (error) { writeError = category(error); }
    let resultRows: Row[] = [], resultEvents: Activity[] = [], aggregate: unknown, readError: string | undefined;
    try {
      const result = await f.query(`SELECT ${rowProjection} FROM ${table} WHERE id INSIDE $records ORDER BY id;
        SELECT ${activityProjection} FROM activity_event WHERE target INSIDE $records ORDER BY id;
        ${concurrent ? "" : "RETURN count(SELECT id FROM activity_event);"}`, { records });
      if (!Array.isArray(result[0]) || !Array.isArray(result[1])) readError = "unexpected-readback-shape";
      else {
        resultRows = result[0] as Row[]; resultEvents = result[1] as Activity[]; aggregate = result[2];
      }
    } catch (error) { readError = category(error); }
    const afterMap = new Map(resultRows.map(row => [key(row.id), row]));
    const afterEventMap = new Map(resultEvents.map(ev => [key(ev.id), ev]));
    const beforeMap = new Map(baseline.map(row => [key(row.id), row]));
    const changed = resultRows.filter(row => JSON.stringify(rowView(row)) !== JSON.stringify(rowView(beforeMap.get(key(row.id))!)));
    const businessChanged = resultRows.filter(row => row.value !== beforeMap.get(key(row.id))?.value);
    const sameContent = baseline.filter(row => row.value === value);
    const added = resultEvents.filter(ev => !previousEventMap.has(key(ev.id)));
    const oldUnchanged = previousEvents.every(ev => afterEventMap.has(key(ev.id))
      && JSON.stringify(activityView(ev)) === JSON.stringify(activityView(afterEventMap.get(key(ev.id))!)));
    const writeMatches = !writeError && returned.length === indexes.length
      && new Set(returned.map(row => key(row.id))).size === indexes.length
      && returned.every(row => targetKeys.has(key(row.id)) && row.value === value);
    const rowsMatch = !readError && resultRows.length === indexes.length && afterMap.size === indexes.length
      && records.every(id => afterMap.get(key(id))?.value === value)
      && returned.every(row => JSON.stringify(rowView(row)) === JSON.stringify(rowView(afterMap.get(key(row.id))!)));
    const changedKeys = new Set(changed.map(row => key(row.id)));
    const activitiesMatch = added.length === changed.length && added.every(ev => ev.actor instanceof RecordId && ev.actor.equals(actor)
      && ev.target instanceof RecordId && changedKeys.has(key(ev.target)) && ev.verb === "record.write" && ev.target_kind === "record"
      && added.filter(other => other.target instanceof RecordId && other.target.equals(ev.target)).length === 1);
    const expectedAggregate = known.size + added.length;
    const aggregateMatches = concurrent || aggregate === expectedAggregate;
    const valid = !writeError && !readError && oldUnchanged && writeMatches && rowsMatch && activitiesMatch && aggregateMatches;
    const step = { context: ctx, beganAt, ageAtStartMs, requested: indexes.length, value, actor: rawId(actor), writeError, readError,
      returned: returned.map(rowView), before: baseline.map(rowView), after: resultRows.map(rowView), changed: changed.map(rowView),
      businessChanged: businessChanged.length, sameContent: sameContent.length, added: added.map(activityView),
      oldUnchanged, writeMatches, rowsMatch, activitiesMatch, expectedAggregate: concurrent ? null : expectedAggregate, actualAggregate: aggregate ?? null, aggregateMatches, valid };
    record({ stage: "write-receipt", ...step, previousEvents: valid ? undefined : previousEvents.map(activityView), persistedEvents: valid ? undefined : resultEvents.map(activityView) });
    // Retain the witnessed activity IDs even on an aggregate-only error, for
    // an independent read-only enumeration of the very same database.
    if (!readError) for (const ev of added) preserve(ev);
    if (!valid) {
      markAlarm({ context: ctx, requested: indexes.length, returned: returned.length, changed: changed.length,
        activity: added.length, writeError, readError, oldUnchanged, writeMatches, rowsMatch, activitiesMatch, aggregateMatches });
      return false;
    }
    for (const row of resultRows) rows.set(key(row.id), row);
    totals.requests++; totals.plannedRows += indexes.length; totals.changedRows += changed.length;
    totals.businessChanged += businessChanged.length; totals.sameContent += sameContent.length; totals.activities += added.length;
    return true;
  }
  async function globalCheck(label: Record<string, unknown>) {
    const [count] = await f.query("RETURN count(SELECT id FROM activity_event);");
    record({ stage: "global-count", ...label, expected: known.size, observed: count }, true);
    if (count !== known.size) markAlarm({ ...label, kind: "global-count", expected: known.size, observed: count });
  }
  try {
    await seed(f);
    const [initial, aggregate] = await f.query(`SELECT ${activityProjection} FROM activity_event ORDER BY id; RETURN count(SELECT id FROM activity_event);`);
    for (const ev of initial as Activity[]) preserve(ev);
    record({ stage: "seed-baseline", expected: known.size, observed: aggregate, workbooks: 20, sheets: 200, rows: 1246 }, true);
    if (aggregate !== known.size) markAlarm({ kind: "seed-count", expected: known.size, observed: aggregate });
    for (const table of tables) {
      const [initialRows] = await f.query(`SELECT ${rowProjection} FROM ${table} ORDER BY id;`);
      expect(initialRows as Row[]).toHaveLength(rowsPerTable);
      for (const row of initialRows as Row[]) rows.set(key(row.id), row);
    }
    let ordinal = 0;
    serial: for (const [tableIndex, table] of tables.entries()) {
      for (const [actorIndex, actorRole] of ["owner", "member"].entries()) {
        if (stopped) break serial;
        await refresh(`${table}-${actorRole}`);
        const actor = actorIndex === 0 ? new RecordId("user", "owner") : new RecordId("user", "editor_0");
        const call = async (indexes: number[], value: number, stage: string, index: number, round?: number, batch = false) =>
          verify(table, indexes, value, sessions[actorIndex], actor, { table, role: actorRole, stage, index, round }, batch, false);
        const offset = ordinal++;
        for (let i = 0; i < 10; i++) if (!await call([i], i + 1, "warm-single", i)) break serial;
        for (let i = 0; i < 3; i++) if (!await call(Array.from({ length: 20 }, (_, n) => (i * 20 + n) % rowsPerTable),
          100 + i, "warm-batch", i, undefined, true)) break serial;
        for (let round = 0; round < 12; round++) {
          if (round === 4 || round === 8) await refresh(`${table}-${actorRole}-round-${round + 1}`);
          const cell = (round + offset) % 12;
          const modes = cell >= 6 ? ["batch", "single"] : ["single", "batch"];
          for (const mode of modes) {
            const count = mode === "single" ? 80 : 10;
            for (let i = 0; i < count; i++) {
              const ids = mode === "single" ? [(round * 80 + i) % rowsPerTable]
                : Array.from({ length: 20 }, (_, n) => ((round * 10 + i) * 20 + n) % rowsPerTable);
              const value = 1000 * (round + 1) + i + (mode === "batch" ? 500 : 0);
              if (!await call(ids, value, mode, i, round + 1, mode === "batch")) break serial;
            }
            record({ stage: "round-complete", table, role: actorRole, mode, round: round + 1, ...totals }, true);
          }
        }
      }
      if (stopped) break;
      await refresh(`${table}-editors`);
      for (let round = 0; round < 4; round++) {
        const outcomes = await Promise.allSettled(sessions.slice(1).map(async (session, lane) => {
          const actor = new RecordId("user", `editor_${lane}`);
          for (let i = 0; i < 40; i++) {
            if (stopped) return;
            if (!await verify(table, [lane * 32 + i % 32], 10000 + round * 100 + i, session, actor,
              { table, role: "member", stage: "concurrency", round: round + 1, index: i, lane }, false, true)) return;
          }
        }));
        if (outcomes.some(o => o.status === "rejected")) markAlarm({ table, tableIndex, kind: "concurrent-reader-failed", round: round + 1 });
        if (stopped) break serial;
        await globalCheck({ table, mode: "concurrent-round", round: round + 1 });
        if (stopped) break serial;
        record({ stage: "concurrency-round-complete", table, round: round + 1, ...totals }, true);
      }
    }
    if (stopped) {
      await diagnosticReadback();
      record({ stage: "stopped", ...totals, alarm, scope: f.scope }, true);
      expect(stopped).toBe(false);
    }
    await globalCheck({ mode: "final" });
    await diagnosticReadback();
    expect(stopped).toBe(false);
    expect(totals.plannedRows).toBe(15000);
    expect(totals.changedRows).toBe(totals.activities);
    expect(totals.changedRows).toBe(15000);
    normalFinish = true;
    record({ stage: "finished", ...totals }, true);
  } finally {
    if (!normalFinish) record({ stage: "retained", ...totals, scope: f.scope }, true);
    await f.close(!normalFinish);
  }
}, 10_800_000);
