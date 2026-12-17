import type { RecordIdString, ReferenceTargetPreview } from "@surreal-ck/shared/dto";
import type { SurrealConn } from "./surreal";

/** LIVE 只负责通知。展示值仍按列的展示字段批量读回，删除也走相同的缺失处理。 */
export function watchReferenceTables(
  connection: SurrealConn,
  tables: readonly string[],
  refresh: (table: string, id?: string) => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  for (const table of new Set(tables)) {
    void connection.liveTable(table, message => {
      if (signal.aborted || message.action === "KILLED") return;
      const id = message.value?.id;
      refresh(table, id == null ? undefined : String(id));
    }, {
      signal,
      // 补齐首次订阅和断线重连期间漏掉的更新。
      onSubscribed: () => { if (!signal.aborted) refresh(table); },
    }).catch(() => {
      // 连接关闭时会取消尚未建立的订阅。
      if (!signal.aborted) refresh(table);
    });
  }
  return () => controller.abort();
}

export function badgeLabel(
  preview: ReferenceTargetPreview | null | undefined,
  labels: { loadingReference: string; deletedReferenceLabel: string; unnamedReference: string },
): string {
  if (!preview) return labels.loadingReference;
  if (preview.missing) return labels.deletedReferenceLabel;
  return preview.primaryLabel && preview.primaryLabel !== preview.id ? preview.primaryLabel : labels.unnamedReference;
}

/** 先选中、后收到的旧请求结果不能覆盖刚选中的名称。 */
export function previewVersions() {
  const versions = new Map<RecordIdString, number>();
  return {
    bump(id: RecordIdString) { versions.set(id, (versions.get(id) ?? 0) + 1); },
    snapshot(ids: RecordIdString[]) {
      const captured = new Map(ids.map(id => [id, versions.get(id)]));
      return (id: RecordIdString) => captured.has(id) && captured.get(id) === versions.get(id);
    },
  };
}
