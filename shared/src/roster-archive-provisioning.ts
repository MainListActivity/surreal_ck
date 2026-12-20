import { StringRecordId } from "surrealdb";
import type { GridColumnDef } from "./dto";
import { buildEntityTableMemberPermissions } from "./entity-table-permissions";
import { buildSurrealFieldSchema, gridColumnToStoredDef } from "./field-schema";
import { buildRecordQuotaGuardSurql } from "./resource-quota";
import type { ArchiveKind } from "./workbook-system-specs";

function randomHexKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function buildCreateArchiveSheetsTransaction(
  workbookId: string,
  specs: readonly { kind: ArchiveKind; label: string; columns: GridColumnDef[] }[],
  options: { legacyRecordQuota?: boolean; generateKey?: () => string } = {},
): {
  sql: string;
  ddl: string;
  createSheets: string;
  bindings: Record<string, unknown>;
  createdIds: Partial<Record<ArchiveKind, string>>;
} {
  const generateKey = options.generateKey ?? randomHexKey;
  const created = specs.map((spec, index) => {
    const sheetKey = generateKey();
    const sheetId = `sheet:arch_${sheetKey}`;
    const tableName = `mtg_arch_${sheetKey}`;
    return { ...spec, index, sheetId, tableName };
  });

  const statements = created.map((item) => {
    const fieldDdl = item.columns
      .map((column) => {
        const schema = buildSurrealFieldSchema(column, item.columns);
        return `DEFINE FIELD IF NOT EXISTS ${schema.fieldName} ON TABLE ${item.tableName} ${schema.definition};`;
      })
      .join("\n");
    const quotaGuard = options.legacyRecordQuota === false
      ? ""
      : buildRecordQuotaGuardSurql({ tableName: item.tableName, sheetId: new StringRecordId(item.sheetId) });
    return `DEFINE TABLE IF NOT EXISTS ${item.tableName} SCHEMALESS CHANGEFEED 7d
  ${buildEntityTableMemberPermissions(item.tableName)};
DEFINE FIELD IF NOT EXISTS created_at ON TABLE ${item.tableName} TYPE datetime VALUE time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE ${item.tableName} TYPE datetime VALUE time::now();
${fieldDdl}
${quotaGuard}
DEFINE EVENT OVERWRITE record_activity ON TABLE ${item.tableName} WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE" THEN { LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" }; LET $rec = IF $event = "DELETE" { $before } ELSE { $after }; CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id }; };`;
  });

  const sheetStatements = created.map(({ index }) => `CREATE $sheetId${index} CONTENT { workbook: $workbook, label: $label${index}, table_name: $tableName${index}, column_defs: $columnDefs${index} };`);
  const transaction = (items: string[]) => `BEGIN TRANSACTION;\n${items.join("\n")}\nCOMMIT TRANSACTION;`;

  const bindings: Record<string, unknown> = {
    workbook: new StringRecordId(workbookId),
  };
  const createdIds: Partial<Record<ArchiveKind, string>> = {};
  for (const item of created) {
    bindings[`sheetId${item.index}`] = new StringRecordId(item.sheetId);
    bindings[`label${item.index}`] = item.label;
    bindings[`tableName${item.index}`] = item.tableName;
    bindings[`columnDefs${item.index}`] = item.columns.map(gridColumnToStoredDef);
    createdIds[item.kind] = item.sheetId;
  }

  return {
    sql: transaction([...statements, ...sheetStatements]),
    ddl: transaction(statements),
    createSheets: transaction(sheetStatements),
    bindings,
    createdIds,
  };
}
