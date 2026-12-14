export type AdaptivePoller = {
  nudge(): void;
  restart(): void;
  stop(): void;
  destroy(): void;
};

type Options = {
  refresh: (signal: AbortSignal) => Promise<unknown>;
  getIntervalMs: () => number | null;
  pauseOffline?: boolean;
  isTerminalError?: (cause: unknown) => boolean;
};

type PollingEnvironment = {
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  window: Pick<Window, "setTimeout" | "clearTimeout" | "addEventListener" | "removeEventListener">;
};

export function isTerminalPollingError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null || !("status" in cause)) return false;
  return cause.status === 401 || cause.status === 403 || cause.status === 404;
}

export function createAdaptivePoller(
  { refresh, getIntervalMs, isTerminalError, pauseOffline = false }: Options,
  { document: page, window: browser }: PollingEnvironment = { document, window },
): AdaptivePoller {
  let offline = pauseOffline && typeof navigator !== "undefined" && navigator.onLine === false;
  let timer: number | undefined;
  let enabled = false;
  let running: AbortController | undefined;
  let pending = false;
  let destroyed = false;
  let failures = 0;
  let generation = 0;

  function clearTimer() {
    if (timer !== undefined) browser.clearTimeout(timer);
    timer = undefined;
  }

  function stop() {
    clearTimer();
    running?.abort();
    enabled = pending = false;
    failures = 0;
    generation++;
  }

  function schedule(immediate = false) {
    clearTimer();
    if (!enabled) return;
    const interval = pending ? 0 : getIntervalMs();
    if (interval === null) { stop(); return; }
    if (offline || running || page.visibilityState === "hidden") return;
    const delay = immediate || pending ? 0
      : failures === 0 ? interval : Math.min(60_000, interval * 2 ** failures);
    timer = browser.setTimeout(() => {
      timer = undefined;
      if (page.visibilityState === "hidden") return;
      if (!pending && getIntervalMs() === null) { stop(); return; }
      void run();
    }, delay);
  }

  async function run() {
    const started = generation;
    running = new AbortController();
    pending = false;
    try {
      await refresh(running.signal);
      if (started === generation) failures = 0;
    } catch (cause) {
      if (started === generation) {
        if (isTerminalPollingError(cause) || isTerminalError?.(cause)) stop();
        else failures++;
      }
    } finally {
      running = undefined;
      schedule();
    }
  }

  function wake() {
    if (!running) schedule(true);
  }

  function disconnected() {
    offline = true;
    clearTimer();
    generation++;
    running?.abort();
  }

  function connected() {
    if (offline) {
      offline = false;
      failures = 0;
      // 若旧请求还在清理，交给 finally 调度，避免两个流并发。
      if (enabled && running) pending = true;
    }
    wake();
  }

  function visibilityChanged() {
    if (page.visibilityState === "hidden") clearTimer();
    else wake();
  }

  page.addEventListener("visibilitychange", visibilityChanged);
  browser.addEventListener("online", connected);
  if (pauseOffline) browser.addEventListener("offline", disconnected);
  return {
    // 操作后的刷新可以读取一次终态快照。同一请求期间的多次操作合并为一次后续刷新。
    nudge() {
      if (destroyed) return;
      enabled = pending = true;
      schedule();
    },
    restart() {
      if (destroyed) return;
      stop();
      enabled = true;
      schedule();
    },
    stop,
    destroy() {
      destroyed = true;
      stop();
      page.removeEventListener("visibilitychange", visibilityChanged);
      browser.removeEventListener("online", connected);
      if (pauseOffline) browser.removeEventListener("offline", disconnected);
    },
  };
}
