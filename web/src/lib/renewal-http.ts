/** Bound server-requested delays; never spin on zero/invalid input or suspend indefinitely. */
export function retryAfterMs(value: string | null, now = Date.now()): number {
  const text = value?.trim() ?? "";
  const milliseconds = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(milliseconds) ? Math.max(60_000, Math.min(30 * 60_000, milliseconds)) : 60_000;
}

export function requestSignal(signal: AbortSignal | undefined, timeout: number): AbortSignal {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export function timedOut(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

export function retryDelay(kind: "failed" | "timeout" | "upstream" | "rejected"): number {
  return { failed: 30_000, timeout: 60_000, upstream: 120_000, rejected: 1_800_000 }[kind];
}
