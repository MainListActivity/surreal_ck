import { apiNotice, notifyQuota } from "./rejection";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota/errors";
import { isUnresolvedLock } from "@surreal-ck/shared/unresolved-lock";
import { isRetryableConflict, QueryError, ServerError } from "surrealdb";

// 含首次最多 3 次。两次退避分别为 100–200 / 250–500ms；后台标签页的
// timer 可能严重滞后，唤醒后还要检查墙钟。绝不超时中止正在等待回包的写入。
const BACKOFF_MS = [100, 250] as const;
const MAX_WINDOW_MS = 2_000;
// 等锁失败本身约 2–4 秒才返回，窗口要容得下第二次也遇到它。
const LOCK_WINDOW_MS = 6_000;

export function isRollbackConflict(error: unknown): boolean {
  if (isRetryableConflict(error)) return true; // Query.TransactionConflict（code 可为 0）
  if (isUnresolvedLock(error)) return true; // 两笔写入互相等锁；数据库已整笔回滚
  // 除上面逐字核对的一种外，不检查 cause 链或错误文案。断线/超时包装过的冲突无法证明本次写入没提交。
  if (!(error instanceof ServerError) || error.kind !== "Quota") return false;
  const quota = extractNativeQuotaError(error);
  return quota?.code === "quota_conflict" && quota.retryable;
}

export function retryUnit(sql: string): "statement" | "transaction" | undefined {
  // 只处理应用内生成的 DML / 单一显式事务，绝不用于控制台或任意 SQL。
  if (/^\s*(?:CREATE|UPDATE|UPSERT|INSERT|DELETE|RELATE)\b[^;]*;?\s*(?:\/\* redact \*\/)?\s*$/i.test(sql)) return "statement";
  const block = /^\s*BEGIN\s+TRANSACTION\s*;([\s\S]+);\s*COMMIT\s+TRANSACTION\s*;?\s*$/i.exec(sql);
  if (block && !/\b(?:BEGIN|COMMIT|CANCEL)\b/i.test(block[1]!)) return "transaction";
}

type Response = { success: true } | { success: false; error: Error };

export function rolledBackBatch(results: Response[]): boolean {
  // BEGIN 本身成功无副作用。其后必须全为失败：冲突 + 引擎明确的未执行占位。
  // 不用 collect() 的第一条错误猜测批次结果，混有成功/超时/取消均不重放。
  return results.length > 1 && results.some(entry => !entry.success && isRollbackConflict(entry.error))
    && results.every((entry, i) => entry.success ? i === 0
      : isRollbackConflict(entry.error) || (entry.error instanceof QueryError && entry.error.isNotExecuted));
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

type RetryOptions = {
  canRetry?: () => boolean;
  signal?: AbortSignal;
  now?: () => number;
  random?: () => number;
  sleep?: typeof wait;
};

/** 唯一重试层。每个 run 只能提交一个原子单元；未知结果由调用方原样处理。 */
export async function retryConflictedTransaction<T>(
  run: () => Promise<T>,
  { canRetry, signal, now = () => performance.now(), random = Math.random, sleep = wait }: RetryOptions = {},
): Promise<T> {
  let failedAt: number | undefined;
  const valid = () => !signal?.aborted && (canRetry?.() ?? true);
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isRollbackConflict(error) || !valid()) throw error;
      failedAt ??= now();
      const deadline = failedAt + (isUnresolvedLock(error) ? LOCK_WINDOW_MS : MAX_WINDOW_MS);
      const base = BACKOFF_MS[attempt];
      if (base !== undefined) {
        const delay = Math.floor(base * (1 + random()));
        if (now() + delay <= deadline) {
          await sleep(delay, signal);
          if (!valid()) throw error;
          if (now() < deadline) continue;
        }
      }
      if (extractNativeQuotaError(error)?.code === "quota_conflict") notifyQuota(apiNotice("quota_conflict"));
      throw error;
    }
  }
}
