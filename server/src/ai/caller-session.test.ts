import { describe, expect, test } from "bun:test";
import { SurrealSession } from "surrealdb";
import {
  callerRunDiagnostics,
  createCallerSession,
  sessionForPhase,
} from "./caller-session";
import {
  AiCallerQueryTimeoutError,
  AiRunCancelledError,
  createRunDiagnostics,
} from "./run-diagnostics";

type FakeSurreal = {
  connected: boolean;
  authenticatedWith?: string;
  used?: { namespace?: string; database?: string };
  connect(url: string): Promise<void>;
  authenticate(token: string): Promise<true>;
  use(opts: { namespace?: string; database?: string }): Promise<void>;
};

function fakeSurreal(opts: { authThrows?: boolean } = {}): FakeSurreal {
  return {
    connected: false,
    async connect() {
      this.connected = true;
    },
    async authenticate(token: string) {
      if (opts.authThrows) throw new Error("There was a problem with authentication");
      this.authenticatedWith = token;
      return true;
    },
    async use(o) {
      this.used = o;
    },
  };
}

describe("createCallerSession", () => {
  test("connect 后用 OIDC token authenticate，得到调用者会话", async () => {
    const fake = fakeSurreal();
    const session = await createCallerSession("oidc-token-xyz", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
    });

    expect(session).toBe(fake as never);
    expect(fake.connected).toBe(true);
    expect(fake.authenticatedWith).toBe("oidc-token-xyz");
    // 不 use()：JWT token 自带 db/ac scope，authenticate 已把会话落到目标 db。
    expect(fake.used).toBeUndefined();
  });

  test("authenticate 被 DB 引擎拒绝时向上抛（由路由翻成 403）", async () => {
    const fake = fakeSurreal({ authThrows: true });
    await expect(
      createCallerSession("bad-token", { surrealUrl: "ws://db/rpc", newSurreal: () => fake as never }),
    ).rejects.toThrow(/authentication/i);
  });
});

// ─── PG-1：连接/查询有界 + 取消联动 + 诊断快照脱敏 ────────────────────────────

type QueryFake = FakeSurreal & {
  queryCalls: Array<{ sql: string; params?: Record<string, unknown> }>;
  closed: boolean;
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
};

function queryableSurreal(queryImpl: QueryFake["query"]): QueryFake {
  const base = fakeSurreal() as QueryFake;
  base.queryCalls = [];
  base.closed = false;
  base.query = async (sql, params) => {
    base.queryCalls.push({ sql, params });
    return queryImpl(sql, params);
  };
  base.close = async () => {
    base.closed = true;
  };
  return base;
}

