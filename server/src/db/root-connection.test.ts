import { describe, expect, test } from "bun:test";
import type { Surreal } from "surrealdb";
import { env } from "../env";
import {
  createRootConnectionManager,
  createRootSessionSource,
  nextBackoffDelayMs,
  removeRootWorkspaceDatabase,
} from "./root-connection";

class FakeRootSession {
  signinCalls = 0;

  async query(): Promise<unknown[]> {
    return [];
  }

  async use(): Promise<void> {
    this.events.push("use");
  }

  async closeSession(): Promise<void> {}

  async signin(): Promise<never> {
    this.signinCalls += 1;
    throw new Error("root child sessions must rely on the connection authentication provider");
  }
}

describe("root connection session source", () => {
  test("child sessions fork the unscoped authenticated prototype without signin override", async () => {
    const session = new FakeRootSession();
    // 已选库的 root 默认会话不能直接 fork：SDK 恢复克隆状态时先回放 USE、后恢复认证，
    // guest 禁用下该 USE 会被拒。子会话必须从认证后、未选库的 prototype 派生。
    const prototype = {
      forkCalls: 0,
      async forkSession() {
        this.forkCalls += 1;
        return session;
      },
    };
    const connection = {
      newSessionCalls: 0,
      async forkSession() {
        throw new Error("root child sessions must fork the unscoped prototype, not the scoped root session");
      },
      async newSession() {
        this.newSessionCalls += 1;
        throw new Error("root child sessions must inherit root auth through forkSession");
      },
    };
    const source = createRootSessionSource(() => connection as never, () => prototype as never);

    const created = await source.newSession();

    expect(created).toBe(session);
    expect(session.signinCalls).toBe(0);
    expect(prototype.forkCalls).toBe(1);
    expect(connection.newSessionCalls).toBe(0);
  });

  test("a background task cannot select a workspace after a concurrent removal", async () => {
    const database = "ws_removing";
    const scope = { namespace: env.SURREAL_NS, database };
    const selected: string[] = [];
    const state = new Set([database, "ws_other"]);
    const removalStarted = Promise.withResolvers<void>();
    const finishRemoval = Promise.withResolvers<void>();
    const root = {
      async forkSession() {
        return {
          async query() { return []; },
          async use(value: typeof scope) {
            state.add(value.database);
            selected.push(value.database);
            return value;
          },
        };
      },
      async query(sql: string) {
        if (sql === `REMOVE DATABASE IF EXISTS ${database};`) {
          removalStarted.resolve();
          await finishRemoval.promise;
          state.delete(database);
          return [];
        }
        expect(sql).toBe("INFO FOR NS;");
        return [{ databases: Object.fromEntries([...state].map((name) => [name, true])) }];
      },
    } as unknown as Surreal;
    const prototype = {
      async forkSession() {
        return {
          async query() { return []; },
          async use(value: typeof scope) {
            state.add(value.database);
            selected.push(value.database);
            return value;
          },
        };
      },
    };
    const stale = await createRootSessionSource(() => root, () => prototype as never).newSession();
    const removing = removeRootWorkspaceDatabase(database, () => root);
    await removalStarted.promise;
    const racing = stale.use(scope).catch((error: unknown) => error);
    try {
      await stale.use({ ...scope, database: "ws_other" });
    } finally {
      finishRemoval.resolve();
    }
    await removing;
    expect(await racing).toEqual(new Error("workspace database does not exist"));
    expect(selected).toEqual(["ws_other"]);
    expect(state.has(database)).toBe(false);
  });
});

type FakeMode = "ok" | "fail" | "hang";

/**
 * 可控假连接：复现生产故障机制而不依赖真实网络。
 * - mode：connect() 行为（ok/fail/hang）
 * - probeMode：query()（健康探测）行为
 */
class FakeSurreal {
  static created: FakeSurreal[] = [];
  /** 新实例创建时继承的默认模式（测试脚本切换）。 */
  static defaultMode: FakeMode = "ok";
  static defaultProbeMode: FakeMode = "ok";

  mode: FakeMode;
  probeMode: FakeMode;
  serverVersion = "surrealdb-4.0.1";
  closed = false;
  connectCalls = 0;
  events: string[] = [];
  private listeners = new Map<string, Set<(arg?: unknown) => void>>();

