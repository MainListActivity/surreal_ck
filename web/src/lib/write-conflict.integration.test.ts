import { expect, test } from "bun:test";
import { isRetryableConflict, Surreal } from "surrealdb";
import { createBrowserConn } from "./surreal";

const local = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");

local("真实 fork：交错写同一行，输家仅重做未提交事务；成功但回包丢失不再写", async () => {
  const endpoint = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:18000/rpc";
  if (!/^ws:\/\/127\.0\.0\.1:\d+\/rpc$/.test(endpoint)) throw new Error("仅使用本机隔离数据库");
  const options = {
    namespace: "main",
    database: "retry_" + crypto.randomUUID().replaceAll("-", ""),
    authentication: {
      username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
      password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
    },
    reconnect: false,
  } as const;
  const a = new Surreal(), b = new Surreal();
  try {
    await Promise.all([a.connect(endpoint, options), b.connect(endpoint, options)]);
    await a.query("DEFINE NAMESPACE IF NOT EXISTS main; DEFINE DATABASE " + options.database +
      "; DEFINE TABLE counter SCHEMALESS; DEFINE TABLE receipt SCHEMALESS;" +
      " CREATE counter:one SET applied = 0, contender = 0;").collect();
    const conflicts: boolean[] = [];
    let attempts = 0;
    const primary = a.beginTransaction.bind(a);
    let dropAck = false;
    // 数据库实际执行 BEGIN / COMMIT；只在第二个场景模拟 COMMIT 成功但回包丢失。
    const conn = createBrowserConn({ status: "connected", async beginTransaction() {
      attempts++;
      const tx = await primary();
      const commit = tx.commit.bind(tx);
      tx.commit = async () => {
        try {
          await commit();
        } catch (error) {
          conflicts.push(isRetryableConflict(error));
          throw error;
        }
        if (dropAck) throw new DOMException("ack lost", "TimeoutError");
      };
      return tx;
    } } as never);
    let signal!: () => void;
    const pending = new Promise<void>(resolve => { signal = resolve; });
    const competitor = pending.then(() => b.query("UPDATE counter:one SET contender += 1").collect());
    const write = () => conn.transaction(async tx => {
      await tx.query("UPDATE counter:one SET applied += 1");
      await tx.createRecord("receipt", { source: "primary" }); // 无固定 ID，重放不能靠去重掩盖。
      signal();
      await competitor;
    }, { retryConflicts: true });

    await write();
    expect(conflicts).toEqual([true]);
    expect(attempts).toBe(2);
    const read = () => b.query("SELECT applied, contender FROM counter:one; SELECT source FROM receipt;").collect();
    expect(await read()).toEqual([[{ applied: 1, contender: 1 }], [{ source: "primary" }]]);
    dropAck = true;
    await expect(write()).rejects.toThrow("ack lost");
    expect(attempts).toBe(3);
    expect(await read()).toEqual([[{ applied: 2, contender: 1 }], [{ source: "primary" }, { source: "primary" }]]);
  } finally {
    await Promise.allSettled([a.close(), b.close()]);
  }
}, 30_000);
