import { expect, test } from "bun:test";
import { badgeLabel, previewVersions, watchReferenceTables } from "./reference-updates";
import type { LiveMessage, LiveTableOptions, SurrealConn } from "./surreal";

test("徽章各阶段均不暴露记录标识，使用已选中的展示名称", () => {
  const messages = { loadingReference: "加载中", deletedReferenceLabel: "已删除", unnamedReference: "未命名" };
  const item = { id: "company:a", table: "company", primaryLabel: "海棠书社", preview: [] };
  expect(badgeLabel(undefined, messages)).toBe("加载中");
  expect(badgeLabel(item, messages)).toBe("海棠书社");
  expect(badgeLabel({ ...item, primaryLabel: item.id }, messages)).toBe("未命名");
  expect(badgeLabel({ ...item, missing: true }, messages)).toBe("已删除");
});

test("选中或收到 LIVE 后淘汰旧批次中的对应项，其他引用仍可写回", () => {
  const versions = previewVersions();
  const before = versions.snapshot(["company:a", "company:b"]);
  versions.bump("company:a");
  expect(before("company:a")).toBe(false);
  expect(before("company:b")).toBe(true);
  const current = versions.snapshot(["company:a"]);
  expect(current("company:a")).toBe(true);
  versions.bump("company:a");
  expect(current("company:a")).toBe(false);
});

test("同表只订阅一次，新增、更新、删除和重连均触发刷新，卸载后忽略迟到事件", () => {
  const subscriptions: { table: string; notify: (value: LiveMessage) => void; options: LiveTableOptions }[] = [];
  const conn = {
    async liveTable(table: string, notify: (value: LiveMessage) => void, options: LiveTableOptions) {
      subscriptions.push({ table, notify, options });
      return () => {};
    },
  } as unknown as SurrealConn;
  const refreshed: string[] = [];
  const stop = watchReferenceTables(conn, ["company", "company"], (table, id) => refreshed.push(id ?? table));
  expect(subscriptions).toHaveLength(1);
  const { notify, options } = subscriptions[0];
  options.onSubscribed?.(false);
  for (const action of ["CREATE", "UPDATE", "DELETE"] as const) notify({ action, value: { id: "company:a" } });
  options.onSubscribed?.(true);
  stop();
  expect(options.signal?.aborted).toBe(true);
  notify({ action: "UPDATE", value: { id: "company:b" } });
  expect(refreshed).toEqual(["company", "company:a", "company:a", "company:a", "company"]);
});
