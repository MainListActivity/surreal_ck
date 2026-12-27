import { recordValueToString, toRecordId } from "./record-id";
import type { LiveMessage, StopLiveTable, SurrealConn } from "./surreal";

export type WorkbookLifecycle = "checking" | "active" | "trash" | "missing" | "unverified";
type LifecycleRow = { id?: unknown; lifecycle?: unknown };

function lifecycleOf(row: LifecycleRow): WorkbookLifecycle {
  // Migration 106 explicitly treats an absent lifecycle on an existing row as active.
  if (row.lifecycle == null || row.lifecycle === "active") return "active";
  if (row.lifecycle === "trash") return "trash";
  return "unverified";
}

/** One lifecycle subscription on the existing workspace connection, with an
 * exact read after initial registration and every resumed registration. No polling
 * or extra connection. Only the opened workbook may change this view. */
export function monitorWorkbookLifecycle(
  conn: Pick<SurrealConn, "query" | "liveTable" | "subscribe">,
  workbookId: string,
  publish: (state: WorkbookLifecycle) => void,
  timeoutMs = 5_000,
) {
  let stopped = false;
  let subscribed = false;
  let revision = 0;
  let state: WorkbookLifecycle = "checking";
  let pending: AbortController | undefined;
  let stopLive: StopLiveTable | undefined;
  let confirmation: ReturnType<typeof setTimeout> | undefined;

  function update(next: WorkbookLifecycle) {
    if (stopped) return;
    if (next !== "checking") clearTimeout(confirmation);
    state = next;
    publish(next);
  }

  function checkPending() {
    clearTimeout(confirmation);
    // A previously confirmed archived workbook remains read-only while we
    // re-establish its subscription. Do not replace that clear notice by active.
    if (state !== "trash" && state !== "missing") update("checking");
    confirmation = setTimeout(() => {
      if (state === "checking") update("unverified");
    }, timeoutMs);
  }

  async function read() {
    const id = ++revision;
    try {
      const rows = await conn.query<LifecycleRow>("SELECT id, lifecycle FROM $wb LIMIT 1", { wb: toRecordId(workbookId) });
      if (stopped || !subscribed || id !== revision) return;
      if (!Array.isArray(rows) || rows.length > 1 || (rows.length === 1 && recordValueToString(rows[0]?.id) !== workbookId)) {
        if (state !== "trash" && state !== "missing") update("unverified");
        return;
      }
      const next = rows.length === 0 ? "missing" : lifecycleOf(rows[0]!);
      if (next !== "unverified" || (state !== "trash" && state !== "missing")) update(next);
    } catch {
      if (!stopped && subscribed && id === revision && state !== "trash" && state !== "missing") update("unverified");
    }
  }

  function pause() {
    if (stopped) return;
    subscribed = false;
    revision++;
    checkPending();
  }

  function onMessage(message: LiveMessage) {
    if (stopped || !subscribed || recordValueToString(message.value?.id) !== workbookId) return;
    if (message.action === "DELETE") { revision++; update("missing"); return; }
    if (message.action !== "UPDATE" && message.action !== "CREATE") return;
    const next = lifecycleOf(message.value);
    if (next === "trash") { revision++; update("trash"); return; }
    if (next === "active" && state === "active") { revision++; return; }
    // Restoring/editing again requires a fresh read of the persisted current
    // state, not just a late frame. A malformed notification cannot reopen it.
    checkPending();
    void read();
  }

  function resume() {
    if (stopped) return;
    subscribed = true;
    checkPending();
    void read();
  }

  function subscribe() {
    pending?.abort();
    if (stopLive) void Promise.resolve(stopLive()).catch(() => {});
    stopLive = undefined;
    const attempt = new AbortController();
    pending = attempt;
    let observedRegistration = false;
    void conn.liveTable("workbook", (message) => { if (!attempt.signal.aborted) onMessage(message); }, {
      signal: attempt.signal,
      workbookLifecycleId: workbookId,
      onSubscribed() { if (!attempt.signal.aborted) { observedRegistration = true; resume(); } },
      onPaused() { if (!attempt.signal.aborted) pause(); },
    }).then((stop) => {
      if (attempt.signal.aborted || stopped) { void Promise.resolve(stop()).catch(() => {}); return; }
      stopLive = stop;
      // The standalone SDK adapter reports successful registration only via the
      // promise; the workspace proxy also reports onSubscribed (including resumes).
      if (!observedRegistration) resume();
    }).catch(() => {
      if (!stopped && !attempt.signal.aborted) {
        subscribed = false;
        revision++;
        if (state !== "trash" && state !== "missing") update("unverified");
      }
    });
  }

  const off = [conn.subscribe("reconnecting", pause), conn.subscribe("disconnected", pause)];
  checkPending();
  subscribe();
  return {
    retry() {
      if (stopped) return;
      checkPending();
      if (subscribed) void read();
      else subscribe();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      revision++;
      clearTimeout(confirmation);
      pending?.abort();
      if (stopLive) void Promise.resolve(stopLive()).catch(() => {});
      for (const cancel of off) cancel();
    },
  };
}
