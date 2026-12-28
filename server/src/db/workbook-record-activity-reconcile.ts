import { escapeIdent, RecordId } from "surrealdb";
import { z } from "zod";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { isSafeSheetTableName } from "@surreal-ck/shared/resource-quota";
import {
  buildWorkbookRecordActivity,
  classifyGeneratedWorkbookRecordActivity,
  classifyWorkbookActivityDefinition,
  type WorkbookActivityDefinition,
} from "@surreal-ck/shared/workbook-record-activity";
import { splitMigrationRetryUnits } from "./migration-sql-retry";

type Readable = { query(sql: string, params?: Record<string, unknown>): Promise<unknown> };
type OfficialEvent = { table: string; event: "record_activity" | "workbook_activity"; legacy: string; current: string; currentSerialized?: string };
const fixed = [
  { table: "workbook", event: "workbook_activity" },
  { table: "creditor_roster", event: "record_activity" },
  { table: "enterprise_ledger", event: "record_activity" },
] as const;
const fixedTables = new Set<string>(fixed.map(item => item.table));
const entityName = /^(?:ent_[a-z0-9_]+|mtg_arch_[a-f0-9]{16})$/u;
const dbInfo = z.tuple([z.object({ tables: z.record(z.string(), z.string()) })]);
const bindings = z.tuple([z.array(z.object({ table_name: z.string(), owner: z.custom<RecordId>(value => value instanceof RecordId).nullish() }))]);
const eventInfos = z.array(z.object({ events: z.record(z.string(), z.string()) }));
const stateResult = z.tuple([z.number().int().min(119), z.boolean()]);
export type ReconcileRow = {
  table: string; event: OfficialEvent["event"]; definition: WorkbookActivityDefinition;
  bound: boolean; eligible: boolean;
};
type InternalRow = ReconcileRow & { old?: string; replacement?: string; owner?: RecordId };
export type ReconcileReport = {
  version: number; guardEnabled: boolean; rows: ReconcileRow[];
  missingPhysical: number; unsafeRegistrations: number;
  updated: number;
};

function eventFromScript(sql: string, table: string, event: string): string {
  const start = new RegExp(`^DEFINE EVENT OVERWRITE ${event} ON TABLE ${table}\\b`, "mu");
  const candidates = splitMigrationRetryUnits(sql).flatMap(stmt => {
    const match = start.exec(stmt);
    if (!match) return [];
    // Only one standalone DDL statement is an eligible replacement. Never
    // copy a whole migration, transaction, function, field or other event.
    const ddl = stmt.slice(match.index).trim();
    if (splitMigrationRetryUnits(ddl).length !== 1) throw new Error("unexpected official event statement");
    return [ddl];
  });
  if (candidates.length !== 1) throw new Error("official event definition unavailable");
  return candidates[0];
}

export async function officialFixedActivityEvents(): Promise<OfficialEvent[]> {
  const scripts = await loadTemplateScripts();
  const legacy = scripts.find(script => script.version === 115);
  const current = scripts.find(script => script.version === 119);
  if (!legacy || !current) throw new Error("official activity versions unavailable");
  return fixed.map(item => {
    const currentSql = eventFromScript(current.sql, item.table, item.event);
    // INFO FOR TABLE serializes the exact 119 workbook predicate without
    // the redundant outer parentheses of its UPDATE AND clause. Recognize
    // this one observed, precedence-preserving official variant, not an
    // arbitrary simplification of an unknown event.
    const workbookClause = `OR ($event = "UPDATE" AND (
    $before.name != $after.name OR ($before.lifecycle ?? "active") != ($after.lifecycle ?? "active")
  ))`;
    const currentSerialized = item.table === "workbook" && currentSql.includes(workbookClause)
      ? currentSql.replace(workbookClause, `OR $event = "UPDATE" AND (
    $before.name != $after.name OR ($before.lifecycle ?? "active") != ($after.lifecycle ?? "active")
  )`) : undefined;
    return { ...item, legacy: eventFromScript(legacy.sql, item.table, item.event), current: currentSql, currentSerialized };
  });
}

function classifyFixed(definition: string | undefined, official: OfficialEvent): WorkbookActivityDefinition {
  const kind = classifyWorkbookActivityDefinition(definition, official.legacy, official.current);
  if (kind !== "custom" || !official.currentSerialized) return kind;
  return classifyWorkbookActivityDefinition(definition, official.legacy, official.currentSerialized);
}

async function readState(db: Readable) {
  const [version, guardEnabled] = stateResult.parse(await db.query(
    "SELECT VALUE version FROM ONLY schema_version:current; RETURN fn::workbook_entity_guard_enabled();",
  ));
  return { version, guardEnabled };
}

