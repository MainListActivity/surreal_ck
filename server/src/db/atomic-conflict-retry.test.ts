import { describe, expect, test } from "bun:test";
import { QueryError, ServerError } from "surrealdb";
import { isAtomicConflict, retryAtomicConflict } from "./atomic-conflict-retry";
import { withCommitCause } from "./surreal-close";
import { isWorkspaceUpgradeFault } from "../workspaces/upgrade-hold";

const notExecuted = () => new QueryError({ kind: "Query", message: "The query was not executed due to a failed transaction", details: { kind: "NotExecuted" } });
const lock = (prefix = "") => new ServerError({ kind: "Internal", message: `${prefix}There was a problem with a transaction: Failed to resolve lock` });

describe("明确回滚的写入自动重做，结果未知的绝不重做", () => {
  test("等锁失败与 SDK 只报「未执行」的提交失败：重做后成功", async () => {
    for (const error of [notExecuted(), lock(), lock("Cannot COMMIT: ")]) {
      let calls = 0;
      expect(await retryAtomicConflict(async () => { if (++calls < 3) throw error; return "written"; })).toBe("written");
      expect(calls).toBe(3);
    }
  });

  test("固定失败最多做 4 次；调用方给的上限更小时以调用方为准", async () => {
    for (const [limit, expected] of [[undefined, 4], [2, 2]] as const) {
      let calls = 0;
      const error = notExecuted();
      await expect(retryAtomicConflict(async () => { calls++; throw error; }, undefined, limit)).rejects.toBe(error);
      expect(calls).toBe(expected);
    }
  });

  test("结果未知、断线、超时、取消和业务拒绝都只做一次", async () => {
    for (const error of [
      new ServerError({ kind: "Internal", message: "Cannot COMMIT: The transaction's commit outcome is unknown; it may or may not have been applied: Failed to resolve lock" }),
      new ServerError({ kind: "Internal", message: "The transaction's commit outcome is unknown, so whether this query was applied is undetermined" }),
      new Error("There was a problem with a transaction: Failed to resolve lock"),
      new Error("WebSocket closed"),
      new QueryError({ kind: "Query", message: "timeout", details: { kind: "TimedOut" } }),
      new QueryError({ kind: "Query", message: "cancelled", details: { kind: "Cancelled" } }),
      new ServerError({ kind: "Thrown", message: "An error occurred: ballot-basis-changed" }),
    ]) {
      let calls = 0;
      await expect(retryAtomicConflict(async () => { calls++; throw error; })).rejects.toBe(error);
      expect(calls).toBe(1);
      expect(isAtomicConflict(error)).toBe(false);
    }
  });

  test("SDK 只抛第一条「未执行」时，仍能取到 COMMIT 给出的真正原因", async () => {
    const first = notExecuted();
    const commit = new QueryError({ kind: "Query", message: "Cannot COMMIT: There was a problem with a transaction: Failed to resolve lock", details: { kind: "NotExecuted" } });
    const chunk = (query: number, error: ServerError) => ({ query, batch: 0, kind: "batched-final" as const, error });
    const source = async function* () { yield chunk(0, first); yield chunk(1, notExecuted()); yield chunk(2, commit); };
    let count = 0;
    for await (const _ of withCommitCause(source() as never)) count += 1;
    expect(count).toBe(3);
    expect(first.cause).toBe(commit);
    expect(first.message).toBe("The query was not executed due to a failed transaction");
  });

  test("重做后仍失败的升级，仍算这个工作区自己的问题", () => {
    expect(isWorkspaceUpgradeFault(notExecuted())).toBe(true);
    expect(isWorkspaceUpgradeFault(new QueryError({ kind: "Query", message: "conflict", details: { kind: "TransactionConflict" } }))).toBe(false);
  });
});
