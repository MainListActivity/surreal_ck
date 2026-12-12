import { apiNotice, notifyQuota } from "./rejection";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { isRetryableConflict } from "surrealdb";

const RETRY_DELAYS_MS = [120, 280, 600, 1_200] as const;
const CONFLICT_MESSAGE = /^(?:(?:Cannot COMMIT|There was a problem with the key-value store): )*(?:Quota admission conflicted with another transaction\b|Transaction conflict(?:$|:[\s\S]+ This transaction can be retried$))/iu;

function isTransactionConflict(error: unknown): boolean {
  const quota = extractNativeQuotaError(error);
  if (quota) return quota.code === "quota_conflict" && quota.retryable;
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (isRetryableConflict(error) || CONFLICT_MESSAGE.test(error.message)) return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}

/** 仅重试已回滚的事务，退避添加抖动以减少并发建表再次碰撞。 */
export async function retryConflictedTransaction<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransactionConflict(error)) {
        if (extractNativeQuotaError(error)?.code === "quota_conflict") notifyQuota(apiNotice("quota_conflict"));
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delay * (0.9 + Math.random() * 0.2)));
    }
  }
}