  constructor() {
    this.mode = FakeSurreal.defaultMode;
    this.probeMode = FakeSurreal.defaultProbeMode;
    FakeSurreal.created.push(this);
  }

  subscribe(event: string, listener: (arg?: unknown) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
    return () => set.delete(listener);
  }

  emit(event: string, arg?: unknown): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(arg);
  }

  async connect(): Promise<void> {
    this.connectCalls += 1;
    this.events.push("connect");
    if (this.mode === "fail") throw new Error("fake connect failed");
    if (this.mode === "hang") return new Promise<void>(() => {});
  }

  async version() {
    return { version: this.serverVersion };
  }

  async use(): Promise<void> {
    this.events.push("use");
  }

  async forkSession(): Promise<{
    use(): Promise<void>;
    closeSession(): Promise<void>;
    query(): Promise<unknown[]>;
  }> {
    this.events.push("forkSession");
    return {
      async use() {},
      closeSession: async () => { this.events.push("prototypeCloseSession"); },
      async query() { return []; },
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.events.push("close");
    this.closed = true;
    // 真实 SDK 在引擎终止时发布 disconnected。
    this.emit("disconnected");
  }

  async query(): Promise<unknown[]> {
    // 真实 SDK 对已关闭实例的 RPC 立即拒绝。
    if (this.closed) throw new Error("fake query on closed connection");
    if (this.probeMode === "fail") throw new Error("fake probe failed");
    if (this.probeMode === "hang") return new Promise<unknown[]>(() => {});
    return [];
  }

  get isConnected(): boolean {
    return !this.closed;
  }
}

function resetFakes(): void {
  FakeSurreal.created = [];
  FakeSurreal.defaultMode = "ok";
  FakeSurreal.defaultProbeMode = "ok";
}

/** 测试用快速退避；重连最小间隔置 0，gate 由专门用例覆盖。 */
const TEST_BACKOFF_MS = [40, 80, 160] as const;

function createManager(minReconnectIntervalMs = 0) {
  return createRootConnectionManager({
    createSurreal: () => new FakeSurreal() as unknown as Surreal,
    connectTimeoutMs: 120,
    minReconnectIntervalMs,
    backoffMs: TEST_BACKOFF_MS,
    random: () => 1,
  });
}

