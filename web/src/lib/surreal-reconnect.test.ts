import { expect, mock, test } from "bun:test";
import { createSurrealClient, setWorkspaceWriteLocked, type LiveMessage, type LiveTableOptions, type SurrealConn, type SurrealTransactionWriter } from "./surreal";
import { redialDelay, reconnectDelay, type ReconnectEnvironment } from "./surreal-reconnect";

class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";

  setVisibility(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

class FakeClock {
  now = 0;
  private timers = new Set<{ at: number; callback: () => void }>();

  schedule: ReconnectEnvironment["schedule"] = (callback, delay) => {
    const timer = { at: this.now + delay, callback };
    this.timers.add(timer);
    return () => { this.timers.delete(timer); };
  };

  async advance(delay: number) {
    const end = this.now + delay;
    await settle();
    for (;;) {
      const timer = [...this.timers].sort((a, b) => a.at - b.at)[0];
      if (!timer || timer.at > end) break;
      this.timers.delete(timer);
      this.now = timer.at;
      timer.callback();
      await settle();
    }
    this.now = end;
  }
}

function fakeJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}.sig`;
}

/** 与连接 scope（main/workspace）一致的合法票。 */
const scopedToken = (db = "workspace") => fakeJwt({ sub: "user-1", ns: "main", db, ac: "admin", RL: ["Owner"] });

const config = { url: "ws://test/rpc", namespace: "main", dbName: "workspace", rawToken: scopedToken() };
const networkFailure = new Error("Socket suddenly closed");

function fixture(random = () => 0.5) {
  const clock = new FakeClock();
  const page = new FakeDocument();
  const sockets: FakeSocket[] = [];
  const dials: number[] = [];
  const registrations: Array<{ table: string; at: number }> = [];
  const handshake: string[] = [];
  const kills: string[] = [];
  const authTokens: string[] = [];
  let sessionDbOverride: string | null = null;
  let connect = async () => {};
  let use = async () => {};
  let authenticate = async () => {};
  let register = async (_table: string, _signal?: AbortSignal, _subject?: string, _workbook?: string) => {};
  let kill = async (_table: string) => {};

  class FakeSocket extends EventTarget {
    draining = false;
    status: SurrealConn["status"] = "disconnected";
    usedNamespace: string | null = null;
    usedDatabase: string | null = null;
    sessionDb: string | null = null;
    readonly handlers = new Map<string, (message: LiveMessage) => void>();
    readonly conn = this.createConn(this);

    private createConn(socket: FakeSocket): SurrealConn {
      return {
        get status() { return socket.status; },
        async isDraining() { return socket.draining; },
        async connect(_url, options) {
          dials.push(clock.now);
          handshake.push("connect");
          expect(options).toEqual({ reconnect: false, pingInterval: 30_000, pongTimeout: 30_000 });
          await connect();
          socket.status = "connected";
          return true;
        },
        async use(scope) {
          handshake.push("use");
          expect(scope?.namespace).toBe("main");
          socket.usedNamespace = scope?.namespace ?? null;
          socket.usedDatabase = scope?.database ?? null;
          await use();
        },
        async authenticate(token) {
          handshake.push("auth");
          authTokens.push(token);
          await authenticate();
          // 模拟引擎行为（dbe 实测）：异库有效票认证成功且**静默切库**——
          // 会话 db 取票的 db claim，use() 的选择被覆盖。
          try {
            const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { db?: string };
            if (typeof payload.db === "string") socket.sessionDb = payload.db;
          } catch { /* 非 JWT 保持 use() 的库 */ }
        },
        close: async () => { this.cut(); return true; },
        subscribe: (event, listener) => {
          const callback = () => listener();
          this.addEventListener(event, callback);
          return () => this.removeEventListener(event, callback);
        },
        liveTable: (async (table: string, listener: (message: LiveMessage) => void, options?: LiveTableOptions) => {
          registrations.push({ table, at: clock.now });
          this.handlers.set(table, listener);
          await register(table, options?.signal, options?.memberSubject, options?.workbookLifecycleId);
          return () => { kills.push(table); return kill(table); };
        }) as SurrealConn["liveTable"],
        async query<T>(sql: string) {
          if (sql.includes("session::db()")) {
            return [{ ns: socket.usedNamespace, db: sessionDbOverride ?? socket.sessionDb ?? socket.usedDatabase }] as T[];
          }
          return [] as T[];
        },
        async queryRaw() { return []; },
        async updateRecord<T>() { return {} as T; },
        async createRecord<T>() { return {} as T; },
        async deleteRecord() {},
        transaction: async <T>(run: (tx: SurrealTransactionWriter) => Promise<T>) => run(socket.conn),
      };
    }

    cut() {
      this.status = "disconnected";
      this.dispatchEvent(new Event("disconnected"));
    }
  }

  const client = createSurrealClient({
    factory: () => {
      const next = new FakeSocket();
      sockets.push(next);
      return next.conn;
    },
    environment: { page, network: page, now: () => clock.now, random, schedule: clock.schedule },
  });

  return {
    client, clock, page, sockets, dials, handshake, registrations, kills, authTokens,
    setConnect(fn: typeof connect) { connect = fn; },
    setUse(fn: typeof use) { use = fn; },
    setAuthenticate(fn: typeof authenticate) { authenticate = fn; },
    setRegister(fn: typeof register) { register = fn; },
    setKill(fn: typeof kill) { kill = fn; },
    /** 强制 session::db() 读回值（模拟引擎侧异常落库）。 */
    forceSessionDb(db: string | null) { sessionDbOverride = db; },
  };
}

test("drain authenticates and registers before retiring old socket, merging overlap", async () => {
  const { client, clock, sockets, setRegister } = fixture();
  const conn = await client.connectSurreal(config);
  const received: Array<string | undefined> = [];
  const paused = mock(() => {});
  const initial = conn.liveTable("entries", (event) => received.push(event.eventId), { onPaused: paused });
  await clock.advance(0);
  await initial;
  let finish!: () => void;
  setRegister(async () => new Promise<void>((resolve) => { finish = resolve; }));
  const old = sockets[0]!;
  old.draining = true;
  await clock.advance(2000);
  const next = sockets[1]!;
  expect(old.status).toBe("connected");
  expect(next.sessionDb).toBe("workspace");
  old.handlers.get("entries")!({ action: "UPDATE", eventId: "first", value: { seq: 1 } });
  old.handlers.get("entries")!({ action: "UPDATE", eventId: "second", value: { seq: 1 } });
  next.handlers.get("entries")!({ action: "UPDATE", eventId: "third", value: { seq: 1 } });
  next.handlers.get("entries")!({ action: "UPDATE", eventId: "first", value: { seq: 1 } });
  finish();
  await settle();
  next.handlers.get("entries")!({ action: "UPDATE", eventId: "second", value: { seq: 1 } });
  expect(received).toEqual(["first", "second", "third"]);
  expect(paused).not.toHaveBeenCalled();
  expect(old.status).toBe("disconnected");
  expect(next.status).toBe("connected");
  await conn.close();
});

test("session retirement starts transport close in the same turn", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const ready = conn.liveTable("entries", () => {});
  await f.clock.advance(200);
  await ready;
  const closeAck = Promise.withResolvers<true>();
  const close = mock(() => closeAck.promise);
  const raw = f.sockets[0]!;
  raw.conn.close = close;
  const closing = f.client.closeSurreal();
  const immediate = { calls: close.mock.calls.length, status: conn.status, authenticated: conn.isAuthenticatedWith?.(config.rawToken) };
  expect(f.kills).toEqual([]);
  await expect(conn.query("RETURN NONE;")).rejects.toThrow("not available");
  closeAck.resolve(true);
  await closing;
  expect(immediate).toEqual({ calls: 1, status: "disconnected", authenticated: false });
});

test("session retirement closes a drain's old and replacement transports without waiting for business work", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const work = Promise.withResolvers<unknown[]>();
  const old = f.sockets[0]!;
  old.conn.query = (() => work.promise) as SurrealConn["query"];
  const inFlight = conn.query("RETURN NONE;").then(() => "completed", () => "retired");
  old.draining = true;
  await f.clock.advance(2_000);
  const replacement = f.sockets[1]!;
  expect(replacement.status).toBe("connected");
  expect(old.status).toBe("connected");
  const closing = f.client.closeSurreal();
  expect(old.status).toBe("disconnected");
  expect(replacement.status).toBe("disconnected");
  expect(conn.status).toBe("disconnected");
  work.resolve([]);
  expect(await inFlight).toBe("retired");
  await closing;
});

test("指数退避带有有界抖动，超过 60 秒时截断", () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7].map((n) => reconnectDelay(n, () => 0.5)))
    .toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  expect(reconnectDelay(2, () => 0)).toBe(3_200);
  expect(reconnectDelay(2, () => 1)).toBe(4_800);
  expect(reconnectDelay(30, () => 0)).toBe(48_000);
  expect(reconnectDelay(30, () => 1)).toBe(60_000);
});

test("重新拨号持续退避；仅认证成功才重置计数", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const connected = mock(() => {});
  conn.subscribe("connected", connected);
  f.sockets[0].cut();
  f.setAuthenticate(async () => { throw networkFailure; });
  await f.clock.advance(1_000);
  expect(f.handshake).toEqual(["connect", "auth", "connect", "auth"]);
  await f.clock.advance(182_000);
  expect(f.dials).toEqual([0, 1_000, 3_000, ...Array.from({ length: 23 }, (_, i) => 7_000 + i * 8_000)]);
  expect(connected).not.toHaveBeenCalled();
  expect(conn.status).toBe("reconnecting");

  f.setAuthenticate(async () => {});
  await f.clock.advance(60_000);
  expect(connected).toHaveBeenCalledTimes(1);
  expect(f.client.getSurreal()).toBe(conn);
  f.sockets.at(-1)!.cut();
  await f.clock.advance(1_000);
  expect(f.dials.at(-1)).toBe(244_000);
  expect(connected).toHaveBeenCalledTimes(2);
  await f.client.closeSurreal();
});

test("authenticate 轮换 token 后，断线重拨使用新 token 而非初始 rawToken", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  expect(f.authTokens).toEqual([scopedToken()]);
  const next = fakeJwt({ sub:"user-1", ns:"main", db:"workspace", ac:"admin", RL:["Owner"], jti:"rotated" });
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(true);
  expect(conn.isAuthenticatedWith?.(next)).toBe(false);
  await conn.authenticate(next);
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(false);
  expect(conn.isAuthenticatedWith?.(next)).toBe(true);
  f.sockets[0].cut();
  expect(conn.isAuthenticatedWith?.(next)).toBe(false);
  await f.clock.advance(1_000);
  expect(f.authTokens).toEqual([config.rawToken, next, next]);
  expect(conn.isAuthenticatedWith?.(next)).toBe(true);
  await f.client.closeSurreal();
});

test.each(["JWT expired", "There was a problem with authentication"])("显式鉴权拒绝结束重试：%s", async (message) => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  f.setAuthenticate(async () => { throw new Error(message); });
  f.sockets[0].cut();
  await f.clock.advance(1_000);
  expect(conn.status).toBe("disconnected");
  f.page.setVisibility("hidden");
  f.page.setVisibility("visible");
  await f.clock.advance(600_000);
  expect(f.dials).toEqual([0, 1_000]);
  await conn.close();
});

test("LIVE 恢复失败独立退避至 60 秒，成功注册前不补读", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const subscribed = mock((_resumed: boolean) => {});
  const live = conn.liveTable("task", () => {}, { onSubscribed: subscribed });
  await f.clock.advance(0);
  await live;
  f.page.setVisibility("hidden");
  f.setRegister(async () => { throw networkFailure; });
  f.page.setVisibility("visible");
  await f.clock.advance(123_150);
  expect(f.registrations.map(({ at }) => at))
    .toEqual([0, 150, 1_150, 3_150, 7_150, 15_150, 31_150, 63_150, 123_150]);
  expect(subscribed.mock.calls).toEqual([[false]]);
  f.setRegister(async () => {});
  await f.clock.advance(60_000);
  expect(f.registrations.at(-1)?.at).toBe(183_150);
  expect(subscribed.mock.calls).toEqual([[false], [true]]);
  expect(f.dials).toEqual([0]);
  await conn.close();
});

test("隐藏取消两类等待；健康连接保持，前台只拨一次并错开 LIVE", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const resumed = mock((_resumed: boolean) => {});
  const one = conn.liveTable("one", () => {}, { onSubscribed: resumed });
  const two = conn.liveTable("two", () => {}, { onSubscribed: resumed });
  await f.clock.advance(150);
  await Promise.all([one, two]);
  f.page.setVisibility("hidden");
  expect(f.kills).toEqual(["one", "two"]);
  expect(conn.status).toBe("connected");
  f.page.setVisibility("visible");
  f.setRegister(async () => { throw networkFailure; });
  await f.clock.advance(300);
  expect(f.registrations).toHaveLength(4);
  f.page.setVisibility("hidden");
  await f.clock.advance(90_000);
  expect(f.registrations).toHaveLength(4);
  expect(f.dials).toEqual([0]);
  f.page.setVisibility("visible");
  f.sockets[0].cut();
  f.page.setVisibility("hidden");
  await f.clock.advance(90_000);
  expect(f.dials).toEqual([0]);
  expect(f.registrations).toHaveLength(4);

  f.setRegister(async () => {});
  f.page.setVisibility("visible");
  f.page.setVisibility("visible");
  await f.clock.advance(0);
  expect(f.dials).toHaveLength(2);
  expect(f.registrations).toHaveLength(5);
  await f.clock.advance(150);
  expect(f.registrations).toHaveLength(6);
  expect(resumed.mock.calls).toEqual([[false], [false], [true], [true]]);
  await conn.close();
});

test("隐藏或切库时在途 LIVE 的迟到结果和事件不会触发补读", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const subscribed = mock((_resumed: boolean) => {});
  const receive = mock(() => {});
  const pending = Promise.withResolvers<void>();
  f.setRegister(async () => { await pending.promise; });
  const live = conn.liveTable("old", receive, { onSubscribed: subscribed }).catch((error: unknown) => error);
  await f.clock.advance(0);
  f.page.setVisibility("hidden");
  f.sockets[0].handlers.get("old")?.({ action: "CREATE", value: {} });
  f.page.setVisibility("visible");
  const next = await f.client.connectSurreal({ ...config, dbName: "other", rawToken: scopedToken("other") });
  expect(await live).toBeInstanceOf(DOMException);
  pending.resolve();
  await f.clock.advance(1_000);
  expect(f.kills).toContain("old");
  expect(subscribed).not.toHaveBeenCalled();
  expect(receive).not.toHaveBeenCalled();
  expect(f.client.getSurreal()).toBe(next);
  await next.close();
});

test("隐藏和关闭能取消在途建连，迟到的 socket 不会认证", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const pending = Promise.withResolvers<void>();
  f.setConnect(async () => { await pending.promise; });
  f.sockets[0].cut();
  await f.clock.advance(1_000);
  f.page.setVisibility("hidden");
  f.page.setVisibility("visible");
  f.setConnect(async () => {});
  await f.clock.advance(0);
  expect(conn.status).toBe("connected");
  await conn.close();
  pending.resolve();
  await f.clock.advance(90_000);
  expect(f.sockets[1].status).toBe("disconnected");
  expect(f.handshake).toEqual(["connect", "auth", "connect", "connect", "auth"]);
});


test("连接级防线：初始票 db 与目标库不符——拒用、引擎从未收到、不拨第二次", async () => {
  const f = fixture();
  // 续期事故形态：票是别库（默认工作区）的有效票
  const wrongDbToken = scopedToken("default-ws");
  await expect(f.client.connectSurreal({ ...config, rawToken: wrongDbToken })).rejects.toThrow(/scope 不符/);
  expect(f.authTokens).toEqual([]); // 引擎从未收到异库票
  f.page.setVisibility("hidden");
  f.page.setVisibility("visible");
  await f.clock.advance(600_000);
  expect(f.dials).toHaveLength(1); // terminal，不再重试
});

test("连接级防线：票缺 db 声明同样拒绝", async () => {
  const f = fixture();
  const noDbToken = fakeJwt({ sub: "user-1", ns: "main", ac: "admin" });
  await expect(f.client.connectSurreal({ ...config, rawToken: noDbToken })).rejects.toThrow(/缺少 db/);
  expect(f.authTokens).toEqual([]);
});

test("连接级防线：非 JWT 票拒绝（无法自证 scope）", async () => {
  const f = fixture();
  await expect(f.client.connectSurreal({ ...config, rawToken: "opaque-token" })).rejects.toThrow(/JWT/);
  expect(f.authTokens).toEqual([]);
});

test("连接级防线：proxy authenticate 异库票——抛错、不发引擎、错误不含票", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const wrongDbToken = scopedToken("default-ws");
  let error: unknown;
  try {
    await conn.authenticate(wrongDbToken);
  } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).not.toContain(wrongDbToken);
  expect((error as Error).message).not.toContain("default-ws"); // 声明值也不进错误
  // 引擎只见过初始合法票
  expect(f.authTokens).toEqual([scopedToken()]);
  // activeToken 未更新：断线重拨仍用初始票而非异库票
  f.sockets[0].cut();
  await f.clock.advance(1_000);
  expect(f.authTokens.filter((t) => t === wrongDbToken)).toEqual([]);
  await f.client.closeSurreal();
});

test("连接级防线：合法 _system 平台库连接不误伤（scope 一致即放行）", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal({
    ...config, dbName: "_system", rawToken: scopedToken("_system"),
  });
  expect(conn.status).toBe("connected");
  expect(f.authTokens).toEqual([scopedToken("_system")]);
  await f.client.closeSurreal();
});

test("连接级防线：工作区票用于 _system 连接被拒（负例）", async () => {
  const f = fixture();
  await expect(f.client.connectSurreal({
    ...config, dbName: "_system", rawToken: scopedToken(),
  })).rejects.toThrow(/scope 不符/);
  expect(f.authTokens).toEqual([]);
});

test("连接级防线：票缺 ns 或 ns 不符同样拒绝", async () => {
  const f = fixture();
  await expect(f.client.connectSurreal({
    ...config, rawToken: fakeJwt({ sub: "user-1", db: "workspace", ac: "admin" }),
  })).rejects.toThrow(/缺少 ns/);
  await expect(f.client.connectSurreal({
    ...config, rawToken: fakeJwt({ sub: "user-1", ns: "other-ns", db: "workspace", ac: "admin" }),
  })).rejects.toThrow(/ns 与连接目标/);
  expect(f.authTokens).toEqual([]);
});

test("retired socket ACK cannot declare a different credential active on the replacement", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const next = fakeJwt({sub:"user-1", ns:"main", db:"workspace", ac:"admin", RL:["Owner"], jti:"late"});
  const ack = Promise.withResolvers<void>();
  f.setAuthenticate(() => ack.promise);
  const attempt = conn.authenticate(next).then(() => "accepted", () => "rejected");
  await settle(); f.sockets[0]!.cut(); f.setAuthenticate(async () => {});
  await f.clock.advance(1_000); ack.resolve();
  expect(await attempt).toBe("rejected");
  expect(conn.isAuthenticatedWith?.(next)).toBe(false);
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(true);
  await conn.close();
});

test("late renewal ACK from retired physical socket never updates replacement snapshot", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const pin = conn.pinRenewal!();
  const ack = Promise.withResolvers<void>();
  f.setAuthenticate(() => ack.promise);
  const candidate = fakeJwt({ sub: "user-1", ns: "main", db: "workspace", ac: "admin", RL: ["Owner"], jti: "renewed" });
  const request = pin.authenticate(candidate, () => true).catch(() => "stale");
  await settle();
  expect(f.authTokens.at(-1)).toBe(candidate);
  f.sockets[0]!.cut();
  f.setAuthenticate(async () => {});
  await f.clock.advance(10_000);
  ack.resolve();
  expect(await request).toBe("stale");
  expect(pin.current()).toBe(false);
  f.sockets[1]!.cut();
  await f.clock.advance(10_000);
  expect(f.authTokens.slice(2)).toEqual([config.rawToken, config.rawToken]);
  await conn.close();
});

test("pinned transport applies its own scope guard before engine authentication", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  await expect(conn.pinRenewal!().authenticate(scopedToken("other"), () => true)).rejects.toThrow(/scope/);
  expect(f.authTokens).toEqual([config.rawToken]);
  await conn.close();
});

test("same-workspace no-op is unavailable until pinned authentication is committed", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const next = fakeJwt({sub:"user-1", ns:"main", db:"workspace", ac:"admin", RL:["Owner"], jti:"staged"});
  const pin = conn.pinRenewal!();
  const ack = Promise.withResolvers<void>();
  f.setAuthenticate(() => ack.promise);
  const pending = pin.authenticate(next, () => true);
  await settle();
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(false);
  ack.resolve(); await pending;
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(false);
  expect(conn.isAuthenticatedWith?.(next)).toBe(false);
  pin.finish(true);
  expect(conn.isAuthenticatedWith?.(next)).toBe(true);
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(false);
  await conn.close();
});

test("invalidation during ACK cannot prove old ticket or install candidate; reconnect uses last committed ticket", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const pin = conn.pinRenewal!();
  const ack = Promise.withResolvers<void>();
  const candidate = fakeJwt({sub:"user-1", ns:"main", db:"workspace", ac:"admin", RL:["Owner"], jti:"abandoned"});
  let valid = true;
  f.setAuthenticate(() => ack.promise);
  const pending = pin.authenticate(candidate, () => valid).then(() => "accepted", () => "stale");
  await settle(); valid = false;
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(false);
  f.setAuthenticate(async () => {}); ack.resolve();
  expect(await pending).toBe("stale");
  pin.finish(false);
  await f.clock.advance(10_000);
  expect(conn.isAuthenticatedWith?.(config.rawToken)).toBe(true);
  expect(conn.isAuthenticatedWith?.(candidate)).toBe(false);
  await conn.close();
});

test("bulk writes wait for a real LIVE kill, keep write-state, then resubscribe and refresh", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  setWorkspaceWriteLocked(conn, false);
  const control = mock(() => {});
  const onPaused = mock(() => {});
  const onSubscribed = mock((_resumed: boolean) => {});
  const off = conn.liveTable("activity_event", () => {}, { onPaused, onSubscribed });
  const lock = conn.liveTable("workspace_write_state", control);
  await f.clock.advance(250);
  await Promise.all([off, lock]);

  let ack!: () => void;
  f.setKill((table) => table === "activity_event"
    ? new Promise<void>((resolve) => { ack = resolve; })
    : Promise.reject(new Error("should-not-stop-write-state")));
  let finish!: () => void;
  const write = mock(() => new Promise<void>((resolve) => { finish = resolve; }));
  const applying = conn.withBulkWrites!(write);
  await settle();
  expect(f.kills).toEqual(["activity_event"]);
  expect(onPaused).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
  f.sockets[0]!.handlers.get("workspace_write_state")!({ action: "UPDATE", value: { id: "state:current" } });
  expect(control).toHaveBeenCalledTimes(1);

  ack();
  await settle();
  expect(write).toHaveBeenCalledTimes(1);
  void conn.liveTable("ent_new", () => {});
  await f.clock.advance(5_000);
  expect(f.registrations.map((e) => e.table)).toEqual(["activity_event", "workspace_write_state"]);
  finish();
  await applying;
  await f.clock.advance(500);
  expect(onSubscribed.mock.calls).toEqual([[false], [true]]);
  expect(f.registrations.map((e) => e.table)).toEqual(["activity_event", "workspace_write_state", "activity_event", "ent_new"]);
});

test("bulk waits for a registering LIVE and its KILL ACK before writing", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  setWorkspaceWriteLocked(conn, false);
  let registered!: () => void;
  let killed!: () => void;
  f.setRegister(() => new Promise<void>((resolve) => { registered = resolve; }));
  f.setKill(() => new Promise<void>((resolve) => { killed = resolve; }));
  void conn.liveTable("ent_events", () => {});
  await f.clock.advance(0);
  const write = mock(async () => true);
  const applying = conn.withBulkWrites!(write);
  await settle();
  expect(write).not.toHaveBeenCalled();
  registered();
  await settle();
  expect(f.kills).toEqual(["ent_events"]);
  expect(write).not.toHaveBeenCalled();
  killed();
  expect(await applying).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
});

test("bulk fails closed when KILL is rejected, timed out, or workspace goes read-only", async () => {
  for (const failure of ["rejected", "late", "read-only"] as const) {
    const f = fixture();
    const conn = await f.client.connectSurreal(config);
    setWorkspaceWriteLocked(conn, false);
    const live = conn.liveTable("activity_event", () => {});
    await f.clock.advance(0);
    await live;
    let killed!: () => void;
    f.setKill(() => failure === "rejected"
      ? Promise.reject(new Error("KILL failed"))
      : new Promise<void>((resolve) => { killed = resolve; }));
    const write = mock(async () => true);
    const result = conn.withBulkWrites!(write).catch((error: Error) => error.message);
    await settle();
    if (failure === "read-only") {
      setWorkspaceWriteLocked(conn, true);
      killed();
      expect(await result).toBe("workspace-read-only");
    } else {
      if (failure === "late") await f.clock.advance(12_000);
      expect(await result).toBe("bulk-live-not-quiet");
      expect(conn.status).toBe("reconnecting");
    }
    expect(write).not.toHaveBeenCalled();
  }
});

test("断线重拨被拒后只在新连接验证并提交续票，再恢复服务", async () => {
  const f = fixture();
  const next = fakeJwt({ sub: "user-1", ns: "main", db: "workspace", ac: "admin", jti: "renewed" });
  const conn = await f.client.connectSurreal({
    ...config,
    async renewRejectedToken(previous) {
      expect(previous).toBe(config.rawToken);
      expect(conn.status).toBe("reconnecting");
      const pin = conn.pinRenewal!();
      await pin.authenticate(next, pin.current);
      pin.finish(true);
    },
  });
  f.setAuthenticate(async () => {
    if (f.authTokens.at(-1) === config.rawToken) throw new Error("JWT expired");
  });
  f.sockets[0].cut();
  await f.clock.advance(2_000);
  // 撤销按秒比较签发时间：旧票被拒后至少等满一秒才换票。
  expect(f.authTokens).toEqual([config.rawToken, config.rawToken]);
  await f.clock.advance(2_000);
  expect(conn.isAuthenticatedWith?.(next)).toBe(true);
  expect(f.authTokens).toEqual([config.rawToken, config.rawToken, next]);
  await conn.close();
});

test("前三分钟重拨最多十秒，长故障恢复六十秒上限，始终保留抖动", () => {
  expect(redialDelay(20, 179_999, () => 0)).toBe(6_000);
  expect(redialDelay(20, 179_999, () => 1)).toBe(10_000);
  expect(redialDelay(20, 180_000, () => 0)).toBe(48_000);
  expect(redialDelay(20, 180_000, () => 1)).toBe(60_000);
});

test("回到前台、网络恢复立即重拨一次，隐藏和关闭时忽略 online", async () => {
  const f = fixture();
  const conn = await f.client.connectSurreal(config);
  const online = () => f.page.dispatchEvent(new Event("online"));
  f.sockets[0]!.cut();
  f.page.setVisibility("hidden");
  online();
  await f.clock.advance(100);
  expect(f.dials).toEqual([0]);
  f.setConnect(async () => { throw networkFailure; });
  f.page.setVisibility("visible");
  await f.clock.advance(100);
  expect(f.dials).toEqual([0, 100]);
  f.setConnect(async () => {});
  online();
  online();
  await f.clock.advance(10_000);
  expect(f.dials).toEqual([0, 100, 200]);
  await conn.close();
  online();
  await f.clock.advance(100);
  expect(f.dials).toHaveLength(3);
});

test("50 个页面网络同时恢复，旧票全部失效也错峰续期，每页至多一次", async () => {
  const renewals: number[] = [];
  const next = fakeJwt({ sub: "user-1", ns: "main", db: "workspace", ac: "admin", jti: "new" });
  await Promise.all(Array.from({ length: 50 }, async (_, index) => {
    const f = fixture(() => (index + 0.5) / 50);
    const conn = await f.client.connectSurreal({
      ...config,
      async renewRejectedToken() {
        renewals.push(f.clock.now);
        const pin = conn.pinRenewal!();
        await pin.authenticate(next, pin.current);
        pin.finish(true);
      },
    });
    f.setConnect(async () => { throw networkFailure; });
    f.sockets[0]!.cut();
    await f.clock.advance(60_000);
    expect(f.dials.length).toBeLessThanOrEqual(14);
    expect(f.authTokens).toEqual([config.rawToken]);
    f.setConnect(async () => {});
    f.setAuthenticate(async () => {
      if (f.authTokens.at(-1) === config.rawToken) throw new Error("JWT expired");
    });
    f.page.dispatchEvent(new Event("online"));
    await f.clock.advance(15_000);
    expect(f.dials.at(-1)).toBe(60_000);
    expect(conn.isAuthenticatedWith?.(next)).toBe(true);
    await conn.close();
  }));
  expect(renewals).toHaveLength(50);
  expect(Math.min(...renewals)).toBeGreaterThanOrEqual(61_000);
  for (let t = 61_000; t < 65_000; t += 1_000) {
    expect(renewals.filter(time => time >= t && time < t + 1_000).length).toBeLessThanOrEqual(13);
  }
});


test("本人角色通知不中断于批量写，重新拨号和排空迁移仍限制为同一主体", async () => {
  const f = fixture();
  const subjects: Array<string | undefined> = [];
  f.setRegister(async (_, _signal, subject) => { subjects.push(subject); });
  const conn = await f.client.connectSurreal(config);
  setWorkspaceWriteLocked(conn, false);
  const ready = conn.liveTable("user", () => {}, {memberSubject: "fixture"});
  await f.clock.advance(100);
  await ready;
  await conn.withBulkWrites!(async () => { expect(f.kills).toHaveLength(0); });
  f.sockets[0]!.cut();
  await f.clock.advance(3_000);
  f.sockets[1]!.draining = true;
  await f.clock.advance(3_000);
  expect(subjects).toEqual(["fixture", "fixture", "fixture"]);
  await conn.close();
});

test("仅本人权限提示留在背景旧链路；切页不会重复注册或启动额外连接", async () => {
  const { client, clock, sockets, page, registrations, kills, dials } = fixture();
  const conn = await client.connectSurreal(config);
  const memberTable = "workspace_member_recheck";
  const memberEvents = mock(() => {});
  const businessEvents = mock(() => {});
  const subscribed = mock(() => {});
  const memberReady = conn.liveTable(memberTable, memberEvents, {
    memberSubject: "subject-one", onSubscribed: subscribed,
  });
  const businessReady = conn.liveTable("entries", businessEvents);
  await clock.advance(250);
  await Promise.all([memberReady, businessReady]);

  page.setVisibility("hidden");
  await clock.advance(250);
  expect(kills).toEqual(["entries"]);
  sockets[0]!.handlers.get(memberTable)?.({ action: "UPDATE", value: {} });
  sockets[0]!.handlers.get("entries")?.({ action: "UPDATE", value: {} });
  expect(memberEvents).toHaveBeenCalledTimes(1);
  expect(businessEvents).not.toHaveBeenCalled();
  page.setVisibility("visible");
  await clock.advance(250);
  expect(registrations.filter(({ table }) => table === memberTable)).toHaveLength(1);
  expect(registrations.map(({ table }) => table)).toEqual(["workspace_member_recheck", "entries", "entries"]);
  expect(dials).toHaveLength(1);
  expect(subscribed).toHaveBeenCalledTimes(1);
  await conn.close();
});


test("workbook lifecycle notices stay registered during ordinary background and bulk work", async () => {
  const f = fixture();
  const registrations: Array<string | undefined> = [];
  f.setRegister(async (table, _signal, _subject, workbook) => {
    if (table === "workbook") registrations.push(workbook);
  });
  const conn = await f.client.connectSurreal(config);
  setWorkspaceWriteLocked(conn, false);
  const lifecycle = mock(() => {});
  const business = mock(() => {});
  const ready = conn.liveTable("workbook", lifecycle, { workbookLifecycleId: "workbook:fixture" });
  const rows = conn.liveTable("entries", business);
  await f.clock.advance(250);
  await Promise.all([ready, rows]);
  const emit = () => f.sockets.at(-1)!.handlers.get("workbook")?.({ action: "UPDATE", value: { id: "workbook:fixture", lifecycle: "trash" } });
  await conn.withBulkWrites!(async () => {
    expect(f.kills).toEqual(["entries"]);
    emit();
  });
  await f.clock.advance(250);
  f.page.setVisibility("hidden");
  await f.clock.advance(250);
  emit();
  expect(lifecycle).toHaveBeenCalledTimes(2);
  expect(registrations).toEqual(["workbook:fixture"]);
  expect(f.kills).toEqual(["entries", "entries"]);
  f.page.setVisibility("visible");
  await f.clock.advance(250);
  expect(registrations).toEqual(["workbook:fixture"]);
  expect(f.dials).toHaveLength(1);
  f.sockets[0]!.cut();
  await f.clock.advance(3_000);
  expect(registrations).toEqual(["workbook:fixture", "workbook:fixture"]);
  await conn.close();
});
