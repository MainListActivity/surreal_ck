import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { NotFoundError, Surreal } from "surrealdb";
import { createRootSessionPool, RootSessionOpenTimeout, withScopedRootSessions, type RootDatabaseSession } from "./root-session-pool";

class FakeSession implements RootDatabaseSession {
  readonly useCalls: Array<{ namespace: string; database: string }> = [];
  closed = false;
  queryError?: unknown;

  constructor(readonly id: number) {}

  async use(scope: { namespace: string; database: string }): Promise<void> {
    this.useCalls.push(scope);
  }

  async closeSession(): Promise<void> {
    this.closed = true;
  }

  async query(): Promise<unknown[]> {
    if (this.queryError) throw this.queryError;
    return [];
  }
}

describe("root session pool", () => {
  test("reuses sessions by namespace/database and only initializes each once", async () => {
    const sessions: FakeSession[] = [];
    const pool = createRootSessionPool({
      async newSession() {
        const session = new FakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    });

    const first = await pool.get("ws_alpha", "main");
    const second = await pool.get("ws_alpha", "main");

    expect(second).toBe(first);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.useCalls).toEqual([{ namespace: "main", database: "ws_alpha" }]);
  });

  test("evicts least-recently-used sessions after the configured limit", async () => {
    const sessions: FakeSession[] = [];
    const pool = createRootSessionPool(
      {
        async newSession() {
          const session = new FakeSession(sessions.length);
          sessions.push(session);
          return session;
        },
      },
      { maxSessions: 20 },
    );

    for (let index = 0; index < 20; index += 1) {
      await pool.get(`ws_${index}`, "main");
    }
    const hotSession = await pool.get("ws_0", "main");
    await pool.get("ws_20", "main");

    expect(pool.size()).toBe(20);
    expect(hotSession.closed).toBe(false);
    expect(sessions[1]?.closed).toBe(true);
    expect(sessions[20]?.closed).toBe(false);
  });

  test("expires a shared pending fork, retries it and closes the late session without using it", async () => {
    const fork = Promise.withResolvers<FakeSession>();
    const late = new FakeSession(0);
    const replacement = new FakeSession(1);
    let attempts = 0;
    const pool = createRootSessionPool({ newSession: async () => ++attempts === 1 ? fork.promise : replacement },
      { openTimeoutMs: 15 });

    const results = await Promise.allSettled([pool.get("ws_test", "main"), pool.get("ws_test", "main")]);
    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", reason: expect.any(RootSessionOpenTimeout) });
    }
    expect(attempts).toBe(1);
    expect(pool.size()).toBe(0);
    expect(await pool.get("ws_test", "main")).toBe(replacement);
    fork.resolve(late);
    await Bun.sleep(0);
    expect(late.closed).toBe(true);
    expect(late.useCalls).toEqual([]);
  });

  test("structured Session NotFound evicts only the vanished cached session", async () => {
    const sessions: FakeSession[] = [];
    const pool = createRootSessionPool({
      async newSession() {
        const session = new FakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    });
    const first = await pool.get("ws_restarted", "main");
    const missing = Object.create(NotFoundError.prototype) as { details: { kind: string } };
    Object.defineProperty(missing, "details", { value: { kind: "Session" } });
    first.queryError = missing;
    await expect(first.query().catch(error => { throw error; })).rejects.toBe(missing);

    const replacement = await pool.get("ws_restarted", "main");
    expect(replacement).not.toBe(first);
    expect(first.closed).toBe(true);
    expect(pool.size()).toBe(1);

    first.queryError = missing;
    await expect(first.query()).rejects.toBe(missing);
    expect(replacement.closed).toBe(false);
    expect(pool.size()).toBe(1);
  });

  test("message-only Session not found does not claim an SDK write was unexecuted", async () => {
    const sessions: FakeSession[] = [];
    const pool = createRootSessionPool({
      async newSession() {
        const session = new FakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    });
    const first = await pool.get("ws_message_only", "main");
    first.queryError = new Error("Session not found");
    await expect(first.query().catch(error => { throw error; })).rejects.toThrow("Session not found");
    // Cache invalidation may occur for a confirmed textual disappearance, but
    // no code path retries the original write here.
    expect(first.closed).toBe(true);
  });

  test("real SDK session retains the full Query surface through the pool", async () => {
    const port = 24000 + Math.floor(Math.random() * 10000);
    const password = crypto.randomUUID();
    const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
    const proc = Bun.spawn(
      [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "root", "--pass", password, "memory"],
      { stdout: "ignore", stderr: "ignore" },
    );
    const opened: Surreal[] = [];
    const waitReady = async () => {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
        } catch { /* startup */ }
        await Bun.sleep(50);
      }
      throw new Error("local SurrealDB did not become ready");
    };
    try {
      await waitReady();
      const pool = createRootSessionPool({
        async newSession() {
          const db = new Surreal();
          opened.push(db);
          await db.connect(`ws://127.0.0.1:${port}/rpc`, { reconnect: false });
          await db.signin({ username: "root", password });
          Object.defineProperty(db, "closeSession", { value: () => db.close(), configurable: true });
          return db as unknown as RootDatabaseSession;
        },
      });
      const session = await pool.get("_system", "main") as unknown as Surreal;
      const q = session.query("RETURN 42");
      expect(typeof q.collect).toBe("function");
      expect(typeof q.responses).toBe("function");
      expect(typeof q.json().collect).toBe("function");
      expect(typeof q.retry().collect).toBe("function");
      expect(typeof q.stream).toBe("function");
      expect((await q.collect())[0]).toBe(42);
      expect((await session.query("RETURN 7"))[0]).toBe(7);
      await pool.closeAll();
    } finally {
      await Promise.allSettled(opened.map(db => db.close()));
      proc.kill();
      await proc.exited;
    }
  }, 120_000);

  test("a pending oldest session does not delay acquisition of a healthy session", async () => {
    const fork = Promise.withResolvers<FakeSession>();
    const healthy = new FakeSession(1);
    let attempts = 0;
    const pool = createRootSessionPool({ newSession: async () => ++attempts === 1 ? fork.promise : healthy },
      { maxSessions: 1 });
    const pending = pool.get("ws_stalled", "main");
    try {
      expect(await pool.get("ws_healthy", "main")).toBe(healthy);
      expect(pool.size()).toBe(1);
    } finally {
      fork.resolve(new FakeSession(0));
      await pending;
    }
  });
});

