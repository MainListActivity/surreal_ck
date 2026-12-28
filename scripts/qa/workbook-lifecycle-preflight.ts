import { isSafeSheetTableName } from "../../shared/src/resource-quota";
import { isGeneratedWorkbookRecordActivity } from "../../shared/src/workbook-record-activity";

const namedEntity = /^(?:ent_[a-z0-9_]+|mtg_arch_[a-f0-9]{16})$/u;
const fixedTables = new Set(["creditor_roster", "enterprise_ledger"]);

/** Aggregate metadata using an already-authorized read-only query connection.
 * No connection, credential, data-row, or schema mutation is performed here.
 */
export async function countWorkbookLifecyclePreflight(
  query: (sql: string) => Promise<unknown[]>,
) {
  const basicResults = await query(await Bun.file(new URL("./workbook-lifecycle-preflight.surql", import.meta.url)).text());
  const summary = basicResults.at(-1);
  if (!summary || typeof summary !== "object" || !("schema_version" in summary) || summary.schema_version !== 118) {
    throw new Error("workbook preflight requires schema 118");
  }
  const [info] = await query("INFO FOR DB;") as [{ tables: Record<string, string> }];
  const [registrations] = await query("SELECT VALUE table_name FROM sheet;") as [string[]];
  const registered = new Set(registrations.filter(isSafeSheetTableName));
  const actual = Object.keys(info.tables);
  const safeActual = actual.filter(isSafeSheetTableName).sort();
  const unsafeRegistered = new Set(registrations.filter(name => !isSafeSheetTableName(name))).size;
  const candidates = safeActual.filter(name => !fixedTables.has(name));
  let namedUnregistered = 0, legacyUnregistered = 0, customDynamic = 0;
  for (let offset = 0; offset < candidates.length; offset += 25) {
    const batch = candidates.slice(offset, offset + 25);
    // Only the verified identifier whitelist is permitted here, quoted in
    // the same read-only metadata statement for every actual table.
    const infos = await query(batch.map(name => `INFO FOR TABLE \`${name}\`;`).join("\n")) as Array<{ events: Record<string, string> }>;
    if (infos.length !== batch.length) throw new Error("workbook preflight metadata response mismatch");
    for (let i = 0; i < batch.length; i++) {
      const name = batch[i], event = infos[i].events.record_activity;
      const generated = event !== undefined && isGeneratedWorkbookRecordActivity(name, event);
      if (!registered.has(name)) {
        if (namedEntity.test(name)) namedUnregistered++;
        else if (generated) legacyUnregistered++;
      }
      if ((registered.has(name) || namedEntity.test(name) || generated) && event !== undefined && !generated) customDynamic++;
    }
  }
  return { ...summary, unsafeRegistered, namedUnregistered, legacyUnregistered, customDynamic };
}
