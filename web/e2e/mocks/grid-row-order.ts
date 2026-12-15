import type { LiveMessage, LiveTableOptions, SurrealConn } from "../../src/lib/surreal";

type GridFixtureConn = Pick<SurrealConn, "status" | "subscribe" | "query" | "updateRecord"> & {
  liveTable(table: string, handler: (message: LiveMessage) => void, options?: LiveTableOptions): Promise<() => void>;
};

export let gridRowOrderConn: GridFixtureConn | undefined;

export function mockGridRowOrderConnection() {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    id: `ent_rows:r${i + 1}`, row_key: `第 ${i + 1} 行`, rank: i + 1,
  }));
  let onLive: ((message: LiveMessage) => void) | undefined;
  gridRowOrderConn = {
    status: "connected",
    subscribe: () => () => {},
    query: (async (sql) => {
      if (sql.includes("FROM sheet")) return [{
        id: "sheet:rows", label: "测试行序", table_name: "ent_rows", column_defs: [
          { key: "row_key", label: "行标识", field_type: "text" },
          { key: "rank", label: "排序值", field_type: "number" },
        ],
      }];
      if (sql.includes("FROM $wb")) return [{ name: "行序回归" }];
      if (sql.includes("FROM workspace_write_state")) return [{ hosted: false }];
      if (sql.includes("FROM type::table")) {
        return [...rows].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id)).map((row) => ({ ...row }));
      }
      return [];
    }) as SurrealConn["query"],
    async liveTable(table, handler, options) {
      if (table === "ent_rows") onLive = handler;
      options?.onSubscribed?.(false);
      return () => {};
    },
    updateRecord: (async (id, patch) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) throw new Error(`Unknown row: ${id}`);
      Object.assign(row, patch);
      onLive?.({ action: "UPDATE", value: { ...row } });
      return { ...row };
    }) as SurrealConn["updateRecord"],
  };
}
