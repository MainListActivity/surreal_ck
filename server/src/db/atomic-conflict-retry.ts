import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { isUnresolvedLock } from "@surreal-ck/shared/unresolved-lock";
import { isRetryableConflict, QueryError } from "surrealdb";

export class AtomicConflictTimeout extends Error {
  constructor() {
    super("atomic database operation exceeded its retry deadline");
  }
}

/** 只在等锁失败这类原因不明的回滚上多试几次；超限写入等固定失败不值得反复重做。 */
const ROLLED_BACK_ATTEMPTS = 4;

/**
 * 提交失败但数据库确认整笔没有生效。事务里全部语句都只报「未执行」时，SDK 不带出真正原因；
 * 结果未知时数据库不会用这个标记。
 */
export function isRolledBackCommit(error: unknown): boolean {
  return isUnresolvedLock(error) || (error instanceof QueryError && error.isNotExecuted);
}

export function isAtomicConflict(error: unknown): boolean {
  const quota = extractNativeQuotaError(error);
  if (quota) return quota.code === "quota_conflict" && quota.retryable;
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (isRetryableConflict(error)) return true;
    if (error instanceof QueryError && /^(?:Cannot COMMIT: |There was a problem with the key-value store: )?Transaction conflict:[\s\S]+ This transaction can be retried$/.test(error.message)) return true;
    if (isRolledBackCommit(error)) return true;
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
  let rolledBack = 0;
  const diagStart = performance.now();
  try {
    for (let attempt = 1; ; attempt += 1) {
      if (timeout) throw timeout;
      try {
        const operation = run();
        return await (deadline ? Promise.race([operation, deadline]) : operation);
      } catch (error) {
        console.warn("[diag-conflict]", JSON.stringify({ attempt, maxAttempts, at: new Date().toISOString(),
          ms: Math.round(performance.now() - diagStart), timeout: Boolean(timeout), atomic: isAtomicConflict(error),
          name: error instanceof Error ? error.name : typeof error, message: String(error).slice(0, 700),
          cause: error instanceof Error && error.cause ? String(error.cause).slice(0, 300) : undefined, run: run.toString().slice(0, 80) }));
        if (timeout || attempt >= maxAttempts || (!isAtomicConflict(error) && !wasNotExecuted?.(error))) throw error;
        if (isRolledBackCommit(error)) {
          rolledBack += 1;
          const lock = isUnresolvedLock(error) || (error instanceof Error && isUnresolvedLock(error.cause));
          console.warn("[db] commit rolled back", { reason: lock ? "lock-wait" : "other", attempt: rolledBack });
          if (rolledBack >= ROLLED_BACK_ATTEMPTS) throw error;
        }
        const wait = Bun.sleep(Math.min(500, 10 * 2 ** (attempt - 1)) * (0.5 + Math.random()));
        await (deadline ? Promise.race([wait, deadline]) : wait);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
