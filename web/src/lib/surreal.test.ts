import { describe, expect, test } from "bun:test";
import { Table } from "surrealdb";
import { createBrowserConn, createSurrealClient, setWorkspaceWriteLocked, type SurrealConn, type SurrealConnectInput } from "./surreal";

type ConnectCall = { url: string; opts: unknown };

function fakeSurreal(overrides: Partial<SurrealConn> = {}) {
  const connectCalls: ConnectCall[] = [];
  const authenticateCalls: string[] = [];
  const useCalls: unknown[] = [];
  let closed = false;
  let sessionDb: string | undefined;
  let status: SurrealConn["status"] = "disconnected";

  let conn: SurrealConn;
  conn = {
    get status() {
      return status;
    },
    async connect(url, opts) {
      connectCalls.push({ url: String(url), opts });
      status = "connected";
      return true;
    },
    async authenticate(token) {
      authenticateCalls.push(token);
      try {
        sessionDb = (JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { db?: string }).db ?? sessionDb;
      } catch { /* 非 JWT 不改变会话 */ }
      return {};
    },
    async use(what) {
      useCalls.push(what);
      return what ?? { namespace: null, database: null };
    },
    async close() {
      closed = true;
      status = "disconnected";
      return true;
    },
    subscribe() {
      return () => {};
    },
    query(sql: string) {
      if (typeof sql === "string" && sql.includes("session::db()")) {
        return Promise.resolve([{ ns: "main", db: sessionDb }]);
      }
      return Promise.resolve([]);
    },
    queryRaw() {
      return Promise.resolve([]);
    },
    liveTable() {
      return Promise.resolve(() => {});
    },
    updateRecord(_id, patch) {
      return Promise.resolve(patch);
    },
    createRecord(_table, data) {
      return Promise.resolve(data);
    },
    transaction(run) {
      return run(conn);
    },
    ...overrides,
  };

  return {
    conn,
    connectCalls,
    authenticateCalls,
    useCalls,
    get closed() {
      return closed;
    },
    setStatus(next: SurrealConn["status"]) {
      status = next;
    },
  };
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const fakeJwt = (claims: Record<string, unknown>) =>
  `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}.sig`;
const scopedJwt = (db: string) => fakeJwt({ sub: "user-1", ns: "main", db, ac: "admin", RL: ["Owner"] });

const input: SurrealConnectInput = {
  url: "ws://localhost:8000/rpc",
  rawToken: scopedJwt("ws_a1b2c3d4e5f6"),
  namespace: "main",
  dbName: "ws_a1b2c3d4e5f6",
};

describe("SurrealDB 浏览器直连客户端", () => {
  test("connectSurreal 不做认证前 use，直接显式 authenticate scoped raw token", async () => {
    const fake = fakeSurreal();
    const client = createSurrealClient({ factory: () => fake.conn });

    const connected = await client.connectSurreal(input);

    expect(fake.connectCalls).toHaveLength(1);
    expect(fake.connectCalls[0].url).toBe("ws://localhost:8000/rpc");
    expect(fake.connectCalls[0].opts).toMatchObject({
      reconnect: false,
      pingInterval: 30_000,
      pongTimeout: 30_000,
    });
    expect(fake.useCalls).toEqual([]);
    expect(fake.connectCalls[0].opts).not.toHaveProperty("authentication");
    expect(fake.authenticateCalls).toEqual([input.rawToken]);
    expect(connected.status).toBe("connected");
    expect(client.getSurreal()).toBe(connected);
  });

  test("authenticate 失败时关闭新连接且不暴露为当前连接", async () => {
    const fake = fakeSurreal({
      async authenticate() {
        throw new Error("There was a problem with authentication");
      },
    });
    const client = createSurrealClient({ factory: () => fake.conn });

    await expect(client.connectSurreal(input)).rejects.toThrow("authentication");

    expect(fake.closed).toBe(true);
    expect(() => client.getSurreal()).toThrow("Surreal not connected");
  });

  test("切换 workspace 时先 close 旧连接再连新连接，getSurreal 指向最新", async () => {
    const first = fakeSurreal();
    const second = fakeSurreal();
    const conns = [first.conn, second.conn];
    const client = createSurrealClient({ factory: () => conns.shift()! });

    await client.connectSurreal(input);
    const order: string[] = [];
    first.conn.close = async () => {
      order.push("close-old");
      return true;
    };
    const originalConnect = second.conn.connect;
    second.conn.connect = async (url, opts) => {
      order.push("connect-new");
      return originalConnect(url, opts);
    };

    const next = await client.connectSurreal({ ...input, dbName: "ws_999", rawToken: scopedJwt("ws_999") });

    expect(order).toEqual(["close-old", "connect-new"]);
    expect(next.status).toBe("connected");
    expect(client.getSurreal()).toBe(next);
    expect(second.useCalls).toEqual([]);
  });

  test("旧连接 close 悬挂时切换 workspace 有界，不再卡死", async () => {
    const first = fakeSurreal({
      close: () => new Promise<never>(() => {}),
    });
    const second = fakeSurreal();
    const conns = [first.conn, second.conn];
    const client = createSurrealClient({ factory: () => conns.shift()! });

    await client.connectSurreal(input);
    const started = performance.now();
    const next = await client.connectSurreal({ ...input, dbName: "ws_999", rawToken: scopedJwt("ws_999") });

    expect(next.status).toBe("connected");
    expect(client.getSurreal()).toBe(next);
    expect(performance.now() - started).toBeLessThan(1_800);
  });

  test("url 为空（VITE_SURREAL_URL 缺失）时抛可诊断错误且不调 factory", async () => {
    let factoryCalled = false;
    const client = createSurrealClient({
      factory: () => {
        factoryCalled = true;
        return fakeSurreal().conn;
      },
    });

    await expect(
      client.connectSurreal({ ...input, url: "" }),
    ).rejects.toThrow("VITE_SURREAL_URL");
    await expect(
      client.connectSurreal({ ...input, url: undefined as unknown as string }),
    ).rejects.toThrow("VITE_SURREAL_URL");
    expect(factoryCalled).toBe(false);
    expect(() => client.getSurreal()).toThrow("Surreal not connected");
  });

  test("未连接时 getSurreal 抛错；closeSurreal 后又抛错且旧连接被 close", async () => {
    const fake = fakeSurreal();
    const client = createSurrealClient({ factory: () => fake.conn });

    expect(() => client.getSurreal()).toThrow("Surreal not connected");

    const connected = await client.connectSurreal(input);
    expect(client.getSurreal()).toBe(connected);

    await client.closeSurreal();
    expect(fake.closed).toBe(true);
    expect(() => client.getSurreal()).toThrow("Surreal not connected");
  });
});

describe("浏览器 adapter 的 query / liveTable 透传", () => {
  test("query 把 SurrealQL + bindings 透传给底层 driver 并返回首个结果集", async () => {
    const calls: Array<{ sql: string; bindings: unknown }> = [];
    const rows = [{ id: "ent_x:1", a: 1 }];
    // 模拟 driver：query(sql, bindings).collect() → [resultSet0, ...]
    const rawDriver = {
      query(sql: string, bindings?: Record<string, unknown>) {
        calls.push({ sql, bindings });
        return {
          collect: async () => [rows],
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    const result = await conn.query<{ id: string; a: number }>(
      "SELECT * FROM ent_x WHERE a = $a",
      { a: 1 },
    );

    expect(calls).toEqual([{ sql: "SELECT * FROM ent_x WHERE a = $a", bindings: { a: 1 } }]);
    expect(result).toBe(rows);
  });

  test("事务失败保留真正的权限错误，不被回滚占位错误掩盖", async () => {
    const permissionError = new Error("Not enough permissions to perform this action");
    const rawDriver = {
      query: () => ({
        collect: async () => { throw new Error("The query was not executed due to a failed transaction"); },
        responses: async () => [
          { success: false, error: new Error("The query was not executed due to a failed transaction") },
          { success: false, error: permissionError },
        ],
      }),
    };
    const conn = createBrowserConn(rawDriver as never);
    await expect(conn.query("BEGIN TRANSACTION; DEFINE TABLE example; COMMIT TRANSACTION;")).rejects.toBe(permissionError);
  });

  test("queryRaw 返回所有语句结果", async () => {
    const calls: string[] = [];
    const firstRows = [{ id: "workbook:1" }];
    const info = { tables: { workbook: "DEFINE TABLE workbook" } };
    const rawDriver = {
      query(sql: string) {
        calls.push(sql);
        return {
          collect: async () => [firstRows, info],
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    await expect(conn.queryRaw("INFO FOR DB;")).rejects.toThrow("workspace-read-only");
    setWorkspaceWriteLocked(conn, false);
    const result = await conn.queryRaw("SELECT * FROM workbook LIMIT 1; INFO FOR DB;");

    expect(calls).toEqual(["SELECT * FROM workbook LIMIT 1; INFO FOR DB;"]);
    expect(result).toEqual([firstRows, info]);
  });

  test("只读工作区停用任意控制台查询和显式写入，但保留读查询并可原地恢复", async () => {
    const conn = createBrowserConn({ query: () => ({ collect: async () => [[{ id: "workbook:1" }]] }) } as never);
    setWorkspaceWriteLocked(conn, true);
    await expect(conn.queryRaw("UPDATE workbook SET name = 'new'")).rejects.toThrow("workspace-read-only");
    await expect(conn.deleteRecord("workbook:1")).rejects.toThrow("workspace-read-only");
    expect(await conn.query("SELECT * FROM workbook")).toEqual([{ id: "workbook:1" }]);
    setWorkspaceWriteLocked(conn, false);
    expect(await conn.queryRaw("INFO FOR DB")).toEqual([[{ id: "workbook:1" }]]);
  });

  test("query 日志开启时成功查询不打印日志", async () => {
    const infos: unknown[] = [];
    const warns: unknown[] = [];
    const rawDriver = {
      query() {
        return {
          collect: async () => [[{ id: "ent_x:1" }]],
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never, {
      enabled: true,
      logger: { info: (...args) => infos.push(args), warn: (...args) => warns.push(args) },
    });
    await conn.query("SELECT *\nFROM ent_x WHERE id = $id", { id: "ent_x:1" });

    expect(infos).toEqual([]);
    expect(warns).toEqual([]);
  });

  test("query 日志开启时失败查询只打印一条错误日志", async () => {
    const warns: unknown[] = [];
    const rawDriver = {
      query() {
        return {
          collect: async () => {
            throw new Error("permission denied");
          },
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never, {
      enabled: true,
      logger: { info: () => undefined, warn: (...args) => warns.push(args) },
    });

    await expect(conn.query("SELECT *\nFROM ent_x WHERE id = $id", { id: "ent_x:1" })).rejects.toThrow(
      "permission denied",
    );

    expect(warns).toHaveLength(1);
    expect(warns[0]).toEqual([
      "[surrealdb:query:error]",
      expect.objectContaining({
        source: "browser",
        scope: undefined,
        sql: "SELECT * FROM ent_x WHERE id = $id",
        params: { id: "ent_x:1" },
        response: { status: "THROWN" },
        error: "permission denied",
      }),
    ]);
  });

  test("liveTable 用 Table 包裹表名并等待订阅对象，回调收到 action/value", async () => {
    const subscriptions: unknown[] = [];
    let captured: ((msg: { action: string; value: unknown }) => void) | null = null;
    let unsubscribed = false;
    const rawDriver = {
      live(what: unknown) {
        subscriptions.push(what);
        return Promise.resolve({
          subscribe(handler: (msg: { action: string; value: unknown }) => void) {
            captured = handler;
            return () => {
              unsubscribed = true;
            };
          },
        });
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    const received: Array<{ action: string; value: Record<string, unknown> }> = [];
    const off = await conn.liveTable("ent_x", (msg) => received.push(msg));

    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toBeInstanceOf(Table);
    expect(String(subscriptions[0])).toBe("ent_x");
    captured?.({ action: "CREATE", value: { id: "ent_x:1" } });
    expect(received).toEqual([{ action: "CREATE", value: { id: "ent_x:1" } }]);
    captured?.({ action: "UPDATE", value: ["event-1", { id: "ent_x:1" }] });
    expect(received[1]).toEqual({ action: "UPDATE", eventId: "event-1", value: { id: "ent_x:1" } });

    off();
    expect(unsubscribed).toBe(true);
  });

  test("updateRecord 用 StringRecordId 包裹 id 并 MERGE patch，返回更新后的记录", async () => {
    const calls: Array<{ id: unknown; patch: unknown }> = [];
    const rawDriver = {
      update(id: unknown) {
        return {
          async merge(patch: unknown) {
            calls.push({ id, patch });
            return { id: "ent_x:1", a: 9 };
          },
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    const updated = await conn.updateRecord("ent_x:1", { a: 9 });

    expect(calls).toHaveLength(1);
    expect(String(calls[0].id)).toBe("ent_x:1");
    expect(calls[0].patch).toEqual({ a: 9 });
    expect(updated).toEqual({ id: "ent_x:1", a: 9 });
  });

  test("createRecord 在指定表 content 数据，返回新建记录", async () => {
    const calls: Array<{ table: unknown; data: unknown }> = [];
    const rawDriver = {
      create(table: unknown) {
        return {
          async content(data: unknown) {
            calls.push({ table, data });
            return [{ id: "ent_x:new", a: 1 }];
          },
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    const created = await conn.createRecord("ent_x", { a: 1 });

    expect(calls).toHaveLength(1);
    expect(String(calls[0].table)).toBe("ent_x");
    expect(calls[0].data).toEqual({ a: 1 });
    expect(created).toEqual({ id: "ent_x:new", a: 1 });
  });

  test("deleteRecord 用 StringRecordId 包裹 id 并删除", async () => {
    const calls: unknown[] = [];
    const rawDriver = {
      async delete(id: unknown) {
        calls.push(id);
        return { id: "ent_x:1" };
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    await conn.deleteRecord("ent_x:1");

    expect(calls).toHaveLength(1);
    expect(String(calls[0])).toBe("ent_x:1");
  });

  test("transaction 用 SDK transaction writer 执行写入，成功后 commit", async () => {
    const calls: Array<{ id: unknown; patch: unknown }> = [];
    let committed = false;
    let cancelled = false;
    const rawDriver = {
      async beginTransaction() {
        return {
          update(id: unknown) {
            return {
              async merge(patch: unknown) {
                calls.push({ id, patch });
                return { id: "ent_x:1", a: 2 };
              },
            };
          },
          create() {
            throw new Error("create should not be called");
          },
          async commit() {
            committed = true;
          },
          async cancel() {
            cancelled = true;
          },
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    await conn.transaction(async (tx) => {
      await tx.updateRecord("ent_x:1", { a: 2 });
    });

    expect(calls).toHaveLength(1);
    expect(String(calls[0].id)).toBe("ent_x:1");
    expect(calls[0].patch).toEqual({ a: 2 });
    expect(committed).toBe(true);
    expect(cancelled).toBe(false);
  });

  test("transaction 内写入失败时 cancel 且不 commit", async () => {
    let committed = false;
    let cancelled = false;
    const rawDriver = {
      async beginTransaction() {
        return {
          update() {
            return {
              async merge() {
                throw new Error("write failed");
              },
            };
          },
          create() {
            throw new Error("create should not be called");
          },
          async commit() {
            committed = true;
          },
          async cancel() {
            cancelled = true;
          },
        };
      },
    };

    const conn = createBrowserConn(rawDriver as never);
    await expect(conn.transaction(async (tx) => {
      await tx.updateRecord("ent_x:1", { a: 2 });
    })).rejects.toThrow("write failed");

    expect(committed).toBe(false);
    expect(cancelled).toBe(true);
  });

  test("撤销事务在写入前以及提交前复核当前连接状态，读事务仍可用", async () => {
    const calls: string[] = [];
    const conn = createBrowserConn({
      async beginTransaction() {
        calls.push("begin");
        return {
          query(sql: string) {
            calls.push(sql);
            return { collect: async () => [[{ id: "row:1" }]] };
          },
          async commit() { calls.push("commit"); },
          async cancel() { calls.push("cancel"); },
        };
      },
    } as never);
    const undo = () => conn.transaction(async (tx) => {
      await tx.query("DELETE row:1");
      setWorkspaceWriteLocked(conn, true);
    });
    setWorkspaceWriteLocked(conn, true);
    await expect(undo()).rejects.toThrow("workspace-read-only");
    expect(calls).toEqual([]);
    setWorkspaceWriteLocked(conn, false);
    await expect(undo()).rejects.toThrow("workspace-read-only");
    expect(calls).toEqual(["begin", "DELETE row:1", "cancel"]);
    expect(await conn.readTransaction((tx) => tx.query("SELECT * FROM row"))).toEqual([{ id: "row:1" }]);
    expect(calls.slice(3)).toEqual(["begin", "SELECT * FROM row", "cancel"]);
  });
});

test("提前握手不验票或暴露连接，正式进入仅认证一次，消费后取消不关连接", async () => {
  const f = fakeSurreal();
  const client = createSurrealClient({ factory: () => f.conn });
  const cancel = client.prepareTransport(input.url);
  await Promise.resolve();
  expect(f.authenticateCalls).toEqual([]);
  expect(f.useCalls).toEqual([]);
  expect(() => client.getSurreal()).toThrow();
  await client.connectSurreal(input);
  cancel();
  expect(f.connectCalls).toHaveLength(1);
  expect(f.authenticateCalls).toEqual([input.rawToken]);
  expect(f.closed).toBe(false);
  await client.closeSurreal();
  expect(f.closed).toBe(true);
});

test("提前握手地址不符时关闭并重新连接，失效预连接不接收用户票", async () => {
  const old = fakeSurreal(), current = fakeSurreal();
  const list = [old, current];
  const client = createSurrealClient({ factory: () => list.shift()!.conn });
  client.prepareTransport(input.url + "/other");
  await client.connectSurreal(input);
  expect(old.closed).toBe(true);
  expect(old.authenticateCalls).toEqual([]);
  expect(current.authenticateCalls).toEqual([input.rawToken]);
  await client.closeSurreal();
});
