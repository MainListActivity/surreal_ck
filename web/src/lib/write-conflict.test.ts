import { describe, expect, test } from "bun:test";
import { QueryError, ServerError } from "surrealdb";
import {
  cancelPendingWriteRetries, createBrowserConn, inheritWorkspaceWriteState, setWorkspaceWriteLocked,
  type SurrealConn,
} from "./surreal";
import { conflict, quotaConflict, rollback } from "./write-conflict.fixture";
import { retryConflictedTransaction } from "./quota/transaction-retry";

describe("浏览器写入：只有顶层结构化未提交冲突可以重试", () => {
  test("含首次至多三次、随机退避、失败原样交回，不改输入", async () => {
    for (const [random, delays] of [[0, [100, 250]], [0.999, [199, 499]]] as const) {
      const error = conflict();
      const seen: number[] = [];
      let calls = 0;
      await expect(retryConflictedTransaction(async () => {
        calls++;
        throw error;
      }, { random: () => random, sleep: async (ms) => { seen.push(ms); } })).rejects.toBe(error);
      expect(calls).toBe(3);
      expect(seen).toEqual([...delays]);
      expect(seen.reduce((n, ms) => n + ms, 0)).toBeLessThanOrEqual(2_000);
    }
  });

  test("后台计时器被推迟，或重试回包慢：首个冲突 2s 以后不再尝试", async () => {
    for (const slowTimer of [true, false]) {
      let calls = 0;
      let now = 0;
      await expect(retryConflictedTransaction(async () => {
        if (++calls === 2) now = 1_990;
        throw conflict();
      }, { now: () => now, sleep: async () => { now = slowTimer ? 2_001 : 100; } })).rejects.toThrow();
      expect(calls).toBe(slowTimer ? 1 : 2);
    }
  });

  test("超时、断线、错误文本、cause、条件更新、权限、配额上限均不重试", async () => {
    for (const error of [
      new DOMException("timeout", "TimeoutError"), new Error("WebSocket closed", { cause: conflict() }),
      new QueryError({ kind: "Query", details: { kind: "TimedOut" }, message: "timeout", cause: quotaConflict() }),
      new QueryError({ kind: "Query", details: { kind: "Cancelled" }, message: "cancelled" }),
      new Error("Quota admission conflicted with another transaction"),
      new Error("Cannot COMMIT: Transaction conflict: fixture. This transaction can be retried"),
      new Error("conditional update failed"), new Error("Permission denied"),
      new ServerError({ kind: "Internal", message: "retry", code: -32009 }),
      ...["quota_exceeded", "quota_policy_changed", "quota_conflict"].map((code) =>
        new ServerError({ kind: "Quota", message: "quota", details: { code, retryable: false, details: {} } })),
    ]) {
      let calls = 0;
      await expect(retryConflictedTransaction(async () => { calls++; throw error; })).rejects.toBe(error);
      expect(calls).toBe(1);
    }
  });

  test("等锁失败已整笔回滚：单条写入与整笔事务都重做；结果未知不重做", async () => {
    const lock = (prefix = "") => new ServerError({ kind: "Internal", message: `${prefix}There was a problem with a transaction: Failed to resolve lock` });
    const unknown = new ServerError({ kind: "Internal", message: "Cannot COMMIT: The transaction's commit outcome is unknown; it may or may not have been applied: Failed to resolve lock" });
    let calls = 0;
    expect(await retryConflictedTransaction(async () => { if (++calls === 1) throw lock(); return "saved"; })).toBe("saved");
    expect(calls).toBe(2);
    for (const [error, expected] of [[lock("Cannot COMMIT: "), 2], [unknown, 1]] as const) {
      let batches = 0;
      const db = createBrowserConn({
        status: "connected",
        query: () => ({ responses: async () => ++batches === 1 ? rollback(error) : [{ success: true, result: null }] }),
      } as never);
      const write = db.query("BEGIN TRANSACTION; UPDATE row:one SET n = 1; COMMIT TRANSACTION;");
      if (expected === 1) await expect(write).rejects.toBe(error); else await write;
      expect(batches).toBe(expected);
    }
  });

  test("等锁失败每次要等几秒：第二次仍遇到时还能再试一次，6 秒后不再试", async () => {
    const lock = new ServerError({ kind: "Internal", message: "There was a problem with a transaction: Failed to resolve lock" });
    for (const [wait, expected] of [[2_500, 3], [6_100, 2]] as const) {
      let calls = 0;
      let now = 0;
      await expect(retryConflictedTransaction(async () => { calls++; now += wait; throw lock; },
        { now: () => now, random: () => 0, sleep: async () => {} })).rejects.toBe(lock);
      expect(calls).toBe(expected);
    }
  });

  test("CRUD + 条件 DML：只重放冲突的一笔，条件零命中不重试", async () => {
    const writes: unknown[] = [];
    const data = { title: "保留草稿" };
    const execute = async (value: unknown) => {
      writes.push(value);
      if (writes.length % 2) throw conflict();
      return [];
    };
    const db = createBrowserConn({
      status: "connected",
      create: () => ({ content: execute }), update: () => ({ merge: execute }),
      delete: () => execute("delete"),
      query: (_: string, args: unknown) => ({ collect: () => execute(args) }),
    } as never);
    await db.createRecord("row", data);
    await db.updateRecord("row:one", data);
    await db.deleteRecord("row:two");
    expect(await db.query("UPDATE $id SET value = $value WHERE value = $old; /* redact */", data)).toEqual([]);
    expect(writes).toEqual([data, data, data, data, "delete", "delete", data, data]);
  });

  test("批量写入逐单元重试：已成功行不重放，未决行不补写", async () => {
    const writes: number[] = [];
    const db = createBrowserConn({
      status: "connected", create: () => ({ async content(data: { value: number }) {
        writes.push(data.value);
        if (writes.length === 2) throw conflict();
        if (writes.length === 4) throw new Error("connection closed");
        return [data];
      } }),
    } as never);
    for (const value of [1, 2]) await db.createRecord("item", { value });
    await expect(db.createRecord("item", { value: 3 })).rejects.toThrow("connection closed");
    expect(writes).toEqual([1, 2, 2, 3]);
  });

  test("多语句、任意控制台 SQL、读查询、显式事务的混合回执都只执行一次", async () => {
    const block = "BEGIN TRANSACTION; INSERT INTO tbl $data; COMMIT TRANSACTION;";
    for (const [sql, extra] of [
      ["SELECT * FROM tbl", []], ["CREATE a; CREATE b", []], [block + block, []],
      [block, [{ success: true, result: [] }]], [block, [{ success: false, error: new Error("timeout") }]],
    ] as const) {
      let calls = 0;
      const db = createBrowserConn({ status: "connected", query: () => {
        calls++;
        return { collect: async () => { throw conflict(); }, responses: async () => [...rollback(conflict()), ...extra] };
      } } as never);
      await expect(db.query(sql)).rejects.toThrow();
      expect(calls).toBe(1);
      setWorkspaceWriteLocked(db, false);
      await expect(db.queryRaw("CREATE row")).rejects.toThrow();
      expect(calls).toBe(2);
    }
  });

  test("显式事务：未知响应不能被 earlier conflict 掩盖，第二次结果未知也立即停止", async () => {
    let calls = 0;
    const lost = new Error("connection closed", { cause: conflict() });
    const db = createBrowserConn({ status: "connected", query: () => ({
      responses: async () => {
        if (++calls === 1) return rollback(quotaConflict());
        throw lost;
      },
    }) } as never);
    await expect(db.query("BEGIN TRANSACTION; UPDATE row; COMMIT TRANSACTION;")).rejects.toBe(lost);
    expect(calls).toBe(2);
  });

  test("切库、断线、临时锁写，即使马上解锁也不得在新会话重放", async () => {
    for (const invalidate of [
      (owner: SurrealConn) => { setWorkspaceWriteLocked(owner, true); setWorkspaceWriteLocked(owner, false); },
      (owner: SurrealConn) => cancelPendingWriteRetries(owner),
      (_: SurrealConn, db: SurrealConn) => cancelPendingWriteRetries(db),
    ]) {
      let calls = 0;
      const owner = {} as SurrealConn;
      const db = createBrowserConn({ status: "connected", async delete() {
        calls++;
        setTimeout(() => invalidate(owner, db), 5);
        throw conflict();
      } } as never);
      inheritWorkspaceWriteState(db, owner);
      await expect(db.deleteRecord("row:one")).rejects.toThrow();
      expect(calls).toBe(1);
    }
  });

  test("不默许重放任意回调；内部语句不重试，取消不明或回调自己抛错均不重放", async () => {
    for (const mode of ["opaque", "uncancelled", "business", "confirmed"]) {
      let attempts = 0;
      let creates = 0;
      const db = createBrowserConn({ status: "connected", async beginTransaction() {
        attempts++;
        return {
          create: () => ({ async content() {
            creates++;
            if (attempts === 1 && mode !== "opaque") throw conflict();
            return [{}];
          } }),
          async cancel() { if (mode === "uncancelled") throw new Error("connection closed"); },
          async commit() { if (mode === "opaque") throw conflict(); },
        };
      } } as never);
      const write = db.transaction(async tx => {
        if (mode === "business") throw conflict();
        await tx.createRecord("row", { value: 1 });
      }, mode === "opaque" ? undefined : { retryConflicts: true });
      if (mode === "confirmed") await write;
      else await expect(write).rejects.toThrow();
      expect(attempts).toBe(mode === "confirmed" ? 2 : 1);
      expect(creates).toBe(mode === "business" ? 0 : attempts);
    }
  });
});
