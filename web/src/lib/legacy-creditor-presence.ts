import { isLikelyRecordId, recordIdString } from "./record-id";

/** null 表示尚未核对/暂不可核对；不把读失败、离线或未加载视为无历史值。 */
export type LegacyCreditorPresence = boolean | null;
/** string 是有效名册记录见证，null 是权威空结果，undefined 是未知/畸形回答。 */
export type LegacyCreditorWitness = string | null | undefined;

function isCreditorRosterId(id: unknown): id is string {
  return isLikelyRecordId(id) && id.startsWith("creditor_roster:");
}

/** 存在查询预期 LIMIT 1 的 ID 投影；非空畸形/越表回答既不证明存在也不证明不存在。 */
export function readLegacyCreditorWitness(result: unknown): LegacyCreditorWitness {
  if (!Array.isArray(result)) return undefined;
  if (!result.length) return null;
  if (result.length !== 1) return undefined;
  const row: unknown = result[0];
  if (!row || typeof row !== "object" || Array.isArray(row) || !("id" in row)) return undefined;
  const id = recordIdString(row.id);
  return isCreditorRosterId(id) ? id : undefined;
}

/**
 * 仅在筛选面板观察时读一次有界存在查询，复用数据表现有 LIVE。
 * 有见证 ID 时只有该行消失/换值才需要重查；不存在时正常非历史值更新无需额外请求。
 * 防抖、单飞和世代保护避免批量写入造成查询风暴或旧表/旧连接的回答泄入新面板。
 */
export function createLegacyCreditorPresence(findWitness: () => Promise<LegacyCreditorWitness>, debounceMs = 500) {
  const listeners = new Set<(value: LegacyCreditorPresence) => void>();
  // undefined: 未知；null: 已确认无；string: 权威存在见证。
  let witness: LegacyCreditorWitness;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reading = false;
  let suspended = false;
  let closed = false;

  function publish(next: typeof witness) {
    if (witness === next) return;
    const before = witness === undefined ? null : witness !== null;
    witness = next;
    const after = witness === undefined ? null : witness !== null;
    if (before !== after) listeners.forEach((listener) => listener(after));
  }

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function schedule(delay = debounceMs) {
    if (closed || suspended || !listeners.size || timer || reading || witness !== undefined) return;
    timer = setTimeout(() => {
      timer = null;
      void read();
    }, delay);
  }

  async function read() {
    if (closed || suspended || !listeners.size || reading || witness !== undefined) return;
    reading = true;
    const started = revision;
    try {
      const result = await findWitness();
      if (!closed && !suspended && listeners.size && started === revision) publish(result);
    } catch {
      // 查询失败保持未知，不开周期重试；下次明确刷新、重连或重新打开再核对。
    } finally {
      reading = false;
      if (started !== revision) schedule();
    }
  }

  function invalidate() {
    if (closed || !listeners.size) return;
    revision++;
    publish(undefined);
    schedule();
  }

  return {
    watch(listener: (value: LegacyCreditorPresence) => void): () => void {
      if (closed) { listener(null); return () => {}; }
      listeners.add(listener);
      listener(witness === undefined ? null : witness !== null);
      schedule(0);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          revision++;
          clearTimer();
          witness = undefined;
        }
      };
    },
    invalidate,
    committedRow(id: string, type: unknown, deleted = false) {
      if (closed || suspended || !listeners.size) return;
      if (!isCreditorRosterId(id)) { invalidate(); return; }
      if (!deleted && type === "individual") {
        revision++;
        clearTimer();
        publish(id);
      } else if (witness === id || witness === undefined || (!deleted && type === undefined)) {
        invalidate();
      }
    },
    pause() {
      suspended = true;
      revision++;
      clearTimer();
      publish(undefined);
    },
    resume() {
      suspended = false;
      invalidate();
    },
    close() {
      closed = true;
      revision++;
      clearTimer();
      listeners.clear();
      witness = undefined;
    },
  };
}
