import type { RecordIdString, ReferenceTargetPreview } from "@surreal-ck/shared/dto";
import { getSurreal, type SurrealConn } from "./surreal";
import { previewVersions, watchReferenceTables } from "./reference-updates";
import { isLikelyRecordId, resolveReferences } from "./reference-cache";

/**
 * 引用展示值缓存（runes）。批量 + 节流地调用纯 {@link resolveReferences}（直连 SurrealDB），
 * 把结果镜像进 `$state.entries` 供 ReferenceCell / ReferenceCard / RecordPicker 响应式读取。
 *
 * 解析逻辑本身在 reference-cache.ts（已单测）；这里只管缓存策略与 runes 响应式。
 *
 * JJI-010：引用列要展示**可辨识名称**（如债权表的「债权人」显示单位名称，而不是
 * `ent_xxx:abc` 这类内部记录 id）。展示字段由列定义的 referenceDisplayKey 决定
 * （破产债权模板里是 `creditor_name`），因此 ensure 需要带上展示字段；
 * 同一张表的展示字段变化时，已缓存的预览作废重取。
 */
type CacheState = {
  /** id → preview。null 占位符表示「正在请求中」，避免重复发起。 */
  entries: Record<RecordIdString, ReferenceTargetPreview | null>;
  /** 目标表 → 展示字段（referenceDisplayKey）。 */
  displayKeys: Record<string, string | undefined>;
};

/** 取 id 的目标表名（`ent_items:abc` → `ent_items`）。 */
function tableOf(id: string): string {
  const index = id.indexOf(":");
  return index > 0 ? id.slice(0, index) : "";
}

function createReferenceCache() {
  const state = $state<CacheState>({ entries: {}, displayKeys: {} });
  /** 节流：把短时间内的多次 ensure 合并成一个请求。 */
  let pendingIds = new Set<RecordIdString>();
  let versions = previewVersions();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  async function flush() {
    flushTimer = null;
    if (pendingIds.size === 0) return;
    const batch = Array.from(pendingIds);
    const generation = versions;
    const current = versions.snapshot(batch);
    pendingIds = new Set();

    // 占位 null 表示「请求中」。
    const next = { ...state.entries };
    for (const id of batch) {
      if (next[id] === undefined) next[id] = null;
    }
    state.entries = next;

    try {
      const items = await resolveReferences(getSurreal(), batch, state.displayKeys);
      if (generation !== versions) return;
      const merged = { ...state.entries };
      for (const item of items) {
        if (current(item.id)) merged[item.id] = item;
      }
      // resolveReferences 已对查不到的 id 返回 missing 占位，这里直接合并即可。
      state.entries = merged;
    } catch {
      // 失败时把占位清除，下次还可重试。
      if (generation !== versions) return;
      const cleared = { ...state.entries };
      for (const id of batch) {
        if (current(id) && cleared[id] === null) delete cleared[id];
      }
      state.entries = cleared;
    }
  }

  /**
   * 登记要解析的引用 id。
   * @param displayKey 展示字段（列定义的 referenceDisplayKey，如 `creditor_name`）。
   *   同一目标表换了展示字段时，该表已缓存的预览作废重取。
   */
  function ensure(ids: Iterable<RecordIdString>, displayKey?: string): void {
    let added = false;
    for (const id of ids) {
      if (typeof id !== "string" || !isLikelyRecordId(id)) continue;
      const table = tableOf(id);
      if (displayKey && table) {
        const known = state.displayKeys[table];
        if (known !== displayKey) {
          state.displayKeys = { ...state.displayKeys, [table]: displayKey };
          // 展示字段变了：这张表已解析的预览按旧规则取过名，作废重取。
          const invalidated = { ...state.entries };
          let dropped = false;
          for (const key of Object.keys(invalidated)) {
            if (tableOf(key) === table) {
              versions.bump(key);
              delete invalidated[key];
              dropped = true;
            }
          }
          if (dropped) state.entries = invalidated;
        }
      }
      if (state.entries[id] !== undefined) continue; // 已缓存或请求中
      if (pendingIds.has(id)) continue;
      pendingIds.add(id);
      added = true;
    }
    if (!added) return;
    flushTimer ??= setTimeout(flush, 30);
  }

  function get(id: RecordIdString | null | undefined): ReferenceTargetPreview | null | undefined {
    if (!id) return undefined;
    return state.entries[id];
  }

  function remember(item: ReferenceTargetPreview, displayKey?: string) {
    ensure([item.id], displayKey);
    pendingIds.delete(item.id);
    versions.bump(item.id);
    state.entries[item.id] = item;
  }

  function watch(conn: SurrealConn, tables: string[]) {
    const generation = versions;
    return watchReferenceTables(conn, tables, (table, changed) => {
      if (generation !== versions) return;
      const ids = changed ? [changed] : Object.keys(state.entries);
      for (const id of ids) {
        if (tableOf(id) !== table || state.entries[id] === undefined) continue;
        versions.bump(id);
        pendingIds.add(id);
      }
      if (pendingIds.size) flushTimer ??= setTimeout(flush, 30);
    });
  }

  function reset() {
    versions = previewVersions();
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    pendingIds.clear();
    state.entries = {};
    state.displayKeys = {};
  }

  /** 上层修改了某条引用记录后调用，强制下次重新请求。 */
  function invalidate(id: RecordIdString): void {
    if (state.entries[id] === undefined) return;
    const next = { ...state.entries };
    delete next[id];
    state.entries = next;
  }

  return {
    remember, watch, reset,
    ensure,
    get,
    invalidate,
    get entries() { return state.entries; },
  };
}

export const referenceCache = createReferenceCache();
