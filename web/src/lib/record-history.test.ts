import { localTimestamp } from "./local-time";
import { expect, test } from "bun:test";
import { editorEn } from "./i18n/editor.en";
import { editorZh } from "./i18n/editor.zh";
import { buildRecordHistoryCsv, loadFullRecordHistory, type RecordHistoryEntry } from "./record-history";

const entry = (patch: Partial<RecordHistoryEntry> = {}): RecordHistoryEntry => ({
  id: "activity_event:1", at: "2026-12-24T00:00:00.000Z", actor: "张三", hasActor: true, kind: "update", source: "bulk", batch: null,
  changes: [{ field: "principal", before: 1, after: 2 }], ...patch,
});

test("历史 CSV 每个改动列一行，中英文列名与空值清楚，并阻止公式注入", () => {
  const labels = new Map([["principal", "本金"]]);
  const zh = buildRecordHistoryCsv("enterprise_ledger:a", [entry(), entry({ kind: "create", source: "import", batch: "b1", changes: [], actor: null, hasActor: false })],
    labels, editorZh.history);
  expect(zh).toContain(localTimestamp(entry().at) + ",张三,enterprise_ledger:a,修改了这条记录,批量更改,,本金,1,2");
  expect(zh).toContain("系统,enterprise_ledger:a,新增了这条记录,导入,b1,,,");
  const en = buildRecordHistoryCsv("enterprise_ledger:a", [entry({ changes: [{ field: "voting_weight", after: "=1+1" }] })], labels, editorEn.history);
  expect(en).toContain("Voting weight,(empty),'=1+1");
});

test("完整导出逐页读取并去重", async () => {
  const starts: unknown[] = [];
  const conn = { query: (async (_sql: string, bindings?: Record<string, unknown>) => {
    starts.push(bindings?.start);
    const start = Number(bindings?.start);
    return Array.from({ length: start ? 2 : 500 }, (_, i) => ({ id: `activity_event:${start ? 499 + i : i}`, change_kind: "update", created_at: new Date(0) }));
  }) as never };
  expect(await loadFullRecordHistory(conn, "enterprise_ledger:a")).toHaveLength(501);
  expect(starts).toEqual([0, 500]);
});
