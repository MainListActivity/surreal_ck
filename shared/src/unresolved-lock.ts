import { ServerError } from "surrealdb";

/**
 * 提交前等不到另一笔写入的锁：数据库已整笔回滚，重做是安全的。
 * 4.0.1-native-quota.6 及更早没有结构化标记，只能逐字匹配原文；
 * 「提交结果未知」会带上另一段前缀，不会命中这里，绝不能重做。
 */
export function isUnresolvedLock(error: unknown): boolean {
  return error instanceof ServerError
    && /^(?:Cannot COMMIT: )?There was a problem with a transaction: Failed to resolve lock$/.test(error.message);
}
