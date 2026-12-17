import type { SurrealConn } from "./surreal";

const READBACK_DEADLINE = 12_000;

/** One read on the same scoped workspace after an uncertain write. No write callback is accepted. */
export async function readAfterInterruptedWrite<T>(
  conn: Pick<SurrealConn, "status" | "subscribe">,
  read: () => Promise<T>,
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
        if (expired || signal.aborted || conn.status !== "connected") return null;
        try {
          const value = await read();
          return !expired && !signal.aborted && conn.status === "connected" ? { value } : null;
        } catch { return null; }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    for (const stop of off) stop();
  }
}
