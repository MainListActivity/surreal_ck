import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import type { QuotaLifecycleQueryClient } from "./lifecycle-store";

/** 只包单笔写事务，复用原参数和围栏，不重放领取、权益级联或外部操作。 */
export function atomicLifecycleWrite(
  db: QuotaLifecycleQueryClient,
  sql: string,
  params: Record<string, unknown>,
  callerOwnsTransaction = false,
): Promise<unknown> {
  if (callerOwnsTransaction) return db.query(sql, params);
  return retryAtomicConflict(() => db.query(sql, params), undefined, 3);
}
