import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { RecordId, Surreal, isRetryableConflict } from "surrealdb";
import { loadTemplateScripts, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { ENTITY_TABLE_MEMBER_PERMISSIONS, buildEntityTableMemberPermissions } from "@surreal-ck/shared/entity-table-permissions";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { isGeneratedWorkbookRecordActivity } from "../../../shared/src/workbook-record-activity";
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

type LocalFixture = Awaited<ReturnType<typeof fixture>>;
type Row = { id: RecordId; value: number; created_at?: unknown; updated_at?: unknown };
type EventRow = { id: RecordId; target?: RecordId; actor?: RecordId; verb: string; target_kind?: string; created_at?: unknown; workbook_binding_unresolved?: boolean };
type Operation = { session: Surreal; actor: RecordId; indexes: number[]; value: number; batch: boolean };
const tables = ["ent_receipt_legacy", "ent_receipt_modern"] as const;
const version = Number(process.env.LOCAL_WORKBOOK_RECEIPT_VERSION);
const evidencePath = process.env.LOCAL_WORKBOOK_RECEIPT_EVIDENCE;
const rowCount = 24;
const rawId = (id?: RecordId) => id instanceof RecordId ? [id.table.name, id.id] : null;
const key = (id: RecordId) => JSON.stringify(rawId(id));
const log = (event: Record<string, unknown>) => {
  if (!evidencePath) throw new Error("private evidence path required");
  const value = { utc: new Date().toISOString(), version, engine: tiKv ? "tikv" : "memory", ...event };
  appendFileSync(evidencePath, JSON.stringify(value) + "\n");
  if (event.stage !== "step-evidence") console.log("ORDINARY_ACTIVITY_RECEIPT", JSON.stringify(value));
};
function viewRow(row: Row) { return { id: rawId(row.id), value: row.value, created_at: String(row.created_at), updated_at: String(row.updated_at) }; }
function viewEvent(event: EventRow) {
  return { id: rawId(event.id), target: rawId(event.target), actor: rawId(event.actor), verb: event.verb,
    target_kind: event.target_kind, created_at: String(event.created_at), unresolved: event.workbook_binding_unresolved ?? null };
}
async function snapshot(f: LocalFixture, table: string) {
  const [rows, events] = await f.query(`SELECT id, value, created_at, updated_at FROM ${table} ORDER BY id;
    SELECT id, target, actor, verb, target_kind, created_at, workbook_binding_unresolved FROM activity_event ORDER BY id;`);
  return { rows: rows as Row[], events: events as EventRow[] };
}
function tableDDL(table: string, workbook: string, legacy: boolean) {
  const sheetKey = legacy ? "receipt_legacy" : "receipt_modern";
  const permissions = legacy ? ENTITY_TABLE_MEMBER_PERMISSIONS : buildEntityTableMemberPermissions(table);
  return `CREATE workbook:${workbook} SET name = 'Ordinary receipt fixture';
    DEFINE TABLE IF NOT EXISTS ${table} SCHEMALESS CHANGEFEED 7d ${permissions};
    DEFINE FIELD IF NOT EXISTS created_at ON TABLE ${table} TYPE datetime VALUE time::now() READONLY;
    DEFINE FIELD IF NOT EXISTS updated_at ON TABLE ${table} TYPE datetime VALUE time::now();
    DEFINE FIELD IF NOT EXISTS value ON TABLE ${table} TYPE int;
    ${formal118Event(table)}
    CREATE sheet:${sheetKey} SET workbook = workbook:${workbook}, table_name = '${table}', label = 'Ordinary receipt';
    BEGIN TRANSACTION;
    ${Array.from({ length: rowCount }, (_, i) => `CREATE ${table}:row_${i} SET value = 0;`).join("\n")}
    COMMIT TRANSACTION;`;
}
function classify(error: unknown) {
  return isRetryableConflict(error) ? "transaction-conflict" : error instanceof Error ? error.name : "unknown-failure";
}

localTest("ordinary row changes and activity receipts reconcile", async () => {
  expect([118, 119]).toContain(version);
  const f = await fixture();
  let complete = false;
  const met = { steps: 0, changed: 0, activities: 0 };
  try {
    for (const script of f.scripts.filter(s => s.version < 106)) await f.apply(script);
    await f.query(`CREATE user:owner CONTENT { subject: 'receipt-owner', email: 'receipt-owner@example.test', kind: 'human', is_admin: true };
      ${Array.from({ length: 4 }, (_, i) => `CREATE user:editor_${i} CONTENT { subject: 'receipt-editor-${i}', email: 'receipt-editor-${i}@example.test', kind: 'human', is_admin: false };`).join("\n")}
      ${tableDDL(tables[0], "receipt_legacy", true)}`);
    for (const script of f.scripts.filter(s => s.version >= 106 && s.version <= 118)) await f.apply(script);
    await f.query(tableDDL(tables[1], "receipt_modern", false));
    if (version === 119) await f.apply(f.scripts.find(s => s.version === 119)!);
    const [current] = await f.query("SELECT VALUE version FROM ONLY schema_version:current;");
    expect(current).toBe(version);
    for (const table of tables) {
      const [info] = await f.query(`INFO FOR TABLE ${table};`) as [{ events: Record<string, string> }];
      const event = info.events.record_activity;
      expect(isGeneratedWorkbookRecordActivity(table, event)).toBe(true);
      expect(event.includes(version === 118 ? "record.write" : "record.update")).toBe(true);
      expect(event.includes("workbook_entity_write_unbound")).toBe(version === 119);
      const before = await snapshot(f, table);
      expect(before.rows).toHaveLength(rowCount);
      log({ stage: "table-ready", table, officialEvent: event, rows: before.rows.length });
    }
    const owner = await f.member("receipt-owner", "admin");
    const editors = await Promise.all(Array.from({ length: 4 }, (_, i) => f.member(`receipt-editor-${i}`, "participant")));
    const ownerId = new RecordId("user", "owner");
    const editorIds = editors.map((_, i) => new RecordId("user", `editor_${i}`));
    async function verifyStep(table: string, label: string, operations: Operation[]) {
      const before = await snapshot(f, table);
      const expected = new Map<string, { value: number; actor: RecordId }>();
      for (const op of operations) for (const index of op.indexes) {
        const target = new RecordId(table, `row_${index}`);
        if (expected.has(key(target))) throw new Error("overlapping controlled operation");
        expected.set(key(target), { value: op.value, actor: op.actor });
      }
      const outcome = await Promise.allSettled(operations.map(async op => {
        const records = op.indexes.map(i => new RecordId(table, `row_${i}`));
        const result = await (op.batch
          ? op.session.query(`BEGIN TRANSACTION; UPDATE ${table} SET value = $value WHERE id INSIDE $records RETURN AFTER; COMMIT TRANSACTION;`, { records, value: op.value })
          : op.session.query("UPDATE $row SET value = $value RETURN AFTER;", { row: records[0], value: op.value })).collect();
        const returned = result.filter(Array.isArray).flat() as Row[];
        return returned.map(viewRow);
      }));
      // First action after the completed batch/group is a persisted readback.
      const after = await snapshot(f, table);
      const beforeRowMap = new Map(before.rows.map(row => [key(row.id), row]));
      const oldEventMap = new Map(before.events.map(ev => [key(ev.id), ev]));
      const afterEventMap = new Map(after.events.map(ev => [key(ev.id), ev]));
      const changed = after.rows.filter(row => beforeRowMap.get(key(row.id))?.value !== row.value);
      const added = after.events.filter(ev => !oldEventMap.has(key(ev.id)));
      const oldUnchanged = before.events.every(ev => afterEventMap.has(key(ev.id))
        && JSON.stringify(viewEvent(ev)) === JSON.stringify(viewEvent(afterEventMap.get(key(ev.id))!)));
      const changedKeys = new Set(changed.map(row => key(row.id)));
      const verb = version === 118 ? "record.write" : "record.update";
      const outcomes = outcome.map((r, i) => r.status === "fulfilled"
        ? { status: r.status, returned: r.value }
        : { status: r.status, category: classify(r.reason), operation: i });
      const sameBusinessWrite = before.rows.length === after.rows.length
        && changed.length === expected.size && changed.every(row => expected.get(key(row.id))?.value === row.value);
      const returnedMatch = outcome.every((r, i) => r.status === "fulfilled"
        && r.value.length === operations[i].indexes.length
        && r.value.every(x => x.value === operations[i].value)
        && new Set(r.value.map(x => JSON.stringify(x.id))).size === operations[i].indexes.length
        && operations[i].indexes.every(index => r.value.some(row => JSON.stringify(row.id) === key(new RecordId(table, `row_${index}`)))));
      const addedMatch = added.length === changed.length && added.every(ev => {
        if (!(ev.target instanceof RecordId) || !(ev.actor instanceof RecordId)) return false;
        const target = key(ev.target);
        return changedKeys.has(target) && expected.get(target)?.actor.equals(ev.actor)
          && ev.verb === verb && ev.target_kind === "record" && ev.workbook_binding_unresolved !== true
          && added.filter(other => other.target instanceof RecordId && other.target.equals(ev.target)).length === 1;
      });
      const passed = oldUnchanged && sameBusinessWrite && returnedMatch && addedMatch;
      log({ stage: "step-evidence", table, label, passed, expected: expected.size, returned: outcomes,
        before: before.rows.map(viewRow), after: after.rows.map(viewRow), changed: changed.map(viewRow), newEvents: added.map(viewEvent),
        beforeEvents: passed ? undefined : before.events.map(viewEvent), afterEvents: passed ? undefined : after.events.map(viewEvent),
        oldUnchanged, sameBusinessWrite, returnedMatch, addedMatch });
      log({ stage: "step", table, label, expected: expected.size, changed: changed.length, activity: added.length,
        failures: outcome.filter(x => x.status === "rejected").length, oldUnchanged, sameBusinessWrite, returnedMatch, addedMatch, passed });
      // Never continue writes after a discrepancy. Keep the complete synthetic
      // before/after evidence, and retain the TiKV namespace for private review.
      expect(passed).toBe(true);
      met.steps++; met.changed += changed.length; met.activities += added.length;
    }
    const indexes = Array.from({ length: 20 }, (_, i) => i);
    for (const table of tables) {
      await verifyStep(table, "owner-single", [{ session: owner, actor: ownerId, indexes: [0], value: 1, batch: false }]);
      await verifyStep(table, "owner-batch-20", [{ session: owner, actor: ownerId, indexes, value: 2, batch: true }]);
      await verifyStep(table, "member-single", [{ session: editors[0], actor: editorIds[0], indexes: [0], value: 3, batch: false }]);
      await verifyStep(table, "member-batch-20", [{ session: editors[1], actor: editorIds[1], indexes, value: 4, batch: true }]);
      for (let round = 0; round < 4; round++) {
        await verifyStep(table, `four-editors-${round + 1}`, editors.map((session, lane) => ({
          session, actor: editorIds[lane], indexes: [lane * 6 + round], value: 10 + round, batch: false,
        })));
      }
    }
    complete = true;
    log({ stage: "finished", ...met });
  } finally {
    if (!complete) log({ stage: "stopped", ...met, namespaceRetained: tiKv });
    await f.close(!complete);
  }
}, 180_000);
