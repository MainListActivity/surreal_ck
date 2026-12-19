export const DEFAULT_QUOTA_LOOP_LOG_INTERVAL_MS = 5_000;

const SAFE_SIGNATURE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type QuotaLoopLogSink = Readonly<{
  error(message: string, fields: Readonly<Record<string, unknown>>): void;
  info(message: string, fields: Readonly<Record<string, unknown>>): void;
}>;

type FailureState = {
  loop: string;
  signature: string;
  firstAt: number;
  lastAt: number;
  lastEmittedAt: number;
  count: number;
};

function safeSignature(value: string): string {
  return SAFE_SIGNATURE.test(value) ? value : "unknown";
}

/**
 * Keeps the four fast quota-loop logs actionable without changing retry timing.
 *
 * The message and payload are deliberately excluded from the signature: they can
 * contain customer data and would turn one incident into an unbounded stream of
 * unique log lines. A code or error name is enough to correlate failures.
 */
export function stableQuotaLoopErrorSignature(error: unknown): string {
  if (
    typeof error === "object"
    && error !== null
    && "code" in error
    && typeof error.code === "string"
  ) {
    return `code:${safeSignature(error.code)}`;
  }
  if (error instanceof Error) {
    return `name:${safeSignature(error.name)}`;
  }
  return `type:${safeSignature(typeof error)}`;
}

function iso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

export class QuotaLoopErrorAggregator {
  private readonly active = new Map<string, FailureState>();

  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly sink: QuotaLoopLogSink;

  constructor(options: Readonly<{
    now?: () => number;
    intervalMs?: number;
    sink?: QuotaLoopLogSink;
  }> = {}) {
    this.now = options.now ?? Date.now;
    this.intervalMs = Math.max(
      1,
      options.intervalMs ?? DEFAULT_QUOTA_LOOP_LOG_INTERVAL_MS,
    );
    this.sink = options.sink ?? {
      error: (message, fields) => console.error(message, fields),
      info: (message, fields) => console.info(message, fields),
    };
  }

  failure(loop: string, error: unknown): void {
    const now = this.now();
    const signature = stableQuotaLoopErrorSignature(error);
    const key = `${loop}:${signature}`;
    const state = this.active.get(key);
    if (!state) {
      const created: FailureState = {
        loop,
        signature,
        firstAt: now,
        lastAt: now,
        lastEmittedAt: now,
        count: 1,
      };
      this.active.set(key, created);
      this.sink.error("[quota] runtime loop failed", this.fields(created));
      return;
    }

    state.lastAt = now;
    state.count += 1;
    if (now - state.lastEmittedAt < this.intervalMs) return;

    state.lastEmittedAt = now;
    this.sink.error("[quota] runtime loop still failing", this.fields(state));
  }

  recovered(loop: string): void {
    for (const [key, state] of this.active) {
      if (state.loop !== loop) continue;
      this.sink.info("[quota] runtime loop recovered", this.fields(state));
      this.active.delete(key);
    }
  }

  private fields(state: FailureState): Readonly<Record<string, unknown>> {
    return Object.freeze({
      loop: state.loop,
      signature: state.signature,
      firstAt: iso(state.firstAt),
      lastAt: iso(state.lastAt),
      count: state.count,
    });
  }
}
