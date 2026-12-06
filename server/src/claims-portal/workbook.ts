import { RecordId } from "surrealdb";
import { gridColumnToStoredDef } from "@surreal-ck/shared/field-schema";
import { LEDGER_COLUMN_DEFS, ROSTER_COLUMN_DEFS } from "@surreal-ck/shared/workbook-system-specs";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { systemWorkbookSessions } from "../db/system-workbook-session";
import type { RosterQuery } from "../meeting/roster-gateway";

const workbook = new RecordId("workbook", "claims_reconciliation");
const presets = [
  { table: "creditor_roster", label: "债权人名册", columns: ROSTER_COLUMN_DEFS },
  { table: "enterprise_ledger", label: "企业账面", columns: LEDGER_COLUMN_DEFS },
] as const;

export async function ensureClaimsWorkbook(caller: RosterQuery, database: string, getSystemSession = systemWorkbookSessions.session) {
  return retryAtomicConflict(async () => {
    const [existing] = await caller.query(
      "SELECT id, workbook, table_name FROM sheet WHERE table_name IN $tables;",
      { tables: presets.map(({ table }) => table) },
    ) as [{ id: RecordId; workbook: RecordId; table_name: string }[]];
    const [roster, ledger] = presets.map(({ table }) => existing.find((sheet) => sheet.table_name === table));
    const target = roster?.workbook ?? ledger?.workbook ?? workbook;
    const rosterId = roster?.id ?? new RecordId("sheet", "claims_creditor_roster");
    const ledgerId = ledger?.id ?? new RecordId("sheet", "claims_enterprise_ledger");
    if (!roster || !ledger) {
      const result = await caller.query("RETURN record::exists($target);", { target });
      const provisionWorkbook = !roster && !ledger && Array.isArray(result) && result[0] !== true;
      const writes = [provisionWorkbook ? "CREATE $target CONTENT { name: '债权对账', last_opened_sheet: $rosterId };" : ""];
      const bindings: Record<string, unknown> = { target, rosterId };
      [roster, ledger].forEach((sheet, index) => {
        if (sheet) return;
        const spec = presets[index]!;
        bindings[`id${index}`] = index === 0 ? rosterId : ledgerId;
        bindings[`sheet${index}`] = { workbook: target, label: spec.label, table_name: spec.table, column_defs: spec.columns.map(gridColumnToStoredDef) };
        writes.push(`CREATE $id${index} CONTENT $sheet${index};`);
      });
      await getSystemSession(database).query(`BEGIN TRANSACTION;\n${writes.join("\n")}\nCOMMIT TRANSACTION;`, bindings);
    }
    return { workbookId: String(target), rosterSheetId: String(rosterId), ledgerSheetId: String(ledgerId) };
  });
}
