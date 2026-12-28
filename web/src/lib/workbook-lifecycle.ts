import { parseRecordIdentity, recordIdentityEquals } from "./record-id";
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
  retryDelays: readonly number[] = [250, 1_000, 2_500],
) {
  const target = parseRecordIdentity(workbookId);
  let stopped = false;
  let subscribed = false;
  let paused = false;
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let state: WorkbookLifecycle = "checking";
  let pending: AbortController | undefined;
  let pendingRead: AbortController | undefined;
  let stopLive: StopLiveTable | undefined;
  let confirmation: ReturnType<typeof setTimeout> | undefined;

  function update(next: WorkbookLifecycle) {
    if (stopped) return;
    if (next !== "checking") clearTimeout(confirmation);
    state = next;
    publish(next);
  }

  function clearRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }

  function cancelRead() {
    pendingRead?.abort();
    pendingRead = undefined;
  }

  function confirmed(next: WorkbookLifecycle) {
    failures = 0;
    clearRetry();
    update(next);
  }

  function unavailable() {
    clearTimeout(confirmation);
    if (state !== "trash" && state !== "missing") update("unverified");
  }

  function recover(kind: "read" | "subscribe") {
    unavailable();
    clearRetry();
    if (stopped || paused || !target || failures >= retryDelays.length) return;
    const delay = retryDelays[failures++]!;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (stopped || paused) return;
      if (kind === "read" && subscribed) void read();
      else if (!subscribed) subscribe();
    }, delay);
  }

  function checkPending(onTimeout: () => void) {
    clearTimeout(confirmation);
    // Don't revive an archived or missing workbook during a check. An
    // unverified workbook stays unavailable until an authoritative result.
    if (state !== "trash" && state !== "missing" && state !== "unverified") update("checking");
    confirmation = setTimeout(onTimeout, timeoutMs);
  }

  async function read() {
    if (stopped || !subscribed || !target) return;
    clearRetry();
    cancelRead();
    const attempt = new AbortController();
    pendingRead = attempt;
    const id = ++revision;
    const current = () => !stopped && subscribed && id === revision;
    checkPending(() => {
      if (!current()) return;
      // A timed-out read never enables editing, even if its reply arrives
      // after a later authoritative check. The retry budget is finite.
      revision++;
      cancelRead();
      recover("read");
    });
    try {
      const rows = await conn.query<LifecycleRow>("SELECT id, lifecycle FROM $wb LIMIT 1", { wb: target }, { signal: attempt.signal });
      if (!current()) return;
      if (!Array.isArray(rows) || rows.length > 1 || (rows.length === 1 && !recordIdentityEquals(rows[0]?.id, target))) {
        recover("read");
        return;
      }
      const next = rows.length === 0 ? "missing" : lifecycleOf(rows[0]!);
      if (next === "unverified") recover("read");
      else confirmed(next);
    } catch {
      if (current()) recover("read");
    } finally {
      if (pendingRead === attempt) pendingRead = undefined;
    }
  }

  function pause() {
    if (stopped) return;
    subscribed = false;
    paused = true;
    revision++;
    cancelRead();
    clearRetry();
    // The workspace connection owns reconnect and LIVE re-registration.
    // Do not compete with it or open a second logical subscription.
    checkPending(unavailable);
  }

  function onMessage(message: LiveMessage) {
    if (stopped || !subscribed || !target || !recordIdentityEquals(message.value?.id, target)) return;
    if (message.action === "DELETE") { revision++; cancelRead(); confirmed("missing"); return; }
    if (message.action !== "UPDATE" && message.action !== "CREATE") return;
    const next = lifecycleOf(message.value);
    if (next === "trash") { revision++; cancelRead(); confirmed("trash"); return; }
    if (next === "active" && state === "active") { revision++; return; }
    // Restoring/editing again requires a fresh read of the persisted current
    // state, not just a late frame. A malformed notification cannot reopen it.
    void read();
  }

  function resume() {
    if (stopped) return;
    subscribed = true;
    paused = false;
    failures = 0;
    void read();
  }

  function subscribe() {
    if (stopped || !target) { unavailable(); return; }
    clearRetry();
    pending?.abort();
    if (stopLive) void Promise.resolve(stopLive()).catch(() => {});
    stopLive = undefined;
    const attempt = new AbortController();
    pending = attempt;
    subscribed = false;
    paused = false;
    let observedRegistration = false;
    checkPending(() => {
      // The workspace proxy already retries an outstanding LIVE registration.
      // Keep the one logical subscription; a late success automatically reads.
      if (!attempt.signal.aborted && !subscribed) unavailable();
    });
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
        if (pending === attempt) pending = undefined;
        revision++;
        recover("subscribe");
      }
    });
  }

  const off = [
    conn.subscribe("reconnecting", pause),
    conn.subscribe("disconnected", pause),
    conn.subscribe("connected", () => {
      if (stopped || !paused) return;
      paused = false;
      // A surviving logical subscription will receive onSubscribed from the
      // proxy. Only restart if it actually ended.
      if (!pending && target?.table.name === "workbook") {
        failures = 0;
        subscribe();
      }
    }),
  ];
  if (target?.table.name === "workbook") subscribe();
  else unavailable();
  return {
    retry() {
      if (stopped || target?.table.name !== "workbook") return;
      failures = 0;
      clearRetry();
      if (subscribed) void read();
      else subscribe();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      revision++;
      clearTimeout(confirmation);
      clearRetry();
      cancelRead();
      pending?.abort();
      if (stopLive) void Promise.resolve(stopLive()).catch(() => {});
      for (const cancel of off) cancel();
    },
  };
}