async function scan(db: Readable, official: readonly OfficialEvent[]) {
  const state = await readState(db);
  const [{ tables }] = dbInfo.parse(await db.query("INFO FOR DB;"));
  const [registered] = bindings.parse(await db.query(`SELECT table_name,
    (SELECT VALUE id FROM ONLY $parent.workbook) AS owner FROM sheet;`));
  const physical = Object.keys(tables);
  const safe = new Set(physical.filter(isSafeSheetTableName));
  const unsafeRegistrations = new Set(registered.filter(r => !isSafeSheetTableName(r.table_name)).map(r => r.table_name)).size;
  const unique = new Map<string, Array<RecordId | null | undefined>>();
  for (const item of registered) {
    const list = unique.get(item.table_name) ?? [];
    list.push(item.owner); unique.set(item.table_name, list);
  }
  const missingPhysical = [...unique.keys()].filter(name => !safe.has(name) && isSafeSheetTableName(name)).length;
  const ownerOf = (name: string) => unique.get(name)?.length === 1 ? unique.get(name)?.[0] ?? undefined : undefined;
  const isBound = (name: string) => ownerOf(name) !== undefined;
  const fixedByTable = new Map(official.map(item => [item.table, item]));
  const rows: InternalRow[] = [];
  // Include known generated and registered legacy tables, even if currently
  // unbound. Their unresolved ownership is reported, never inferred or fixed.
  const names = [...safe].sort();
  for (let offset = 0; offset < names.length; offset += 25) {
    const batch = names.slice(offset, offset + 25);
    const infos = eventInfos.parse(await db.query(batch.map(name => `INFO FOR TABLE ${escapeIdent(name)};`).join("\n")));
    if (infos.length !== batch.length) throw new Error("event catalog response mismatch");
    for (let i = 0; i < batch.length; i++) {
      const table = batch[i]!;
      const knownFixed = fixedByTable.get(table);
      if (knownFixed) {
        const old = infos[i]!.events[knownFixed.event];
        const definition = classifyFixed(old, knownFixed);
        rows.push({ table, event: knownFixed.event, bound: isBound(table), definition, eligible: definition === "legacy",
          old, replacement: knownFixed.current });
        continue;
      }
      const old = infos[i]!.events.record_activity;
      const definition = classifyGeneratedWorkbookRecordActivity(table, old);
      if (!(unique.has(table) || entityName.test(table) || definition === "legacy" || definition === "current")) continue;
      const bound = isBound(table);
      rows.push({ table, event: "record_activity", bound, definition, eligible: definition === "legacy" && bound,
        old, replacement: buildWorkbookRecordActivity(table), owner: ownerOf(table) });
    }
  }
  for (const item of official) {
    if (!safe.has(item.table)) rows.push({ table: item.table, event: item.event, bound: false, definition: "missing", eligible: false });
  }
  for (const table of unique.keys()) {
    if (isSafeSheetTableName(table) && !safe.has(table) && !fixedTables.has(table)) {
      rows.push({ table, event: "record_activity", bound: false, definition: "missing", eligible: false });
    }
  }
  return { ...state, rows, missingPhysical, unsafeRegistrations };
}

/** Explicit maintenance action; default invocation only reads metadata.
 * It never runs a migration or changes guard/function/field/permissions. */
export async function reconcileWorkbookRecordActivity(
  db: Readable,
  options: { apply?: boolean; official?: readonly OfficialEvent[] } = {},
): Promise<ReconcileReport> {
  const official = options.official ?? await officialFixedActivityEvents();
  const state = await scan(db, official);
  let updated = 0;
  if (options.apply) {
    for (const row of state.rows) {
      if (!row.eligible || !row.old || !row.replacement) continue;
      const table = escapeIdent(row.table);
      // Recheck exact observed metadata, link identity (for dynamic tables),
      // schema version and guard under the same DDL transaction. A changed
      // definition or owner is never overwritten. No retry on unknown result.
      const bindingPrecondition = fixedTables.has(row.table) ? "" : `
        LET $owners = SELECT VALUE (SELECT VALUE id FROM ONLY $parent.workbook)
          FROM sheet WHERE table_name = $table;
        IF array::len($owners) != 1 OR $owners[0] = NONE OR $owners[0] != $owner { THROW "activity binding changed"; };`;
      await db.query(`BEGIN TRANSACTION;
        IF (SELECT VALUE version FROM ONLY schema_version:current) != $version
          OR fn::workbook_entity_guard_enabled() != $guard {
          THROW "activity schema state changed";
        };
        ${bindingPrecondition}
        LET $existing = (INFO FOR TABLE ${table}).events.${row.event};
        IF $existing = NONE OR $existing != $expected { THROW "activity definition changed"; };
        ${row.replacement}
        COMMIT TRANSACTION;`, { version: state.version, guard: state.guardEnabled, table: row.table, expected: row.old, owner: row.owner ?? null });
      const [info] = eventInfos.parse(await db.query(`INFO FOR TABLE ${table};`));
      const actual = info!.events[row.event];
      const fixedDefinition = official.find(item => item.table === row.table);
      const verified = fixedDefinition
        ? classifyFixed(actual, fixedDefinition)
        : classifyGeneratedWorkbookRecordActivity(row.table, actual);
      if (verified !== "current") throw new Error("activity definition readback not current");
      updated++;
    }
  }
  const end = await readState(db);
  if (end.version !== state.version || end.guardEnabled !== state.guardEnabled) throw new Error("activity schema state changed");
  return { version: state.version, guardEnabled: state.guardEnabled, missingPhysical: state.missingPhysical,
    unsafeRegistrations: state.unsafeRegistrations, updated,
    rows: state.rows.map(({ table, event, bound, eligible, definition }) => ({ table, event, bound, eligible, definition })) };
}