describe("scoped root sessions", () => {
  test("bounds a stalled database selection and cleanup", async () => {
    const session = new FakeSession(0);
    const use = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const closeStarted = Promise.withResolvers<void>();
    session.use = () => use.promise;
    session.closeSession = () => { closeStarted.resolve(); return closing.promise; };

    await expect(withScopedRootSessions({ newSession: async () => session },
      get => get("ws_test", "main"), { openTimeoutMs: 15, closeTimeoutMs: 10 })).rejects.toBeInstanceOf(RootSessionOpenTimeout);
    await closeStarted.promise;
    use.resolve();
    closing.resolve();
  });

  test("does not hang in finally when closing a successfully acquired session stalls", async () => {
    const session = new FakeSession(0);
    const closing = Promise.withResolvers<void>();
    session.closeSession = () => closing.promise;
    await expect(withScopedRootSessions({ newSession: async () => session },
      get => get("ws_test", "main"), { closeTimeoutMs: 15 })).resolves.toBe(session);
    closing.resolve();
  });

  test("keeps both database sessions open while unrelated traffic churns the pool", async () => {
    const sessions: FakeSession[] = [];
    const source = {
      async newSession() {
        const session = new FakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    };
    const pool = createRootSessionPool(source, { maxSessions: 2 });

    const result = await withScopedRootSessions(source, async (get) => {
      const system = await get("_system", "main");
      const workspace = await get("ws_new", "main");
      for (const database of ["ws_a", "ws_b", "ws_c"]) {
        await pool.get(database, "main");
      }
      expect(system.closed).toBe(false);
      expect(workspace.closed).toBe(false);
      expect(system.useCalls).toEqual([{ namespace: "main", database: "_system" }]);
      expect(workspace.useCalls).toEqual([{ namespace: "main", database: "ws_new" }]);
      return "created";
    });

    expect(result).toBe("created");
    expect(sessions.map((session) => session.closed)).toEqual([true, true, true, false, false]);
  });

  test("does not evict a pinned session while an external request is pending", async () => {
    const sessions: FakeSession[] = [];
    const evictions: Array<{ database: string; inUse: boolean }> = [];
    const pool = createRootSessionPool({
      async newSession() {
        const session = new FakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    }, { maxSessions: 20, onEvict: ({ database, inUse }) => evictions.push({ database, inUse }) });

    await pool.withPinned("_system", "main", async system => {
      // 模拟 Paddle 等外部请求，期间其他工作区持续取会话。
      await Promise.all(Array.from({ length: 20 }, (_, index) => pool.get(`ws_external_${index}`, "main")));
      await system.use({ namespace: "main", database: "_system" });
    });

    expect(sessions[0]?.closed).toBe(false);
    expect(evictions.some(event => event.database === "_system")).toBe(false);
    expect(evictions.every(event => event.inUse === false)).toBe(true);
  });

  test("does not drop a healthy session when withPinned callback throws", async () => {
    const sessions: FakeSession[] = [];
    const pool = createRootSessionPool({
      async newSession() {
        const session = new FakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    }, { maxSessions: 1 });

    const err = new Error("business failure");
    await expect(pool.withPinned("_system", "main", async () => {
      throw err;
    })).rejects.toBe(err);

    expect(pool.size()).toBe(1);
    expect(sessions[0]?.closed).toBe(false);
    expect(await pool.get("_system", "main")).toBe(sessions[0]);
    await pool.get("ws_next", "main");
    expect(pool.size()).toBe(1);
    expect(sessions[0]?.closed).toBe(true);
  });

  test("releases pinned sessions after churn so pool size falls back within limit", async () => {
    const sessions: FakeSession[] = [];
    const evictions: Array<{ database: string; namespace: string; poolSize: number; inUse: boolean }> = [];
    const pool = createRootSessionPool({
      async newSession() {
        const session = new FakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    }, { maxSessions: 3, onEvict: event => evictions.push(event) });

    const gate = Promise.withResolvers<void>();
    const pinnedRuns = Array.from({ length: 6 }, (_, index) =>
      pool.withPinned(`ws_pin_${index}`, "main", async () => {
        await gate.promise;
      }),
    );
    await Bun.sleep(5);
    expect(pool.size()).toBe(6);
    expect(sessions.every(session => !session.closed)).toBe(true);

    gate.resolve();
    await Promise.all(pinnedRuns);
    expect(pool.size()).toBe(3);
    expect(sessions.filter(session => session.closed)).toHaveLength(3);
    expect(evictions).toHaveLength(3);
    expect(evictions.every(event => event.namespace === "main" && event.inUse === false && event.poolSize > 3)).toBe(true);
  });

  test("protects sessions during in-flight query methods and transactions while preserving Query surface", async () => {
    type DeferredQuery = {
      collect(): Promise<unknown>;
      responses(): Promise<unknown>;
      json(): DeferredQuery;
      retry(): DeferredQuery;
      signal(): DeferredQuery;
      stream(): AsyncIterable<unknown>;
      // oxlint-disable-next-line no-thenable -- intentionally mirrors SDK DispatchedPromise
      then: Promise<unknown>["then"];
      catch: Promise<unknown>["catch"];
      finally: Promise<unknown>["finally"];
    };
    const makeDeferredQuery = (deferred: PromiseWithResolvers<unknown>, onDispatch: () => void) => {
      let dispatched: Promise<unknown> | undefined;
      const ensure = () => {
        if (!dispatched) {
          onDispatch();
          dispatched = deferred.promise;
        }
        return dispatched;
      };
      const shape: DeferredQuery = {
        collect: () => ensure(),
        responses: () => ensure(),
        json: () => shape,
        retry: () => shape,
        signal: () => shape,
        async *stream() {
          yield await ensure();
        },
        // oxlint-disable-next-line no-thenable -- intentionally mirrors SDK DispatchedPromise
        then: (onF, onR) => ensure().then(onF, onR),
        catch: (onR) => ensure().catch(onR),
        finally: (onFinally) => ensure().finally(onFinally),
      };
      return shape;
    };

    class QueryableFakeSession extends FakeSession {
      dispatches = 0;
      pending = Promise.withResolvers<unknown>();
      txPending = Promise.withResolvers<void>();
      txCommitted = false;
      txCancelled = false;

      query() {
        return makeDeferredQuery(this.pending, () => {
          this.dispatches += 1;
        });
      }

      async beginTransaction() {
        return {
          commit: async () => {
            await this.txPending.promise;
            this.txCommitted = true;
          },
          cancel: async () => {
            await this.txPending.promise;
            this.txCancelled = true;
          },
        };
      }
    }

    const sessions: QueryableFakeSession[] = [];
    const pool = createRootSessionPool({
      async newSession() {
        const session = new QueryableFakeSession(sessions.length);
        sessions.push(session);
        return session;
      },
    }, { maxSessions: 2 });

    const s0 = await pool.get("_system", "main");
    const q = s0.query();
    expect(typeof q.collect).toBe("function");
    expect(typeof q.responses).toBe("function");
    expect(typeof q.json().collect).toBe("function");
    expect(typeof q.retry().collect).toBe("function");
    expect(typeof q.signal().collect).toBe("function");

    const collectPromise = q.json().retry().signal().collect();
    const awaitPromise = q;
    const hold = Promise.withResolvers<void>();
    const hold1 = pool.withPinned("ws_1", "main", async () => { await hold.promise; });
    const hold2 = pool.withPinned("ws_2", "main", async () => { await hold.promise; });
    await Bun.sleep(5);
    expect(pool.size()).toBe(3);
    expect(s0.closed).toBe(false);
    expect(s0.dispatches).toBe(1);

    s0.pending.resolve([[{ ok: true }]]);
    expect(await collectPromise).toEqual([[{ ok: true }]]);
    expect(await awaitPromise).toEqual([[{ ok: true }]]);
    await Bun.sleep(0);
    expect(s0.dispatches).toBe(1);
    expect(s0.closed).toBe(true);
    expect(pool.size()).toBe(2);
    hold.resolve();
    await Promise.all([hold1, hold2]);

    const sResp = await pool.get("ws_resp", "main");
    sResp.pending = Promise.withResolvers<unknown>();
    const respPromise = sResp.query().responses();
    const respHold = Promise.withResolvers<void>();
    const rHold1 = pool.withPinned("ws_r1", "main", async () => { await respHold.promise; });
    const rHold2 = pool.withPinned("ws_r2", "main", async () => { await respHold.promise; });
    await Bun.sleep(5);
    expect(pool.size()).toBe(3);
    expect(sResp.closed).toBe(false);
    sResp.pending.resolve([[{ ok: "resp" }]]);
    expect(await respPromise).toEqual([[{ ok: "resp" }]]);
    await Bun.sleep(0);
    expect(sResp.closed).toBe(true);
    expect(pool.size()).toBe(2);
    respHold.resolve();
    await Promise.all([rHold1, rHold2]);

    const sStream = await pool.get("ws_stream", "main");
    sStream.pending = Promise.withResolvers<unknown>();
    const streamTask = (async () => {
      const items: unknown[] = [];
      for await (const item of sStream.query().stream()) items.push(item);
      return items;
    })();
    await Bun.sleep(0);
    const streamHold = Promise.withResolvers<void>();
    const sHold1 = pool.withPinned("ws_s1", "main", async () => { await streamHold.promise; });
    const sHold2 = pool.withPinned("ws_s2", "main", async () => { await streamHold.promise; });
    await Bun.sleep(5);
    expect(pool.size()).toBe(3);
    expect(sStream.closed).toBe(false);
    sStream.pending.resolve("chunk");
    expect(await streamTask).toEqual(["chunk"]);
    await Bun.sleep(0);
    expect(sStream.closed).toBe(true);
    expect(pool.size()).toBe(2);
    streamHold.resolve();
    await Promise.all([sHold1, sHold2]);

    const sTx = await pool.get("ws_tx", "main");
    const tx = await sTx.beginTransaction();
    const txHold = Promise.withResolvers<void>();
    const tHold1 = pool.withPinned("ws_t1", "main", async () => { await txHold.promise; });
    const tHold2 = pool.withPinned("ws_t2", "main", async () => { await txHold.promise; });
    await Bun.sleep(5);
    expect(pool.size()).toBe(3);
    expect(sTx.closed).toBe(false);
    sTx.txPending.resolve();
    await tx.commit();
    await Bun.sleep(0);
    expect(sTx.txCommitted).toBe(true);
    expect(sTx.closed).toBe(true);
    expect(pool.size()).toBe(2);
    txHold.resolve();
    await Promise.all([tHold1, tHold2]);

    const sCancel = await pool.get("ws_tx_cancel", "main");
    const txCancel = await sCancel.beginTransaction();
    const cancelHold = Promise.withResolvers<void>();
    const cHold1 = pool.withPinned("ws_c1", "main", async () => { await cancelHold.promise; });
    const cHold2 = pool.withPinned("ws_c2", "main", async () => { await cancelHold.promise; });
    await Bun.sleep(5);
    expect(pool.size()).toBe(3);
    expect(sCancel.closed).toBe(false);
    sCancel.txPending.resolve();
    await txCancel.cancel();
    await Bun.sleep(0);
    expect(sCancel.txCancelled).toBe(true);
    expect(sCancel.closed).toBe(true);
    expect(pool.size()).toBe(2);
    cancelHold.resolve();
    await Promise.all([cHold1, cHold2]);
  });

  test("closes every opened session when selecting a database fails", async () => {
    const system = new FakeSession(0);
    const workspace = new FakeSession(1);
    const failure = new Error("use failed");
    workspace.use = async () => { throw failure; };
    const sessions = [system, workspace];

    await expect(withScopedRootSessions(
      { newSession: async () => sessions.shift()! },
      async (get) => {
        await get("_system", "main");
        await get("ws_new", "main");
      },
    )).rejects.toBe(failure);
    expect(system.closed).toBe(true);
    expect(workspace.closed).toBe(true);
  });
});
