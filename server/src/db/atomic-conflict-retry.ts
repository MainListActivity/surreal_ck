import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { isRetryableConflict, QueryError } from "surrealdb";

export class AtomicConflictTimeout extends Error {
  constructor() {
    super("atomic database operation exceeded its retry deadline");
  }
}

export function isAtomicConflict(error: unknown): boolean {
  const quota = extractNativeQuotaError(error);
  if (quota) return quota.code === "quota_conflict" && quota.retryable;
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (isRetryableConflict(error)) return true;
    if (error instanceof QueryError && /^(?:Cannot COMMIT: |There was a problem with the key-value store: )?Transaction conflict:[\s\S]+ This transaction can be retried$/.test(error.message)) return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}

/** 只重试明确已回滚的单条语句或整笔事务。 */
export async function retryAtomicConflict<T>(
  run: () => Promise<T>,
  wasNotExecuted?: (error: unknown) => boolean,
  maxAttempts = 24,
  timeoutMs?: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeout: AtomicConflictTimeout | undefined;
  const deadline = timeoutMs === undefined ? undefined : new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timeout = new AtomicConflictTimeout();
      reject(timeout);
    }, timeoutMs);
  });
  try {
    for (let attempt = 1; ; attempt += 1) {
      if (timeout) throw timeout;
      try {
        const operation = run();
        return await (deadline ? Promise.race([operation, deadline]) : operation);
      } catch (error) {
        if (timeout || attempt >= maxAttempts || (!isAtomicConflict(error) && !wasNotExecuted?.(error))) throw error;
        const wait = Bun.sleep(Math.min(500, 10 * 2 ** (attempt - 1)) * (0.5 + Math.random()));
        await (deadline ? Promise.race([wait, deadline]) : wait);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
