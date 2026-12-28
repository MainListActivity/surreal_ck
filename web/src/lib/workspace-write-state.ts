import { setWorkspaceWriteLocked, type SurrealConn } from "./surreal";

export type WorkspaceWriteStatus = "checking" | "writable" | "lapsed" | "upgrading" | "unverified";

const CONFIRMATION_TIMEOUT_MS = 5_000;

export function monitorWorkspaceWriteState(
  connection: SurrealConn,
  publish: (status: WorkspaceWriteStatus) => void,
  { confirmationTimeoutMs = CONFIRMATION_TIMEOUT_MS } = {},
) {
  let stopped = false;
  let subscribed = false;
  let revision = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let confirmationTimer: ReturnType<typeof setTimeout> | undefined;
  let subscription: AbortController | undefined;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });

  function update(status: WorkspaceWriteStatus, until?: number) {
    if (stopped) return;
    if (status !== "checking") clearTimeout(confirmationTimer);
    setWorkspaceWriteLocked(connection, status !== "writable", until);
    publish(status);
    if (status !== "checking") resolveReady();
  }

  function startConfirmation() {
    clearTimeout(confirmationTimer);
    confirmationTimer = setTimeout(() => update("unverified"), confirmationTimeoutMs);
    update("checking");
  }

  async function refresh() {
    const current = ++revision;
    try {
      const rows = await connection.query<{ key?: unknown; hosted?: unknown; writable_until?: unknown }>(
        "SELECT record::id(id) AS key, hosted, writable_until FROM workspace_write_state;",
      );
      const entitlement = rows.find((row) => row.key === "current");
      const upgrading = rows.some((row) => row.key === "upgrade");
      if (stopped || current !== revision) return;
      if (typeof entitlement?.hosted !== "boolean") throw new Error("workspace-write-state-invalid");
      const until = entitlement.writable_until == null
        ? undefined : Date.parse(String(entitlement.writable_until));
      if (until !== undefined && !Number.isFinite(until)) throw new Error("workspace-write-state-invalid");
      clearTimeout(expiryTimer);
      if (!subscribed) return;
      if (upgrading) return update("upgrading");
      if (!entitlement.hosted) return update("writable");
      if (until === undefined || until <= Date.now()) return update("lapsed");
      update("writable", until);
      expiryTimer = setTimeout(() => {
        if (Date.now() >= until) update("lapsed");
        void refresh();
      }, Math.min(until - Date.now(), 2_147_483_647));
    } catch {
      if (!stopped && current === revision) update("unverified");
    }
  }

  function pause() {
    subscribed = false;
    revision++;
    clearTimeout(expiryTimer);
    update("unverified");
  }

  function subscribe() {
    subscription?.abort();
    const attempt = new AbortController();
    subscription = attempt;
    void connection.liveTable("workspace_write_state", () => { void refresh(); }, {
      signal: attempt.signal,
      onSubscribed() {
        if (attempt.signal.aborted || stopped) return;
        subscribed = true;
        void refresh();
      },
      onPaused: pause,
    }).catch(() => { if (!attempt.signal.aborted) pause(); });
  }

  startConfirmation();
  const off = [connection.subscribe("reconnecting", pause), connection.subscribe("disconnected", pause)];
  subscribe();
  void refresh().then(resolveReady);
  return {
    ready,
    retry() {
      if (stopped) return;
      startConfirmation();
      if (!subscribed) subscribe();
      void refresh();
    },
    stop() {
      pause();
      stopped = true;
      subscription?.abort();
      off.forEach((cancel) => cancel());
    },
  };
}
