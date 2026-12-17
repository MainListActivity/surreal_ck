import type { SurrealConn } from "./surreal";

const READBACK_DEADLINE = 12_000;

/** One read on the same scoped workspace after an uncertain write. No write callback is accepted. */
export async function readAfterInterruptedWrite<T>(
  conn: Pick<SurrealConn, "status" | "subscribe">,
  read: (valid: () => boolean) => Promise<T>,
  signal: AbortSignal,
  timeoutMs = READBACK_DEADLINE,
): Promise<{ value: T } | null> {
  if (signal.aborted) return null;
  // The SDK rejects an in-flight response before publishing the close event.
  await Promise.resolve();
  let stop!: (value: null) => void;
  let open!: () => void;
  const stopped = new Promise<null>((resolve) => { stop = resolve; });
  const ready = new Promise<void>((resolve) => { open = resolve; });
  let expired = false;
  const abort = () => { expired = true; stop(null); };
  const off = [conn.subscribe("connected", open), conn.subscribe("disconnected", abort)];
  const timer = setTimeout(abort, timeoutMs);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted || conn.status === "disconnected") abort();
  if (conn.status === "connected") open();
  try {
    return await Promise.race([
      stopped,
      ready.then(async () => {
        const valid = () => !expired && !signal.aborted && conn.status === "connected";
        if (!valid()) return null;
        try {
          const value = await read(valid);
          return valid() ? { value } : null;
        } catch { return null; }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    for (const stop of off) stop();
  }
}

export const MAX_READBACK_ROWS = 32;
const READBACK_JITTER_MIN = 250;
const READBACK_JITTER_SPAN = 500;
type Readback<T> = { value: T | undefined } | null;

/**
 * A single bounded batch per open table for a wave of unknown replies. Not
 * registered on ordinary reconnects. If the cap is full, keep the remaining
 * receipts unknown rather than start another wave of requests.
 */
export function createWriteReadbackBatch<T>(
  conn: Pick<SurrealConn, "status" | "subscribe">,
  signal: AbortSignal,
  read: (ids: readonly string[]) => Promise<ReadonlyMap<string, T>>,
  stagger = () => new Promise<void>((resolve) => {
    setTimeout(resolve, READBACK_JITTER_MIN + Math.round(Math.random() * READBACK_JITTER_SPAN));
  }),
) {
  type Waiter = { pending: Promise<Readback<T>>; finish: (result: Readback<T>) => void };
  type Batch = { sealed: boolean; waiters: Map<string, Waiter> };
  let batch: Batch | undefined;

  async function resolveBatch(owned: Batch) {
    const result = await readAfterInterruptedWrite(conn, async (valid) => {
      await stagger();
      owned.sealed = true;
      if (!valid()) throw new Error("readback-connection-changed");
      return await read([...owned.waiters.keys()]);
    }, signal);
    if (batch === owned) batch = undefined;
    for (const [id, waiter] of owned.waiters) {
      waiter.finish(result ? { value: result.value.get(id) } : null);
    }
  }

  return (id: string): Promise<Readback<T>> => {
    if (signal.aborted) return Promise.resolve(null);
    const existing = batch?.waiters.get(id);
    if (existing) return existing.pending;
    if (batch?.sealed || (batch?.waiters.size ?? 0) >= MAX_READBACK_ROWS) return Promise.resolve(null);
    const newBatch = !batch;
    batch ??= { sealed: false, waiters: new Map() };
    let finish!: Waiter["finish"];
    const pending = new Promise<Readback<T>>((resolve) => { finish = resolve; });
    batch.waiters.set(id, { pending, finish });
    if (newBatch) void resolveBatch(batch);
    return pending;
  };
}