describe("caller session PG-1 有界与诊断", () => {
  test("永不返回的 connect 在时限内抛 ai-caller-query-timeout，且关连接", async () => {
    const fake = fakeSurreal();
    fake.connect = () => new Promise<void>(() => {});

    const error = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
      timeouts: { connectTimeoutMs: 20 },
    }).then(() => null, (e: unknown) => e);

    expect(error).toBeInstanceOf(AiCallerQueryTimeoutError);
    expect((error as AiCallerQueryTimeoutError).code).toBe("ai-caller-query-timeout");
  });

  test("永不返回的 query 在时限内抛超时；快照记 timeout + 语句种类，关连接兜底", async () => {
    const fake = queryableSurreal(() => new Promise(() => {}));
    const session = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
      timeouts: { queryTimeoutMs: 25 },
    });

    const error = await session.query("SELECT * FROM ent_items", { secretParam: "top-secret-value" })
      .then(() => null, (e: unknown) => e);

    expect(error).toBeInstanceOf(AiCallerQueryTimeoutError);
    expect(fake.closed).toBe(true);

    const snap = callerRunDiagnostics(session)!.snapshot("timeout");
    const op = snap.completed.find((record) => record.name === "SELECT");
    expect(op?.phase).toBe("query");
    expect(op?.status).toBe("timeout");
    expect(op?.error).toBe("ai-caller-query-timeout");
    // 脱敏：绑定键名保留，参数值不落账。
    expect(op?.argShape).toEqual(["secretParam"]);
    expect(JSON.stringify(snap)).not.toContain("top-secret-value");
    expect(JSON.stringify(snap)).not.toContain("FROM ent_items");
  });

  test("query 正常完成记 ok + 时长；thenable 包装可 await", async () => {
    const fake = queryableSurreal(async () => [[{ id: "r:1" }]]);
    const session = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
      timeouts: { queryTimeoutMs: 1000 },
    });

    const rows = await session.query("SELECT name FROM person");
    expect(rows).toEqual([[{ id: "r:1" }]]);

    const snap = callerRunDiagnostics(session)!.snapshot("x");
    const op = snap.completed.find((record) => record.name === "SELECT");
    expect(op?.status).toBe("ok");
    expect(typeof op?.durationMs).toBe("number");
  });

  test("run 取消后：业务 query 拒绝派发且不触碰 DB，persist 视图仍放行", async () => {
    const diag = createRunDiagnostics();
    const controller = new AbortController();
    diag.bindRun({ signal: controller.signal, runId: "r1" });

    const fake = queryableSurreal(async () => [[]]);
    const session = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
      diagnostics: diag,
    });

    controller.abort();

    const businessCallsBefore = fake.queryCalls.length;
    const error = await session.query("UPDATE ent_items SET x = 1")
      .then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AiRunCancelledError);
    expect((error as AiRunCancelledError).code).toBe("ai-run-cancelled");
    expect(fake.queryCalls.length).toBe(businessCallsBefore);

    const persist = sessionForPhase(session, "persist");
    await persist.query("UPDATE workflow_run SET status = 'canceled'");
    const last = fake.queryCalls.at(-1)!;
    expect(last.sql).toContain("workflow_run");

    const snap = diag.snapshot("cancelled");
    const byPhase = new Map(snap.completed.map((record) => [record.phase, record.status]));
    expect(byPhase.get("query")).toBe("cancelled");
    expect(byPhase.get("persist")).toBe("ok");
  });

  test("sessionForPhase 视图把同一 query 记为指定 phase", async () => {
    const fake = queryableSurreal(async () => [[]]);
    const session = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
    });

    await sessionForPhase(session, "persist").query("CREATE chat_delivery CONTENT $c", { c: 1 });

    const snap = callerRunDiagnostics(session)!.snapshot("x");
    const op = snap.completed.find((record) => record.name === "CREATE");
    expect(op?.phase).toBe("persist");
    expect(op?.argShape).toEqual(["c"]);
  });

  // 验收退回回归：deadline 用尽取消后，persist 终态写必须仍有完整有界预算，
  // 不得被 min(剩余期限≈0) 压到 ~1ms 必超时、不得关连接、不得污染 fatalError。
  test("deadline 取消后 persist 查询用固定预算正常落库，不关连接不置 fatal", async () => {
    const diag = createRunDiagnostics({ queryTimeoutMs: 1000 });
    const controller = new AbortController();
    diag.bindRun({ runId: "r1", signal: controller.signal, deadlineAt: Date.now() + 20, cancelRun: () => {} });

    const fake = queryableSurreal(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return [[]];
    });
    const session = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
      diagnostics: diag,
    });

    await session.query("SELECT 1");
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    expect(diag.remainingMs()).toBe(0);

    const persist = sessionForPhase(session, "persist");
    const err1 = await persist.query("UPDATE chat_delivery SET status='failed' WHERE run_id='r1'")
      .then(() => null, (e: unknown) => e);
    expect(err1).toBeNull();
    const err2 = await persist.query("UPDATE chat_delivery SET run_diagnostic=$d WHERE run_id='r1'")
      .then(() => null, (e: unknown) => e);
    expect(err2).toBeNull();

    expect(fake.closed).toBe(false);
    const snap = diag.snapshot("failed");
    expect(snap.fatalError).toBeUndefined();
    const persistOps = snap.completed.filter((record) => record.phase === "persist");
    expect(persistOps.length).toBe(2);
    expect(persistOps.every((record) => record.status === "ok")).toBe(true);
  });

  test("persist 查询自身超时：记 timeout 但不关连接、不污染 fatalError、后续写仍可用", async () => {
    const diag = createRunDiagnostics({ queryTimeoutMs: 20 });
    const controller = new AbortController();
    diag.bindRun({ runId: "r1", signal: controller.signal, deadlineAt: Date.now() + 5, cancelRun: () => {} });

    let hang = false;
    const fake = queryableSurreal(async () => {
      if (hang) return new Promise(() => {});
      await new Promise((r) => setTimeout(r, 2));
      return [[]];
    });
    const session = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
      diagnostics: diag,
    });

    await new Promise((r) => setTimeout(r, 15));
    controller.abort();
    const persist = sessionForPhase(session, "persist");

    hang = true;
    const timeoutErr = await persist.query("UPDATE chat_delivery SET status='failed' WHERE run_id='r1'")
      .then(() => null, (e: unknown) => e);
    expect(timeoutErr).toBeInstanceOf(AiCallerQueryTimeoutError);

    hang = false;
    const err2 = await persist.query("UPDATE chat_delivery SET run_diagnostic=$d WHERE run_id='r1'")
      .then(() => null, (e: unknown) => e);
    expect(err2).toBeNull();
    expect(fake.closed).toBe(false);

    const snap = diag.snapshot("failed");
    expect(snap.fatalError).toBeUndefined();
    const persistOps = snap.completed.filter((record) => record.phase === "persist");
    expect(persistOps.map((record) => record.status)).toEqual(["timeout", "ok"]);
    expect(persistOps[0]?.error).toBe("ai-caller-query-timeout");
  });

  test("run 取消时在途 persist 写继续执行：落账如实记 ok 而非 cancelled", async () => {
    const diag = createRunDiagnostics();
    const controller = new AbortController();
    diag.bindRun({ runId: "r1", signal: controller.signal, cancelRun: () => {} });

    const fake = queryableSurreal(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return [[]];
    });
    const session = await createCallerSession("t", {
      surrealUrl: "ws://db/rpc",
      newSurreal: () => fake as never,
      diagnostics: diag,
    });

    const persist = sessionForPhase(session, "persist");
    const inFlight = persist.query("UPDATE workflow_run SET status='canceled'");
    controller.abort();
    await inFlight;

    const snap = diag.snapshot("cancelled");
    const op = snap.completed.find((record) => record.phase === "persist");
    expect(op?.status).toBe("ok");
  });
});

