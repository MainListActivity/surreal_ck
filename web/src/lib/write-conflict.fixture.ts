import { QueryError, ServerError } from "surrealdb";
import { createBrowserConn } from "./surreal";

export function conflict() {
  return new QueryError({ kind: "Query", message: "conflict", details: { kind: "TransactionConflict" } });
}

export function quotaConflict() {
  return new ServerError({
    kind: "Quota", message: "quota conflict",
    details: { code: "quota_conflict", retryable: true, details: {} },
  });
}

export function rollback(error: Error) {
  return [
    { success: true, result: null },
    { success: false, error: new QueryError({
      kind: "Query", message: "Not executed due to a failed transaction", details: { kind: "NotExecuted" },
    }) },
    { success: false, error },
  ];
}

/** 用真实浏览器 adapter 驱动业务测试，不能在 store 层伪造第二次调用。 */
export function transactionFixture(execute: (sql: string, bindings?: Record<string, unknown>) => Error | undefined) {
  return createBrowserConn({
    status: "connected",
    query(sql: string, bindings?: Record<string, unknown>) {
      const failure = execute(sql, bindings);
      return {
        async responses() {
          return failure ? rollback(failure) : [{ success: true, result: null }];
        },
        async collect() { return [[false]]; },
      };
    },
  } as never);
}
