import { describe, expect, test } from "bun:test";
import { createRootSessionPool, RootSessionOpenTimeout, withScopedRootSessions, type RootDatabaseSession } from "./root-session-pool";

class FakeSession implements RootDatabaseSession {
  readonly useCalls: Array<{ namespace: string; database: string }> = [];
  closed = false;

  constructor(readonly id: number) {}

  async use(scope: { namespace: string; database: string }): Promise<void> {
    this.useCalls.push(scope);
  }

  async closeSession(): Promise<void> {
    this.closed = true;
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
