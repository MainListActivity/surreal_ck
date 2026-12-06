import { openDataTableRuntime } from "./data-table-runtime";
import type { SurrealConn } from "./surreal";

export function openImportBatchFixtureTable(conn: SurrealConn, workbookId: string, dataTableId: string) {
  return openDataTableRuntime({
    conn, workbookId, dataTableId,
    query: { filters: [], filterMode: "and", sorts: [], hiddenFields: [], groupBy: null },
  });
}