describe("root connection manager health state machine", () => {
  test("drain replaces the scoped root only after the candidate is ready", async () => {
    resetFakes();
    const manager = createManager();
    try {
      await manager.init();
      const original = FakeSurreal.created[0]!;
      original.serverVersion += "+draining";
      FakeSurreal.defaultMode = "hang";
      await Bun.sleep(2200);
      expect(manager.getConnection()).toBe(original as unknown as Surreal);
      expect(original.closed).toBe(false);
      FakeSurreal.defaultMode = "ok";
      const deadline = Date.now() + 2500;
      while (!original.closed && Date.now() < deadline) await Bun.sleep(20);
      const replacement = FakeSurreal.created.at(-1)!;
      expect(manager.getConnection()).toBe(replacement as unknown as Surreal);
      expect(replacement.events.slice(0, 3)).toEqual(["connect", "forkSession", "use"]);
      expect(original.closed).toBe(true);
    } finally {
      await manager.close();
    }
  }, 6000);

  test("root drain keeps borrowed sessions and pending RPCs alive past its deadline", async () => {
    resetFakes();
    const releaseBorrow = Promise.withResolvers<void>();
    const releaseRpc = Promise.withResolvers<void>();
    const borrowed = Promise.withResolvers<void>();
    let startRpc = () => Promise.resolve();
    const manager = createRootConnectionManager({
      drainTimeoutMs: 20,
      createSurreal(activity) {
        const connection = new FakeSurreal();
        if (FakeSurreal.created.length === 1) {
          const fork = connection.forkSession.bind(connection);
          connection.forkSession = async () => ({
            ...await fork(),
            forkSession: async () => ({
              use: async () => {},
              query: async () => {
                if (connection.closed) throw new Error("borrow interrupted");
                return [];
              },
              closeSession: async () => { connection.events.push("borrowClosed"); },
            }),
          });
          startRpc = () => activity.run(async () => {
            await releaseRpc.promise;
            if (connection.closed) throw new Error("RPC interrupted");
          });
        }
        return connection as unknown as Surreal;
      },
    });
    await manager.init();
    const original = FakeSurreal.created[0]!;
    const run = manager.withDatabaseSessions(async get => {
      const session = await get("_system", env.SURREAL_NS);
      borrowed.resolve();
      await releaseBorrow.promise;
      await session.query("RETURN 1");
    });
    const rpc = startRpc();
    try {
      await borrowed.promise;
      original.serverVersion += "+draining";
      const deadline = Date.now() + 3500;
      while (manager.getConnection() === original as unknown as Surreal && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      expect(manager.getConnection()).not.toBe(original as unknown as Surreal);
      await Bun.sleep(40);
      expect(original.closed).toBe(false);
      releaseBorrow.resolve();
      await run;
      expect(original.events).toContain("borrowClosed");
      expect(original.closed).toBe(false);
      releaseRpc.resolve();
      await rpc;
      const closingDeadline = Date.now() + 1000;
      while (!original.closed && Date.now() < closingDeadline) await Bun.sleep(10);
      expect(original.closed).toBe(true);
    } finally {
      releaseBorrow.resolve();
      releaseRpc.resolve();
      await Promise.allSettled([run, rpc]);
      await manager.close();
    }
  }, 6000);

  test("连接认证后先在 root 默认选库前派生未 scoped prototype，关闭时先 detach prototype", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    const original = FakeSurreal.created[0]!;
    expect(original.events.slice(0, 3)).toEqual(["connect", "forkSession", "use"]);

    await manager.close();
    expect(original.events.indexOf("prototypeCloseSession")).toBeGreaterThanOrEqual(0);
    expect(original.events.indexOf("prototypeCloseSession")).toBeLessThan(original.events.indexOf("close"));
  });

  test("半开/瞬断后旧连接仍存活：探测实测恢复 ok，不卡 down 也不重建连接（生产假阴性回归）", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    expect(await manager.checkConnection()).toBe(true);
    const original = FakeSurreal.created[0]!;
    expect(FakeSurreal.created).toHaveLength(1);

    // 1) 一次瞬断：探测失败 + 新连接建立持续失败（生产 F4 模式）。
    original.probeMode = "fail";
    FakeSurreal.defaultMode = "fail";
    expect(await manager.checkConnection()).toBe(false);
    expect(FakeSurreal.created).toHaveLength(2); // 只发起一次重连尝试

    // 2) 旧连接其实一直活着（生产证据：pool/worker 仍在服务）。
    //    /health 必须实测现有连接并恢复 ok，而不是永远卡 down。
    original.probeMode = "ok";
    expect(await manager.checkConnection()).toBe(true);
    // 恢复不换连接、不清池——没有连接风暴。
    expect(FakeSurreal.created).toHaveLength(2);
    expect(original.closed).toBe(false);
    expect(manager.snapshot().state).toBe("connected");

    await manager.close();
  });

  test("陈旧实例的 disconnected/error 事件不会翻转已恢复的健康状态", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    const stale = FakeSurreal.created[0]!;

    // 触发一次真实重连：探测失败 → 新连接成功 → 整体恢复 up。
    stale.probeMode = "fail";
    expect(await manager.checkConnection()).toBe(true);
    expect(FakeSurreal.created).toHaveLength(2);
    expect(manager.snapshot().state).toBe("connected");

    // 被替换掉的旧实例迟到发出事件（SDK close/error 异步发布）。
    stale.emit("disconnected");
    stale.emit("error", new Error("stale instance error"));

    expect(await manager.checkConnection()).toBe(true);
    expect(manager.snapshot().state).toBe("connected");
    // 没有因为陈旧事件发起多余重连。
    expect(FakeSurreal.created).toHaveLength(2);

    await manager.close();
  });

  test("重连单飞：并发健康检查在同一失败窗口只发起一次连接尝试", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    expect(FakeSurreal.created).toHaveLength(1);

    const original = FakeSurreal.created[0]!;
    original.probeMode = "fail";
    FakeSurreal.defaultMode = "hang"; // 新连接握手挂起

    const results = await Promise.all([
      manager.checkConnection(),
      manager.checkConnection(),
      manager.checkConnection(),
      manager.checkConnection(),
      manager.checkConnection(),
    ]);

    expect(results).toEqual([false, false, false, false, false]);
    // 单飞：5 次并发检查只创建了 1 个新连接实例（无连接风暴）。
    expect(FakeSurreal.created).toHaveLength(2);

    await manager.close();
  });

  test("真实不可达时如实报 down（不常 ok），恢复后自动转 ok", async () => {
    resetFakes();
    FakeSurreal.defaultMode = "fail";
    const manager = createManager();

    await manager.init();
    // 启动即不可达：如实 down。
    expect(await manager.checkConnection()).toBe(false);
    expect(manager.snapshot().state).toBe("disconnected");

    // 退避重试窗口内持续不可达：依然 down，绝不常 ok。
    for (let i = 0; i < 3; i += 1) {
      await Bun.sleep(60);
      expect(await manager.checkConnection()).toBe(false);
    }

    // DB 恢复：自治重连（退避定时器）必须把状态修回 connected。
    FakeSurreal.defaultMode = "ok";
    const deadline = Date.now() + 3_000;
    while (manager.snapshot().state !== "connected" && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(manager.snapshot().state).toBe("connected");
    expect(await manager.checkConnection()).toBe(true);

    await manager.close();
  });

  test("worker 环路瞬态错误后探针自愈：连接实际健康时不重建连接", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    expect(FakeSurreal.created).toHaveLength(1);

    // worker 某次查询报错，但底层连接其实健康（半开误报/瞬态）。
    manager.probeAfterWorkerError();
    await Bun.sleep(80);

    expect(manager.snapshot().state).toBe("connected");
    expect(FakeSurreal.created).toHaveLength(1);

    await manager.close();
  });

  test("重连最小间隔：失败后的密集检查不会加速重连（gate 防轮询风暴）", async () => {
    resetFakes();
    FakeSurreal.defaultMode = "fail";
    const manager = createManager(50);

    await manager.init();
    expect(FakeSurreal.created).toHaveLength(1);

    // 刚失败：最小间隔内不再发起新尝试，如实 down。
    expect(await manager.checkConnection()).toBe(false);
    expect(FakeSurreal.created).toHaveLength(1);

    // 间隔过后：才允许下一次尝试（仍然失败 → 仍 down）。
    await Bun.sleep(70);
    expect(await manager.checkConnection()).toBe(false);
    expect(FakeSurreal.created).toHaveLength(2);

    await manager.close();
  });

  test("close 后停止探测与重连", async () => {
    resetFakes();
    FakeSurreal.defaultMode = "fail";
    const manager = createManager();

    await manager.init();
    expect(await manager.checkConnection()).toBe(false);

    await manager.close();
    const before = FakeSurreal.created.length;
    await Bun.sleep(120);
    expect(FakeSurreal.created).toHaveLength(before);
    expect(await manager.checkConnection()).toBe(false);
    expect(manager.snapshot().state).toBe("disconnected");
  });
});