// 使用安装版本的 SDK Query（每个修饰器构造新对象）；只替换底层传输，不使用外部数据库。
async function sdkCaller(logQueries: boolean, error?: Error, diagnostics = createRunDiagnostics()) {
  let requests = 0;
  const sdk = new SurrealSession({
    subscribe: () => () => {},
    ready: async () => {},
    async *query() {
      requests++;
      if (error) throw error;
      yield { query: 0, kind: "single", result: [42] };
    },
  } as never, undefined);
  const session = await createCallerSession("fixture", {
    surrealUrl: "ws://fixture.invalid/rpc", logQueries, diagnostics,
    newSurreal: () => ({ ...fakeSurreal(), query: sdk.query.bind(sdk) }) as never,
  });
  return { session, requests: () => requests, diagnostics };
}

describe("调用者诊断保留 SDK Query 惰性", () => {
  test("读取方法不发请求；调用 then 后才执行，其他订阅者共享结果", async () => {
    const { session, requests } = await sdkCaller(false);
    const q = session.query("RETURN 42");
    const { then, catch: onError, finally: onFinally, collect, responses, stream } = q;
    for (const method of [then, onError, onFinally, collect, responses, stream]) {
      expect(typeof method).toBe("function");
    }
    await Bun.sleep(0);
    expect(requests()).toBe(0);
    expect(await Promise.all([then((v) => v), onError(), onFinally()])).toEqual([[42], [42], [42]]);
    expect(requests()).toBe(1);
  });

  test("日志叠加时 json/retry/signal 仍可链式调用，直到 collect 才发送一次", async () => {
    const { session, requests, diagnostics } = await sdkCaller(true);
    const q = session.query("RETURN 42").retry(false).json().signal(new AbortController().signal);
    expect(typeof q.collect).toBe("function");
    await Bun.sleep(0);
    expect(requests()).toBe(0);
    expect(await q.collect()).toEqual([42]);
    expect(requests()).toBe(1);
    const ops = diagnostics.snapshot("done").completed.filter((op) => op.name === "RETURN");
    expect(ops.map((op) => [op.phase, op.status])).toEqual([["result-processing", "ok"]]);
  });

  test("json 后的 responses 与 stream 保留各自返回形状，流开始迭代才发请求", async () => {
    const { session, requests } = await sdkCaller(true);
    const [response] = await session.query("RETURN 42").json().responses();
    expect(response).toMatchObject({ success: true, result: 42 });
    expect(requests()).toBe(1);
    const stream = session.query("RETURN 42").json().stream();
    await Bun.sleep(0);
    expect(requests()).toBe(1);
    const frames = [];
    for await (const frame of stream) frames.push(frame);
    expect(frames).toHaveLength(2);
    expect(requests()).toBe(2);
  });

  test("日志对修饰后 Query 的形状探测不另起失败链，调用方只收到原始错误", async () => {
    const error = new Error("fixture query rejected");
    const { session, requests, diagnostics } = await sdkCaller(true, error);
    const q = session.query("RETURN 42").retry(false);
    const caught = await q.collect().catch((reason: unknown) => reason);
    expect(caught).toBe(error);
    await Bun.sleep(0); // 让宿主报告任何未处理的 rejection，而非用全局处理器吞掉。
    expect(requests()).toBe(1);
    const ops = diagnostics.snapshot("done").completed.filter((op) => op.name === "RETURN");
    expect(ops.map((op) => op.status)).toEqual(["failed"]);
  });

  test("构造后、终结前取消的业务查询不发请求，persist 仍可执行", async () => {
    const diagnostics = createRunDiagnostics();
    const controller = new AbortController();
    diagnostics.bindRun({ runId: "lazy-cancel", signal: controller.signal });
    const { session, requests } = await sdkCaller(false, undefined, diagnostics);
    const business = session.query("RETURN 42").retry(false);
    controller.abort();
    await expect(business.collect()).rejects.toBeInstanceOf(AiRunCancelledError);
    await Bun.sleep(0);
    expect(requests()).toBe(0);
    expect(await sessionForPhase(session, "persist").query("RETURN 42")).toEqual([42]);
    expect(requests()).toBe(1);
  });
});
