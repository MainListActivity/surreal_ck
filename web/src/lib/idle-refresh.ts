// Only background reads use this clock. User actions and live meeting leases
// have their own lifetimes and must never be queued behind a quota refresh.
const minute = 60_000;
const cadence = {
  // Lobby reads normally use WSS. Failed admin scope exchange must not spin.
  invitations: { initial: 0, interval: 10_000, cap: 3 * minute },
  quota: { initial: 0, interval: 5 * minute, cap: 30 * minute },
  delivery: { initial: 15_000, interval: 15_000, cap: 3 * minute },
  // Local expiry check. The auth client owns renewal, Retry-After and expiry.
  session: { initial: minute, interval: minute, cap: minute },
};

type Environment = {
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  window: Pick<Window, "setTimeout" | "clearTimeout">;
};

export function startIdleRefresh(
  kind: keyof typeof cadence,
  read: () => Promise<"ok" | "backoff">,
  { document: page, window: clock }: Environment = { document, window },
): () => void {
  const { initial, interval, cap } = cadence[kind];
  let delay = interval;
  let timer: number | undefined;
  let stopped = false;
  let running = false;
  let resume = false;
  function schedule(ms: number) {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    if (!stopped && !running && page.visibilityState === "visible") {
      timer = clock.setTimeout(() => void run(), ms);
    }
  }
  async function run() {
    timer = undefined;
    if (stopped || page.visibilityState !== "visible") return;
    running = true;
    resume = false;
    try {
      const result = await read();
      delay = result === "ok" ? interval : Math.min(cap, delay * 2);
    } catch {
      delay = Math.min(cap, delay * 2);
    } finally {
      running = false;
      schedule(resume ? 0 : delay);
    }
  }
  function visibilityChanged() {
    resume = page.visibilityState === "visible";
    schedule(0);
  }
  page.addEventListener("visibilitychange", visibilityChanged);
  schedule(initial);
  return () => {
    stopped = true;
    page.removeEventListener("visibilitychange", visibilityChanged);
    if (timer !== undefined) clock.clearTimeout(timer);
  };
}

// A hidden tab may outlive an entire trial job. Wait without waking timers,
// but retain the caller's deadline and cancellation.
export async function waitUntilVisible(
  signal: AbortSignal,
  page: Environment["document"] = globalThis.document,
): Promise<void> {
  signal.throwIfAborted();
  if (!page || page.visibilityState !== "hidden") return;
  await new Promise<void>(resolve => {
    function finish() {
      page.removeEventListener("visibilitychange", check);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    function check() {
      if (signal.aborted || page.visibilityState === "visible") finish();
    }
    page.addEventListener("visibilitychange", check);
    signal.addEventListener("abort", finish, { once: true });
    check();
  });
  signal.throwIfAborted();
}