describe("root connection manager exerciseDisconnect（受控演练）", () => {
  test("真实断开当前连接实例 → 探测如实 down；hold 窗口内抑制重连，窗口后自动恢复 up", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    const original = FakeSurreal.created[0]!;
    expect(await manager.checkConnection()).toBe(true);
    expect(FakeSurreal.created).toHaveLength(1);

    // 演练：真实关闭探针评估的连接对象，窗口内 /health 探测必须如实 down。
    const result = await manager.exerciseDisconnect(150);
    expect(result.exercised).toBe(true);
    expect(original.closed).toBe(true);
    expect(manager.snapshot().state).toBe("disconnected");

    // 窗口内反复探测：仍如实 down（重连被抑制，不产生新实例）。
    expect(await manager.checkConnection()).toBe(false);
    await Bun.sleep(60);
    expect(await manager.checkConnection()).toBe(false);
    expect(FakeSurreal.created).toHaveLength(1);

    // 窗口结束：既有自动重连把状态修回 connected，探测恢复 up。
    const deadline = Date.now() + 3_000;
    while (manager.snapshot().state !== "connected" && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(manager.snapshot().state).toBe("connected");
    expect(await manager.checkConnection()).toBe(true);
    expect(FakeSurreal.created).toHaveLength(2);
    // 旧实例被替换且关闭的是探针评估的原实例。
    expect(original.closed).toBe(true);
    expect(FakeSurreal.created[1]!.closed).toBe(false);

    await manager.close();
  });

  test("幂等：已断开/无连接实例时 no-op，不产生新连接", async () => {
    resetFakes();
    const manager = createManager();

    // 未 init：无连接实例。
    expect((await manager.exerciseDisconnect(50)).exercised).toBe(false);
    expect(FakeSurreal.created).toHaveLength(0);

    await manager.init();
    const original = FakeSurreal.created[0]!;
    expect((await manager.exerciseDisconnect(50)).exercised).toBe(true);
    // 已断开状态下再次演练：幂等 no-op，不重复关闭、不新建连接。
    const second = await manager.exerciseDisconnect(50);
    expect(second.exercised).toBe(false);
    if (!second.exercised) expect(second.reason).toBe("already_disconnected");
    expect(FakeSurreal.created).toHaveLength(1);
    expect(original.closed).toBe(true);

    await manager.close();
  });

  test("并发保护：进行中的候选握手被演练中止，down 窗口由演练窗口统一决定", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    const original = FakeSurreal.created[0]!;

    // 让一次真实重连挂起：探测失败 + 候选握手 hang；不 await，让挂起持续。
    original.probeMode = "fail";
    FakeSurreal.defaultMode = "hang";
    const pending = manager.checkConnection();
    await Bun.sleep(20);
    expect(FakeSurreal.created).toHaveLength(2); // 候选实例已创建并挂起
    expect(manager.snapshot().state).toBe("connecting");

    // 演练与挂起的候选并发：候选被中止，不能落地翻转 down 窗口。
    const result = await manager.exerciseDisconnect(120);
    expect(result.exercised).toBe(true);
    expect(manager.snapshot().state).toBe("disconnected");
    expect(await pending).toBe(false);
    FakeSurreal.defaultMode = "ok";

    const deadline = Date.now() + 3_000;
    while (manager.snapshot().state !== "connected" && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(manager.snapshot().state).toBe("connected");
    expect(await manager.checkConnection()).toBe(true);
    // 挂起的候选实例已被丢弃关闭，最终生效的是窗口后的新实例。
    expect(FakeSurreal.created[1]!.closed).toBe(true);

    await manager.close();
  });

  test("hold=0：断连后立即交给既有自动重连，down→up 过渡仍真实发生", async () => {
    resetFakes();
    const manager = createManager();

    await manager.init();
    const original = FakeSurreal.created[0]!;

    const result = await manager.exerciseDisconnect(0);
    expect(result.exercised).toBe(true);
    expect(original.closed).toBe(true);
    expect(manager.snapshot().state).toBe("disconnected");

    const deadline = Date.now() + 3_000;
    while (manager.snapshot().state !== "connected" && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(manager.snapshot().state).toBe("connected");
    expect(await manager.checkConnection()).toBe(true);
    expect(FakeSurreal.created).toHaveLength(2);

    await manager.close();
  });
});

describe("nextBackoffDelayMs", () => {
  const backoff = [1000, 2000, 5000] as const;

  test("attempt 增大走退避序列并在末位封顶", () => {
    expect(nextBackoffDelayMs(0, backoff, () => 0.5)).toBe(1000);
    expect(nextBackoffDelayMs(1, backoff, () => 0.5)).toBe(2000);
    expect(nextBackoffDelayMs(2, backoff, () => 0.5)).toBe(5000);
    expect(nextBackoffDelayMs(9, backoff, () => 0.5)).toBe(5000);
  });

  test("jitter 控制在 ±20% 内", () => {
    const low = nextBackoffDelayMs(0, backoff, () => 0);
    const high = nextBackoffDelayMs(0, backoff, () => 1);
    expect(low).toBeGreaterThanOrEqual(800);
    expect(high).toBeLessThanOrEqual(1200);
    expect(low).toBeLessThanOrEqual(1000);
    expect(high).toBeGreaterThanOrEqual(1000);
  });
});
