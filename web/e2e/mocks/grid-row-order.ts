import { CallTerminatedError, RecordId, StringRecordId } from "surrealdb";
import type { LiveMessage, LiveTableOptions, SurrealConn } from "../../src/lib/surreal";

type GridFixtureConn = Pick<SurrealConn, "status" | "subscribe" | "query" | "updateRecord" | "createRecord"> & {
  liveTable(table: string, handler: (message: LiveMessage) => void, options?: LiveTableOptions): Promise<() => void>;
};

export let gridRowOrderConn: GridFixtureConn | undefined;

// SDK 用 StringRecordId 写入或绑定，实际记录读取为 RecordId；在实库中二者按值匹配。
function sameBoundValue(current: unknown, expected: unknown) {
  const isRef = (item: unknown) => item instanceof RecordId || item instanceof StringRecordId;
  return isRef(current) && isRef(expected) ? String(current) === String(expected) : current === expected;
}

export function mockGridRowOrderConnection() {
  const options = new URLSearchParams(location.search);
  const count = options.has("virtual-rows") ? 500 : 5;
  let failCandidateSearch = options.has("candidate-retry");
  const linked = options.has("reference-rows");
  const tableName = options.has("history") ? "enterprise_ledger" : "ent_rows";
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${tableName}:r${i + 1}`, row_key: `第 ${i + 1} 行`, rank: i + 1,
    ...(linked ? { related: new RecordId("ent_sample", "one") } : {}),
  }));
  let onLive: ((message: LiveMessage) => void) | undefined;
  let status: SurrealConn["status"] = "connected";
  const events = new EventTarget();
  let delayedCreate: (() => void) | undefined;
  const liveOptions = new Set<LiveTableOptions>();
  type LiveEmitterWindow = typeof globalThis & {
    __gridRowOrderLive?: (id: string, patch: Record<string, unknown>) => void;
    __gridRowOrderReconnect?: (next: "connected" | "reconnecting") => void;
    __gridRowOrderSavePending?: () => boolean;
    __gridRowOrderReleaseSave?: () => void;
  };
  (globalThis as LiveEmitterWindow).__gridRowOrderSavePending = () => delayedCreate !== undefined;
  (globalThis as LiveEmitterWindow).__gridRowOrderReleaseSave = () => {
    delayedCreate?.();
    delayedCreate = undefined;
  };
  (globalThis as LiveEmitterWindow).__gridRowOrderReconnect = (next) => {
    status = next;
    events.dispatchEvent(new Event(next));
    for (const opts of liveOptions) {
      if (next === "connected") opts.onSubscribed?.(true);
      else opts.onPaused?.();
    }
  };
  (globalThis as LiveEmitterWindow).__gridRowOrderLive = (id, patch) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) throw new Error(`Unknown row: ${id}`);
    Object.assign(row, patch);
    if (status === "connected") onLive?.({ action: "UPDATE", value: { ...row } });
  };
  gridRowOrderConn = {
    get status() { return status; },
    subscribe: (event, listener) => {
      events.addEventListener(event, listener);
      return () => events.removeEventListener(event, listener);
    },
    query: (async (sql, bindings) => {
      if (status !== "connected") throw new CallTerminatedError();
      if (/^UPDATE ONLY \$record SET/i.test(sql)) {
        const row = rows.find((candidate) => candidate.id === String(bindings?.record));
        if (!row) throw new Error(`Unknown row: ${String(bindings?.record)}`);
        for (const match of sql.matchAll(/([a-z][a-z0-9_]*)\s*=\s*\$e(\d+)/gi)) {
          const [, key, bindingIndex] = match;
          const current = row[key as keyof typeof row];
          const expected = bindings?.[`e${bindingIndex}`];
          if (!sameBoundValue(current, expected)) return undefined;
        }
        const setSql = sql.split(/\sWHERE\s/i)[0]?.split(/\sRETURN\s/i)[0] ?? sql;
        const patch: Record<string, unknown> = {};
        for (const match of setSql.matchAll(/([a-z][a-z0-9_]*)\s*=\s*\$v(\d+)/gi)) {
          const [, key, bindingIndex] = match;
          patch[key] = bindings?.[`v${bindingIndex}`];
        }
        Object.assign(row, patch);
        onLive?.({ action: "UPDATE", value: { ...row } });
        return { ...row };
      }
      if (sql.includes("FROM sheet")) return [{
        id: "sheet:rows", label: "测试行序", table_name: tableName, column_defs: [
          { key: "row_key", label: "行标识", field_type: "text", required: true },
          { key: "rank", label: "排序值", field_type: "number" },
          ...(linked ? [{ key: "related", label: "关联", field_type: "reference", reference_table: "ent_sample" }] : []),
        ],
      }];
      if (sql.includes("FROM activity_event WHERE target = $target")) {
        const history = [
          { id: "activity_event:2", actor: "user:a", actor_name: "张三", change_kind: "update", change_source: "bulk",
            created_at: "2026-12-24T03:00:00Z", changes: [{ field: "rank", before: 1, after: 9 }] },
          { id: "activity_event:1", actor: "user:a", actor_name: "张三", change_kind: "create", change_source: "import:b1",
            created_at: "2026-12-24T02:00:00Z" },
        ];
        return String(bindings?.target) === "enterprise_ledger:r1" ? history : [];
      }
      if (sql.includes("FROM $wb")) return [{ name: "行序回归" }];
      if (sql.includes("FROM workspace_write_state")) return [{ key: "current", hosted: false }];
      if (sql.includes("SELECT is_admin, disabled_at FROM user WHERE id = fn::current_user()")) return [{ is_admin: true }];
      if (linked && bindings?.tb === "ent_sample") {
        if (failCandidateSearch && !bindings.ids) {
          failCandidateSearch = false;
          throw new Error("Candidate search unavailable");
        }
        const choices = [
          { id: "ent_sample:one", name: "合成关联甲" },
          { id: "ent_sample:two", name: "合成关联乙" },
        ];
        const ids = Array.isArray(bindings.ids) ? new Set(bindings.ids.map(String)) : null;
        return choices.filter((item) => (!ids || ids.has(item.id))
          && (!bindings.q || item.name.includes(String(bindings.q))));
      }
      if (sql.includes("FROM type::table")) {
        return [...rows].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id)).map((row) => ({ ...row }));
      }
      return [];
    }) as SurrealConn["query"],
    async liveTable(table, handler, options) {
      if (table === tableName) onLive = handler;
      if (options) liveOptions.add(options);
      options?.onSubscribed?.(false);
      return () => { if (options) liveOptions.delete(options); };
    },
    createRecord: (async (table, data, key) => {
      if (status !== "connected") throw new CallTerminatedError();
      const row = {
        id: table + ":" + (key ?? "fixture_added"),
        row_key: String(data.row_key), rank: Number(data.rank ?? 0),
      };
      rows.push(row);
      if (new URLSearchParams(location.search).has("hold-save")) {
        await new Promise<void>((resolve) => { delayedCreate = resolve; });
      }
      return { ...row };
    }) as SurrealConn["createRecord"],
    updateRecord: (async (id, patch) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) throw new Error(`Unknown row: ${id}`);
      Object.assign(row, patch);
      onLive?.({ action: "UPDATE", value: { ...row } });
      return { ...row };
    }) as SurrealConn["updateRecord"],
  };
}
