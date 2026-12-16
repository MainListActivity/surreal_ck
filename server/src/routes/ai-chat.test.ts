import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { QueryError, type Surreal } from "surrealdb";
import { AI_CHAT_ACTION_KEY, createDefaultAiContextSnapshot } from "@surreal-ck/shared";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { createAiChatRoutes, type AiAllowanceGate, type AiChatService, type CallerSessionFactory } from "./ai-chat";
import { ChatDeliveryStore, requestDigest, type DeliveryRow } from "../ai/delivery-store";
import { createRunRegistry } from "../ai/run-registry";
import { attachRunDiagnostics } from "../ai/caller-session";
import { createRunDiagnostics } from "../ai/run-diagnostics";

const testUser = {
  subject: "user-123",
  email: "ada@example.test",
  raw: { db: "ws_demo", ac: "admin" },
  rawToken: "test-token",
};

function useUser(subject = testUser.subject): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    c.set("user", { ...testUser, subject });
    await next();
  };
}

/**
 * 永远成功的会话桩。
 *
 * PG-1 写栅栏有三类查询必须分别如实应答，否则「首次确认/首次 resume」会被误判成
 * 已消费或反之：workflow_run 报 suspended（进行中）、chat_write_fence 按可变状态应答。
 * `UPDATE chat_write_fence`（消费 / 决策认领）按真实条件转移状态：pending → consumed
 * （写端点）、pending 或 consumed+write-confirmed → resumed（resume 认领），
 * RETURN BEFORE 命中才返回行——桩的状态跨调用保持，写后 resume 的真实语义可测。
 */
function makeFenceSession() {
  const fence = { status: "pending" as string, consumed_by: null as string | null };
  const session = {
    close: async () => {},
    async query(sql: string, params?: Record<string, unknown>) {
      // release（回滚）：SET status = $prevStatus …… WHERE status = "resumed" AND consumed_by = $decision。
      // 先匹配它——其 WHERE 字面量也含 status = "resumed"，顺序错了会落到认领分支。
      if (sql.includes("UPDATE chat_write_fence") && sql.includes("$prevStatus")) {
        if (fence.status !== "resumed" || fence.consumed_by !== params?.decision) return [[]];
        fence.status = params?.prevStatus as string;
        fence.consumed_by = fence.status === "consumed" ? "write-confirmed" : null;
        return [[{ status: "resumed" }]];
      }
      if (sql.includes("UPDATE chat_write_fence") && sql.includes('status = "resumed"')) {
        const decision = params?.decision as string;
        const ok = fence.status === "pending"
          || (fence.status === "consumed" && fence.consumed_by === "write-confirmed" && decision === "write-confirmed");
        if (!ok) return [[]];
        const before = { status: fence.status };
        fence.status = "resumed";
        fence.consumed_by = decision;
        return [[before]];
      }
      if (sql.includes("UPDATE chat_write_fence")) {
        if (fence.status !== "pending") return [[]];
        fence.status = "consumed";
        fence.consumed_by = params?.decision as string;
        return [[{ suspend_path: params?.suspendKey, status: "consumed" }]];
      }
      if (sql.includes("FROM chat_write_fence")) {
        return [[{ status: fence.status, run_id: params?.runId, suspend_path: params?.suspendKey }]];
      }
      if (sql.includes("FROM workflow_run")) {
        return [[{ status: "suspended", state: null }]];
      }
      // 受栅栏写端点事务内的业务查询：sheet 元数据、目标记录、MERGE/CREATE 落库。
      if (sql.includes("FROM ONLY $sheet")) {
        return [[{ id: "sheet:s1", table_name: "p1",
          column_defs: [{ key: "field_1", label: "field 1", field_type: "checkbox" }] }]];
      }
      if (sql.includes("FROM ONLY $record")) {
        return [[{ id: "p1:v1", field_1: true }]];
      }
      if (sql.includes("UPDATE $record MERGE") || sql.includes("CREATE type::table")) {
        return [[{ id: "p1:v1" }]];
      }
      return [[{ id: "workflow_run:fixture", resume_fence: params?.fence }]];
    },
    async beginTransaction() {
      return {
        query: (sql: string, params?: Record<string, unknown>) => session.query(sql, params),
        commit: async () => {},
        cancel: async () => {},
      };
    },
  } as unknown as Surreal;
  return { session, fence };
}

const fakeSession = makeFenceSession().session;

// 默认会话工厂：每次签会话给一个全新栅栏实例（fence 状态按会话隔离）。
// 需要跨请求共享栅栏状态的用例（写后 resume）显式注入同一个 makeFenceSession()。
const okSessionFactory: CallerSessionFactory = async () => makeFenceSession().session;

function closableSession() {
  const closed: string[] = [];
  return {
    session: {
      async close() {
        closed.push("closed");
      },
    } as unknown as Surreal,
    closed,
  };
}

type StartCall = { message: string; session: Surreal; runId: string; userContext?: unknown; composerMode?: "chat" | "resource-search" };
type ResumeCall = { runId: string; decision: unknown; session: Surreal };

function stubService(
  overrides: Partial<AiChatService> = {},
): AiChatService & { startCalls: StartCall[]; resumeCalls: ResumeCall[] } {
  const startCalls: StartCall[] = [];
  const resumeCalls: ResumeCall[] = [];
  return {
    startCalls,
    resumeCalls,
    async startChat(input) {
      startCalls.push({ message: input.message, session: input.surrealSession, runId: input.runId, userContext: input.userContext, composerMode: input.composerMode });
      // 后台启动语义：立即 resolve（真实实现里 workflow 在后台继续跑）。
    },
    async resumeChat(input) {
      resumeCalls.push({ runId: input.runId, decision: input.decision, session: input.surrealSession });
    },
    ...overrides,
  } as AiChatService & { startCalls: StartCall[]; resumeCalls: ResumeCall[] };
}

function makeApp(opts: {
  service?: AiChatService;
  sessionFactory?: CallerSessionFactory;
  registry?: ReturnType<typeof createRunRegistry>;
  deliveries?: ChatDeliveryStore;
  allowance?: Parameters<typeof createAiChatRoutes>[0]["allowance"];
  assertWorkspaceWritable?: Parameters<typeof createAiChatRoutes>[0]["assertWorkspaceWritable"];
  /** LCA14：默认放行；注入 disabled/抛错替身覆盖开关拒绝与 fail closed 路径。 */
  rolloutGates?: import("../rollout/gate-check").RolloutGateChecker;
  /** 传 undefined 时用真实 requireOidc（用于鉴权失败用例）。 */
  requireUser?: (() => MiddlewareHandler<AppBindings>) | "real";
}) {
  const app = new Hono<AppBindings>();
  app.onError(handleError);
  app.route(
    "/",
    createAiChatRoutes({
      service: opts.service ?? stubService(),
      createCallerSession: opts.sessionFactory ?? okSessionFactory,
      registry: opts.registry ?? createRunRegistry(),
      deliveries: opts.deliveries,
      allowance: opts.allowance,
      assertWorkspaceWritable: opts.assertWorkspaceWritable,
      rolloutGates: opts.rolloutGates ?? (async () => "enabled"),
      requireUser: opts.requireUser === "real" ? undefined : (opts.requireUser ?? (() => useUser())),
    }),
  );
  return app;
}

describe("POST /api/chat", () => {
  test("中英文使用相同的权限和额度参数，切换语言后重试复用原结果", async () => {
    const parameters = [];
    for (const uiLocale of ["zh", "en"] as const) {
      const defaultContext = createDefaultAiContextSnapshot();
      let row: DeliveryRow | undefined;
      const reserveCalls: Parameters<AiAllowanceGate["reserve"]>[0][] = [];
      const finishCalls: Parameters<AiAllowanceGate["finishByRun"]>[0][] = [];
      const permissions: [string, string][] = [];
      const callerTokens: string[] = [];
      const starts: string[] = [];
      const session = {
        async query(sql: string, params?: Record<string, unknown>) {
          if (sql.includes("INSERT INTO chat_delivery")) {
            row ??= params?.content as DeliveryRow;
            return [[row]];
          }
          if (sql.includes("SET status = \"complete\"") && row) {
            row = { ...row, status: "complete", envelope: String(params?.envelope) };
            return [[row]];
          }
          if (sql.includes("SELECT * FROM chat_delivery")) return [[row]];
          if (sql.includes("RETURN fn::current_user() !=")) return [true];
          if (sql.includes("RETURN fn::current_user()")) return ["user:quota-fixture"];
          return [[]];
        },
      } as unknown as Surreal;
      const app = makeApp({
        deliveries: new ChatDeliveryStore("a".repeat(64)),
        sessionFactory: async token => { callerTokens.push(token); return session; },
        rolloutGates: async (database, feature) => { permissions.push([database, feature]); return "enabled"; },
        allowance: {
          async reserve(input) { reserveCalls.push(input); return { metered: true }; },
          async finishByRun(input) { finishCalls.push(input); },
        },
        service: stubService({
          async startChat(input) {
            expect(input.surrealSession).toBe(session);
            expect(input.ownerSubject).toBe(testUser.subject);
            starts.push(input.userContext?.uiLocale ?? "");
            const message = {
              id: "recorded-reply", role: "assistant" as const, content: "已保存的原文 [1]",
              createdAt: "2026-12-05T00:00:00Z", context: input.userContext ?? defaultContext,
              citations: [{ index: 1, resourceId: "resource_item:test", title: "引文", evidence: [{ order: 0, text: "原文" }] }],
            };
            await input.onResult?.({ kind: "done", runId: input.runId, message, toolCalls: [] }, []);
            await input.onTerminal?.("success");
          },
        }),
      });
      const message = "What is the answer?";
      const post = (contextLocale: "zh" | "en", question = message) => app.request("/api/chat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: question, contextSnapshot: { ...defaultContext, uiLocale: contextLocale }, idempotencyKey: "same-request" }),
      });
      const response = await post(uiLocale);
      expect(response.status).toBe(200);
      const { runId } = await response.json() as { runId: string };
      // 在中文例覆盖已有快照的旧摘要格式，英文例覆盖新格式。
      if (row && uiLocale === "zh") row.request_hash = requestDigest(JSON.stringify([
        message, { uiLocale, ...defaultContext }, null,
      ]));
      const retry = await post(uiLocale === "zh" ? "en" : "zh");
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({
        runId,
        result: { message: { content: "已保存的原文 [1]", citations: [{ title: "引文", evidence: [{ text: "原文" }] }] } },
      });
      expect((await post(uiLocale, "A different request")).status).toBe(409);
      expect(starts).toEqual([uiLocale]);
      expect(reserveCalls).toEqual([{
        db: "ws_demo", actor: reserveCalls[0]?.actor, channel: "interactive", actionKey: AI_CHAT_ACTION_KEY,
        idempotencyKey: `chat:${requestDigest(JSON.stringify([testUser.subject, "same-request"]))}`, runId,
      }]);
      expect(finishCalls).toEqual(Array.from({ length: 2 }, () => ({ db: "ws_demo", runId, outcome: "success" })));
      expect(String(reserveCalls[0]?.actor)).toBe("user:quota-fixture");
      const [{ runId: _runId, ...reserve }] = reserveCalls as [typeof reserveCalls[number]];
      parameters.push({ reserve, permissions, callerTokens });
    }
    expect(parameters[0]).toEqual(parameters[1]);
  });

  test("composerMode=resource-search 透传给 service；非法值被丢弃", async () => {
    const service = stubService();
    const app = makeApp({ service });

    const ok = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "查找设备故障案例", composerMode: "resource-search" }),
    });
    expect(ok.status).toBe(200);
    expect(service.startCalls[0]?.composerMode).toBe("resource-search");

    const bogus = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "嗨", composerMode: "root-mode" }),
    });
    expect(bogus.status).toBe(200);
    expect(service.startCalls[1]?.composerMode).toBeUndefined();
  });

  test("有效 token + message → 200 返回 runId / streamUrl / streamToken，并后台启动 workflow", async () => {
    const service = stubService();
    const app = makeApp({ service });

    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "打开巡检工作簿" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; streamUrl: string; streamToken: string };
    expect(body.runId).toBeTruthy();
    expect(body.streamToken).toBeTruthy();
    expect(body.streamUrl).toBe(`/api/chat/stream?runId=${body.runId}`);

    // workflow 已用调用者 session + message + 同一 runId 在后台启动
    expect(service.startCalls).toHaveLength(1);
    expect(service.startCalls[0].message).toBe("打开巡检工作簿");
    expect(service.startCalls[0].session).toBeDefined();
    expect(service.startCalls[0].runId).toBe(body.runId);
  });

  test("省略 contextSnapshot → 照常受理，service 层注入合法默认快照；提供了非法快照则 400 且不建会话", async () => {
    const service = stubService();
    let sessionCreated = 0;
    const app = makeApp({
      service,
      sessionFactory: async () => {
        sessionCreated += 1;
        return fakeSession;
      },
    });

    const ok = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "打开巡检工作簿" }),
    });
    expect(ok.status).toBe(200);
    expect(service.startCalls).toHaveLength(1);
    expect(service.startCalls[0]?.userContext).toBeUndefined();

    const bad = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x", contextSnapshot: { route: {} } }),
    });
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { error?: { code?: string } };
    expect(badBody.error?.code).toBe("chat-context-invalid");
    expect(service.startCalls).toHaveLength(1);
    // 校验在 signIn 之前完成：非法快照不消耗一次 caller session
    expect(sessionCreated).toBe(1);
  });

  test("合法 contextSnapshot 通过校验并透传（多余键被剥离）", async () => {
    const service = stubService();
    const app = makeApp({ service });

    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: "打开工作簿",
        contextSnapshot: {
          route: { screen: "home" },
          workbook: null,
          sheet: null,
          selectedRow: null,
          contextHint: "当前在应用首页",
          workspaceSlug: "ws_demo",
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(service.startCalls[0]?.userContext).toEqual({
      route: { screen: "home" },
      workbook: null,
      sheet: null,
      selectedRow: null,
      contextHint: "当前在应用首页",
    });
  });

  test("缺 Bearer token → 401（真实 requireOidc）", async () => {
    const app = makeApp({ requireUser: "real" });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    expect(res.status).toBe(401);
  });

  test("token scope 指向的 workspace SIGNIN 失败 → 403，且不启动 workflow", async () => {
    const service = stubService();
    const app = makeApp({
      service,
      sessionFactory: async () => {
        throw new Error("authenticate rejected: token not scoped to this workspace as admin");
      },
    });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    expect(res.status).toBe(403);
    expect(service.startCalls).toHaveLength(0);
  });

  test("workflow 服务启动前失败 → 关闭已经 authenticate 的 caller session", async () => {
    const { session, closed } = closableSession();
    const app = makeApp({
      sessionFactory: async () => session,
      service: stubService({
        async startChat() {
          throw new Error("service boot failed");
        },
      }),
    });

    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });

    expect(res.status).toBe(500);
    expect(closed).toEqual(["closed"]);
  });

  test("同一调用者并发两次 → 两个独立 runId，registry 各注册一条且 owner 为调用者", async () => {
    const registry = createRunRegistry();
    const app = makeApp({ registry });

    const post = () =>
      app
        .request("/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: "并发" }),
        })
        .then((r) => r.json() as Promise<{ runId: string; streamToken: string }>);

    const [a, b] = await Promise.all([post(), post()]);

    expect(a.runId).not.toBe(b.runId);
    for (const r of [a, b]) {
      const record = registry.get(r.runId);
      expect(record?.ownerSubject).toBe(testUser.subject);
      expect(record?.streamToken).toBe(r.streamToken);
    }
  });

  test("返回的 streamToken 是 run-scoped：registry.resolveStreamToken(runId, token) 命中", async () => {
    const registry = createRunRegistry();
    const app = makeApp({ registry });

    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    const { runId, streamToken } = (await res.json()) as { runId: string; streamToken: string };

    expect(registry.resolveStreamToken({ runId, streamToken })?.ownerSubject).toBe(testUser.subject);
    // 错误 token 不命中
    expect(registry.resolveStreamToken({ runId, streamToken: "wrong" })).toBeUndefined();
  });

  test("resume：本人持有的 suspended run → 用新 session 推进，提交 decision，返回同一 runId", async () => {
    const registry = createRunRegistry();
    const service = stubService();
    const app = makeApp({ registry, service });

    // 先起一个 run，模拟它已 suspend，再 resume。
    const start = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "找张三的记录" }),
    });
    const { runId } = (await start.json()) as { runId: string };

    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resume: { runId, decision: { kind: "candidate-chosen", candidateId: "record:abc" } },
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; streamUrl: string; streamToken: string };
    expect(body.runId).toBe(runId);
    expect(body.streamUrl).toBe(`/api/chat/stream?runId=${runId}`);

    expect(service.resumeCalls).toHaveLength(1);
    expect(service.resumeCalls[0].runId).toBe(runId);
    expect(service.resumeCalls[0].decision).toEqual({ kind: "candidate-chosen", candidateId: "record:abc" });
    // 用新建的 session（workflow state 不持有旧 session）
    expect(service.resumeCalls[0].session).toBeDefined();
  });

  test("resume endpoint：POST /api/chat/runs/:runId/resume 提交 decision 并返回新的 streamToken", async () => {
    const registry = createRunRegistry();
    const service = stubService();
    const app = makeApp({ registry, service });

    const start = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "找张三的记录" }),
    });
    const { runId, streamToken: firstToken } = (await start.json()) as { runId: string; streamToken: string };

    const res = await app.request(`/api/chat/runs/${runId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: { kind: "candidate-chosen", candidateId: "record:abc" } }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; streamUrl: string; streamToken: string };
    expect(body).toMatchObject({
      runId,
      streamUrl: `/api/chat/stream?runId=${runId}`,
    });
    expect(body.streamToken).toBeTruthy();
    expect(body.streamToken).not.toBe(firstToken);
    expect(registry.resolveStreamToken({ runId, streamToken: body.streamToken })?.ownerSubject).toBe(testUser.subject);
    expect(service.resumeCalls).toHaveLength(1);
    expect(service.resumeCalls[0].decision).toEqual({ kind: "candidate-chosen", candidateId: "record:abc" });
  });

  test("resume：用别人的 runId → 403，不调用 resumeChat", async () => {
    const registry = createRunRegistry();
    const service = stubService();

    // owner 是别人
    const ownerApp = makeApp({ registry, service, requireUser: () => useUser("someone-else") });
    const start = await ownerApp.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    const { runId } = (await start.json()) as { runId: string };

    // 当前用户（testUser）试图 resume 别人的 run
    const app = makeApp({ registry, service });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resume: { runId, decision: { kind: "write-confirmed" } } }),
    });

    expect(res.status).toBe(403);
    expect(service.resumeCalls).toHaveLength(0);
  });

  describe("PG-1 栅栏：写后 resume 放行一次、决策落定后拒写", () => {
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    const post = (app: ReturnType<typeof makeApp>, path: string, body: unknown) =>
      app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    test("正常确认流：proposal-write 200（消费+写）→ resume write-confirmed 200（放行一次）→ 重放 resume 409", async () => {
      const fs = makeFenceSession();
      const service = stubService();
      const app = makeApp({ service, sessionFactory: async () => fs.session });

      // 步骤1：受栅栏写——消费 pending→consumed 并落业务写。
      const write = await post(app, "/api/chat/runs/run-1/proposal-write", {
        suspendKey: "execute-one#0", intent, values: { field_1: false },
      });
      expect(write.status).toBe(200);
      expect(fs.fence.status).toBe("consumed");

      // 步骤2：同一次确认的收尾 resume——consumed + write-confirmed → 放行并置 resumed。
      const resume = await post(app, "/api/chat/runs/run-1/resume", {
        runId: "run-1", decision: { kind: "write-confirmed" }, suspendKey: "execute-one#0",
      });
      expect(resume.status).toBe(200);
      expect(service.resumeCalls).toHaveLength(1);
      expect(fs.fence.status).toBe("resumed");

      // 步骤3：第二标签页/重放的 resume——已 resumed → 具名 409，不再触达 resumeChat。
      const replay = await post(app, "/api/chat/runs/run-1/resume", {
        runId: "run-1", decision: { kind: "write-confirmed" }, suspendKey: "execute-one#0",
      });
      expect(replay.status).toBe(409);
      expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("chat-write-fence-consumed");
      expect(service.resumeCalls).toHaveLength(1);
    });

    test("write-rejected 决策落定栅栏 → 同 suspendKey 迟到确认具名拒绝、零写入", async () => {
      const fs = makeFenceSession();
      const service = stubService();
      const app = makeApp({ service, sessionFactory: async () => fs.session });

      // 用户「全部忽略」：resume write-rejected 认领 pending→resumed。
      const reject = await post(app, "/api/chat/runs/run-1/resume", {
        runId: "run-1", decision: { kind: "write-rejected" }, suspendKey: "execute-one#0",
      });
      expect(reject.status).toBe(200);
      expect(service.resumeCalls).toHaveLength(1);
      expect(fs.fence.status).toBe("resumed");

      // 另一标签页迟到确认同一 suspend：run 未终态但栅栏已落定 → 具名 409、零写入。
      const late = await post(app, "/api/chat/runs/run-1/proposal-write", {
        suspendKey: "execute-one#0", intent, values: { field_1: false },
      });
      expect(late.status).toBe(409);
      expect(((await late.json()) as { error: { code: string } }).error.code).toBe("chat-write-fence-consumed");
    });

    test("consumed（已写）上的 write-rejected → 409：确认后不能再忽略", async () => {
      const fs = makeFenceSession();
      const app = makeApp({ sessionFactory: async () => fs.session });

      const write = await post(app, "/api/chat/runs/run-1/proposal-write", {
        suspendKey: "execute-one#0", intent, values: { field_1: false },
      });
      expect(write.status).toBe(200);

      const reject = await post(app, "/api/chat/runs/run-1/resume", {
        runId: "run-1", decision: { kind: "write-rejected" }, suspendKey: "execute-one#0",
      });
      expect(reject.status).toBe(409);
    });

    test("resume 投递失败 → 认领回滚到原状态，可重试", async () => {
      const fs = makeFenceSession();
      let calls = 0;
      const service = stubService({
        async resumeChat() { calls += 1; if (calls === 1) throw new Error("upstream boom"); },
      });
      const app = makeApp({ service, sessionFactory: async () => fs.session });

      const first = await post(app, "/api/chat/runs/run-1/resume", {
        runId: "run-1", decision: { kind: "write-rejected" }, suspendKey: "execute-one#0",
      });
      expect(first.status).not.toBe(200);
      // 认领被回滚：栅栏回到 pending，不是永久锁死在 resumed。
      expect(fs.fence.status).toBe("pending");

      const retry = await post(app, "/api/chat/runs/run-1/resume", {
        runId: "run-1", decision: { kind: "write-rejected" }, suspendKey: "execute-one#0",
      });
      expect(retry.status).toBe(200);
      expect(fs.fence.status).toBe("resumed");
    });

    test.each([false, true])("管理员续跑终态独立结算，仅在可写时释放恢复窗口（失效=%s）", async (lapse) => {
      let lapsed = false;
      let terminal: Parameters<AiChatService["resumeChat"]>[0]["onTerminal"];
      const finishCalls: Parameters<AiAllowanceGate["finishByRun"]>[0][] = [];
      const queries: string[] = [];
      const base = makeFenceSession().session;
      const session = {
        query(sql: string, params?: Record<string, unknown>) {
          queries.push(sql);
          return base.query(sql, params);
        },
      } as unknown as Surreal;
      const app = makeApp({
        sessionFactory: async () => session,
        service: stubService({ async resumeChat(input) { terminal = input.onTerminal; } }),
        assertWorkspaceWritable: async () => {
          if (lapsed) throw new Error("workspace-read-only");
        },
        allowance: {
          reserve: async () => ({ metered: true }),
          finishByRun: async (input) => { finishCalls.push(input); },
        },
      });
      const response = await post(app, "/api/chat/runs/run-1/resume", {
        runId: "run-1", decision: { kind: "write-rejected" }, suspendKey: "execute-one#0",
      });
      expect(response.status).toBe(200);
      expect(queries.some(sql => sql.includes("SET resume_fence"))).toBe(true);
      expect(terminal).toBeDefined();
      lapsed = lapse;
      await terminal?.("failed");
      expect(finishCalls).toEqual([{ db: "ws_demo", runId: "run-1", outcome: "failure" }]);
      expect(queries.some(sql => sql.includes("UNSET resume_fence"))).toBe(!lapse);
    });
  });
});

describe("LCA14 legal_research_ai 灰度开关", () => {
  test("开关 disabled → 新 run 403（legal-research-ai-suspended），不签会话不启动 workflow", async () => {
    const service = stubService();
    let sessions = 0;
    const app = makeApp({
      service,
      rolloutGates: async () => "disabled",
      sessionFactory: async () => {
        sessions += 1;
        return fakeSession;
      },
    });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "检索案例" }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("legal-research-ai-suspended");
    expect(sessions).toBe(0);
    expect(service.startCalls).toHaveLength(0);
  });

  test("开关读失败 → 503 fail closed，不启动 workflow", async () => {
    const service = stubService();
    const app = makeApp({
      service,
      rolloutGates: async () => { throw new Error("control plane down"); },
    });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("legal-research-ai-unavailable");
    expect(service.startCalls).toHaveLength(0);
  });

  test("开关 disabled → 暂停 run 续跑也被拒（resume = 新模型调用）", async () => {
    const registry = createRunRegistry();
    const service = stubService();
    // 开启态启动 run，随后关闭开关再续跑。
    const gate = { state: "enabled" as "enabled" | "disabled" };
    const app = makeApp({ registry, service, rolloutGates: async () => gate.state });
    const start = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    const { runId } = (await start.json()) as { runId: string };
    gate.state = "disabled";
    const res = await app.request(`/api/chat/runs/${runId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: { kind: "write-confirmed" } }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("legal-research-ai-suspended");
    expect(service.resumeCalls).toHaveLength(0);
  });
});


describe("GET /api/chat/runs/:runId/result", () => {
  const runId = "4fbbac27-20a3-4cc7-a6e5-f1d974b08393";
  const url = "/api/chat/runs/" + runId + "/result";
  const message = {
    id: "synthetic-final", role: "assistant" as const, content: "合成已交付结果",
    createdAt: "2026-12-01T00:00:00.000Z", context: createDefaultAiContextSnapshot(),
  };
  const event = { kind: "done" as const, runId, message, toolCalls: [] };

  async function fixture(initial: DeliveryRow["status"] = "running", platformEvidence = false, terminal = true) {
    const deliveries = new ChatDeliveryStore("b".repeat(64));
    const row: DeliveryRow = { run_id: runId, nonce: "n1", request_hash: "h1", status: initial,
      ...(initial === "complete" && terminal ? { run_diagnostic: { runId, reason: "success" } } : {}) };
    if (initial === "complete") await deliveries.save({
      async query(sql, params) {
        if (sql.includes("UPDATE chat_delivery")) row.envelope = params?.envelope as string;
        return [[row]];
      },
    } as unknown as Surreal, "ws_demo", testUser.subject, { event, proofs: platformEvidence
      ? [{ authorization: { kind: "ready", workspaceId: "ws_demo" }, platform: [], private: [] }]
      : [] });

    const service = stubService();
    const registry = createRunRegistry();
    const { streamToken } = registry.register({ runId, ownerSubject: testUser.subject, ownerDatabase: "ws_demo" });
    const ledger: string[] = [];
    const queries: string[] = [];
    function caller(opts: { rowVisible?: boolean; active?: boolean; subject?: string; db?: string; anonymous?: boolean } = {}) {
      return makeApp({
        deliveries, registry, service,
        requireUser: opts.anonymous ? "real" : () => async (c, next) => {
          c.set("user", { ...testUser, subject: opts.subject ?? testUser.subject, raw: { ...testUser.raw, db: opts.db ?? "ws_demo" } });
          await next();
        },
        sessionFactory: async () => ({
          async close() {},
          async query(sql: string, params: Record<string, unknown>) {
            queries.push(sql);
            if (sql.includes("FROM chat_delivery")) {
              expect(sql).toContain("owner_user = fn::current_user()");
              expect(sql).toContain("disabled_at");
              expect(params.runId).toBe(runId);
              return [opts.rowVisible === false ? [] : [row]];
            }
            if (sql.startsWith("RETURN fn::current_user()")) return [opts.active !== false];
            throw new Error("Unexpected query in read-only result path");
          },
        } as unknown as Surreal),
        allowance: {
          async reserve() { ledger.push("reserve"); return { metered: true }; },
          async finishByRun() { ledger.push("finish"); },
        },
      });
    }
    return {caller, streamToken, registry, ledger, service, queries};
  }

  test.each(["running", "suspended", "failed"] as const)("%s 只给 204，看不到挂起详情，不换票", async (status) => {
    const f = await fixture(status);
    const result = await f.caller().request(url);
    expect(result.status).toBe(204);
    expect(await result.text()).toBe("");
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(f.queries).toHaveLength(1);
    expect(f.registry.resolveStreamToken({ runId, streamToken: f.streamToken })).toBeDefined();
    expect(f.service.startCalls).toEqual([]);
    expect(f.service.resumeCalls).toEqual([]);
    expect(f.ledger).toEqual([]);
  });

  test("正文已落盘、原轮成功收尾尚未确认时仍为 204", async () => {
    const f = await fixture("complete", false, false);
    const response = await f.caller().request(url);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(f.ledger).toEqual([]);
  });

  test("本人并发查回已提交终态，零业务写入、零新轮、零换票或额度操作", async () => {
    const f = await fixture("complete");
    const app = f.caller();
    const results = await Promise.all([app.request(url), app.request(url)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(results.map((r) => r.headers.get("cache-control"))).toEqual(["private, no-store", "private, no-store"]);
    expect(await Promise.all(results.map((r) => r.json()))).toEqual([event, event]);
    expect(f.queries).toHaveLength(4);
    expect(f.registry.resolveStreamToken({ runId, streamToken: f.streamToken })).toBeDefined();
    expect(f.service.startCalls).toEqual([]);
    expect(f.service.resumeCalls).toEqual([]);
    expect(f.ledger).toEqual([]);
  });

  test("已交付不绕过当前证据授权：复核不可用时不返回正文", async () => {
    const f = await fixture("complete", true);
    const response = await f.caller().request(url);
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain(message.content);
    expect(f.ledger).toEqual([]);
  });

  test("未认证、他人、停用 caller 或错误库均无正文；密文绑定身份和工作区", async () => {
    const f = await fixture("complete");
    const cases = [
      [{ anonymous: true }, 401], [{ rowVisible: false }, 403],
      [{ active: false }, 409], [{ subject: "other" }, 409], [{ db: "ws_other" }, 409],
    ] as const;
    await Promise.all(cases.map(async ([options, status]) => {
      const response = await f.caller(options).request(url);
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain(message.content);
    }));
    expect(f.ledger).toEqual([]);
  });
});

describe("POST /api/chat/runs/:runId/recover", () => {
  const deliveries = new ChatDeliveryStore("a".repeat(64));
  const writeConfirmPayload = {
    kind: "await-write-confirm",
    intent: {
      type: "row-patch-proposal",
      sheetId: "sheet:items",
      recordId: "ent_items:one",
      proposals: [
        { field: "amount", currentValue: 100, suggestedValue: 250, basis: "依据巡检附件二", confidence: "high" },
      ],
    },
  };

  /** 会话按语句分派：chat_delivery 行 + workflow_run 行 + fn::current_user() 校验。 */
  function recoverSession(input: {
    deliveryStatus: "running" | "suspended" | "complete" | "failed";
    workflowRow?: { status: string; state: unknown } | null;
  }) {
    const queries: string[] = [];
    const session = {
      close: async () => {},
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes("FROM chat_delivery")) {
          return [[{ run_id: "run-1", nonce: "n1", request_hash: "h1", status: input.deliveryStatus }]];
        }
        if (sql.includes("FROM workflow_run")) {
          return [input.workflowRow ? [input.workflowRow] : []];
        }
        if (sql.includes("RETURN fn::current_user() != NONE")) return [true];
        return [[]];
      },
    } as unknown as Surreal;
    return { session, queries };
  }

  test("恢复正在运行的原 run 只改签 stream token，无需启动或预留 AI 额度", async () => {
    const registry = createRunRegistry();
    const original = registry.register({ runId: "run-1", ownerSubject: testUser.subject });
    const { session } = recoverSession({ deliveryStatus: "running" });
    const service = stubService();
    const usageCalls: string[] = [];
    const app = makeApp({
      registry,
      deliveries,
      service,
      sessionFactory: async () => session,
      allowance: {
        async reserve() { usageCalls.push("reserve"); return { metered: true }; },
        async resume() { usageCalls.push("resume"); return { metered: true }; },
        async finishByRun() { usageCalls.push("finish"); },
      },
    });

    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json() as { runId: string; streamUrl: string; streamToken: string };
    expect(body).toMatchObject({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1" });
    expect(body.streamToken).not.toBe(original.streamToken);
    expect(registry.resolveStreamToken({ runId: "run-1", streamToken: body.streamToken })?.ownerSubject).toBe(testUser.subject);
    expect(service.startCalls).toEqual([]);
    expect(service.resumeCalls).toEqual([]);
    expect(usageCalls).toEqual([]);
  });

  test("快照终态 failed 且有栅栏覆盖但无写凭据：409 chat-run-rerun-safe——服务端证明可安全重跑", async () => {
    const base = recoverSession({
      deliveryStatus: "failed",
      workflowRow: { status: "failed", state: { context: {} } },
    });
    const inner0 = base.session;
    const session = {
      close: inner0.close,
      async query(sql: string, params?: Record<string, unknown>) {
        // 覆盖证明：研究类 suspend 的 pending 栅栏行——受栅栏覆盖但从未确认任何业务写
        if (sql.includes("FROM chat_write_fence")) return [[{ status: "pending", consumed_by: null }]];
        return inner0.query(sql, params);
      },
    } as unknown as Surreal;
    const service = stubService();
    const usageCalls: string[] = [];
    const app = makeApp({
      deliveries, service, sessionFactory: async () => session,
      allowance: {
        async reserve() { usageCalls.push("reserve"); return { metered: true }; },
        async resume() { usageCalls.push("resume"); return { metered: true }; },
        async finishByRun() { usageCalls.push("finish"); },
      },
    });
    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("chat-run-rerun-safe");
    // 核对动作本身零预留零启动
    expect(usageCalls).toEqual([]);
    expect(service.startCalls).toEqual([]);
  });

  test("快照终态 failed 但存在 consumed 写栅栏（写已提交）：409 歧义码——绝不放行重生成", async () => {
    const base = recoverSession({
      deliveryStatus: "failed",
      workflowRow: { status: "failed", state: { context: {} } },
    });
    const inner = base.session;
    const session = {
      close: inner.close,
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("FROM chat_write_fence")) return [[{ status: "consumed", consumed_by: "write-confirmed" }]];
        return inner.query(sql, params);
      },
    } as unknown as Surreal;
    const app = makeApp({ deliveries, sessionFactory: async () => session });
    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    // 结果未知档：不是 rerun-safe——写已提交，新轮会并提同一业务动作
    expect(body.error.code).toBe("chat-run-not-running");
  });

  test("旧轮无任何栅栏记录（栅栏部署前）：查不到记录≠安全——409 歧义码，零预留零新轮", async () => {
    const { session } = recoverSession({
      deliveryStatus: "failed",
      workflowRow: { status: "failed", state: { context: {} } },
    });
    // recoverSession 对 chat_write_fence 默认返回空集——正是「旧轮零栅栏行」的形态，
    // 但旧轮可能写过业务数据（栅栏部署前不受覆盖），绝不可当可安全重生成。
    const service = stubService();
    const usageCalls: string[] = [];
    const app = makeApp({
      deliveries, service, sessionFactory: async () => session,
      allowance: {
        async reserve() { usageCalls.push("reserve"); return { metered: true }; },
        async resume() { usageCalls.push("resume"); return { metered: true }; },
        async finishByRun() { usageCalls.push("finish"); },
      },
    });
    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("chat-run-not-running");
    expect(body.error.code).not.toBe("chat-run-rerun-safe");
    expect(usageCalls).toEqual([]);
    expect(service.startCalls).toEqual([]);
  });

  test("写凭据查询报错 ≠ 查无记录：409 歧义码——绝不放行重生成，零预留零新轮", async () => {
    const base = recoverSession({
      deliveryStatus: "failed",
      workflowRow: { status: "failed", state: { context: {} } },
    });
    const inner = base.session;
    const session = {
      close: inner.close,
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("FROM chat_write_fence")) throw new Error("connection lost mid-read");
        return inner.query(sql, params);
      },
    } as unknown as Surreal;
    const service = stubService();
    const usageCalls: string[] = [];
    const app = makeApp({
      deliveries, service, sessionFactory: async () => session,
      allowance: {
        async reserve() { usageCalls.push("reserve"); return { metered: true }; },
        async resume() { usageCalls.push("resume"); return { metered: true }; },
        async finishByRun() { usageCalls.push("finish"); },
      },
    });
    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("chat-run-not-running");
    expect(body.error.code).not.toBe("chat-run-rerun-safe");
    expect(usageCalls).toEqual([]);
    expect(service.startCalls).toEqual([]);
  });

  test("已确认写但栅栏已推进 resumed（续跑后失败）：409 歧义码——不误开新轮、不预留新额度", async () => {
    const base = recoverSession({
      deliveryStatus: "failed",
      workflowRow: { status: "failed", state: { context: {} } },
    });
    const inner = base.session;
    const session = {
      close: inner.close,
      async query(sql: string, params?: Record<string, unknown>) {
        // consumed → resumed 是写确认续跑后的真实落点：只查 consumed 的实现会把这条漏掉
        if (sql.includes("FROM chat_write_fence")) return [[{ status: "resumed", consumed_by: "write-confirmed" }]];
        return inner.query(sql, params);
      },
    } as unknown as Surreal;
    const service = stubService();
    const usageCalls: string[] = [];
    const app = makeApp({
      deliveries, service, sessionFactory: async () => session,
      allowance: {
        async reserve() { usageCalls.push("reserve"); return { metered: true }; },
        async resume() { usageCalls.push("resume"); return { metered: true }; },
        async finishByRun() { usageCalls.push("finish"); },
      },
    });
    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("chat-run-not-running");
    expect(body.error.code).not.toBe("chat-run-rerun-safe");
    expect(usageCalls).toEqual([]);
    expect(service.startCalls).toEqual([]);
  });

  test("真实挂起：交付行 suspended 但决策快照缺失——409 歧义码，零预留零新轮", async () => {
    const { session } = recoverSession({ deliveryStatus: "suspended", workflowRow: null });
    const service = stubService();
    const usageCalls: string[] = [];
    const app = makeApp({
      deliveries, service, sessionFactory: async () => session,
      allowance: {
        async reserve() { usageCalls.push("reserve"); return { metered: true }; },
        async resume() { usageCalls.push("resume"); return { metered: true }; },
        async finishByRun() { usageCalls.push("finish"); },
      },
    });
    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("chat-run-not-running");
    expect(body.error.code).not.toBe("chat-run-rerun-safe");
    expect(usageCalls).toEqual([]);
    expect(service.startCalls).toEqual([]);
    expect(service.resumeCalls).toEqual([]);
  });

  test("suspended run：返回持久化 suspendPayload，前端据此重渲染确认卡（不连 stream、不消费决策）", async () => {
    const { session } = recoverSession({
      deliveryStatus: "suspended",
      workflowRow: {
        status: "suspended",
        state: {
          suspendedPaths: { "execute-one": [0] },
          context: {
            "execute-one": { status: "suspended", suspendPayload: writeConfirmPayload, suspendedAt: 1 },
          },
        },
      },
    });
    const app = makeApp({ deliveries, sessionFactory: async () => session });

    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      runId: string; streamUrl: string; streamToken: string;
      suspended?: { kind: string; runId: string; intent?: { type: string } };
    };
    expect(body.runId).toBe("run-1");
    expect(body.suspended).toMatchObject({ kind: "await-write-confirm", runId: "run-1", intent: { type: "row-patch-proposal" } });
    // 恢复的是等待中的确认卡：不附 streamToken，不恢复活流（决策仍走 resume 契约）。
    expect(body.streamToken).toBe("");
    expect(body.streamUrl).toBe("");
  });

  test.each(["suspended", "running"])("交付行仍为 %s 时恢复已写入的确认，并拒绝重复写", async (deliveryStatus) => {
    const { session: fenceSession, fence } = makeFenceSession();
    const intent = { ...writeConfirmPayload.intent, sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    const workflowRow = {
      status: "suspended",
      state: { suspendedPaths: { "execute-one": [0] }, context: {
        "execute-one": { status: "suspended", suspendPayload: { ...writeConfirmPayload, intent }, suspendedAt: 1 },
      } },
    };
    const session = {
      close: async () => {},
      beginTransaction: () => fenceSession.beginTransaction(),
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("FROM chat_delivery")) return [[{ run_id: "run-1", status: deliveryStatus }]];
        if (sql.includes("FROM workflow_run")) return [[workflowRow]];
        if (sql.includes("RETURN fn::current_user() != NONE")) return [true];
        return fenceSession.query(sql, params);
      },
    } as unknown as Surreal;
    const service = stubService();
    const registry = createRunRegistry();
    registry.register({ runId: "run-1", ownerSubject: testUser.subject });
    const app = makeApp({ deliveries, service, registry, sessionFactory: async () => session });
    const post = (path: string, body: unknown) => app.request("/api/chat/runs/run-1/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const proposal = { suspendKey: "execute-one#0", intent, values: { field_1: false } };
    expect((await post("proposal-write", proposal)).status).toBe(200);
    expect(fence.status).toBe("consumed");

    const recovered = await post("recover", {});
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      runId: "run-1", streamToken: "", suspended: {
        kind: "await-write-confirm", suspendKey: proposal.suspendKey, writeCommitted: true,
      },
    });
    expect(fence.status).toBe("consumed");
    expect(service.resumeCalls).toHaveLength(0);
    const duplicate = await post("proposal-write", proposal);
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error.code).toBe("chat-write-fence-consumed");

    expect((await post("resume", { suspendKey: proposal.suspendKey, decision: { kind: "write-confirmed" } })).status).toBe(200);
    expect(service.resumeCalls).toHaveLength(1);
    expect(fence.status).toBe("resumed");
  });

  test("suspended 但持久态已被 resume 成 running 且 run 仍在执行窗：改签 streamToken 重挂 stream", async () => {
    const { session } = recoverSession({
      deliveryStatus: "suspended",
      workflowRow: { status: "running", state: { context: {} } },
    });
    const registry = createRunRegistry();
    // 模拟 resume 已受理、run 仍活跃。
    registry.register({ runId: "run-1", ownerSubject: testUser.subject });
    const app = makeApp({ deliveries, registry, sessionFactory: async () => session });

    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; streamUrl: string; streamToken: string; suspended?: unknown };
    expect(body.suspended).toBeUndefined();
    expect(body.streamToken).toBeTruthy();
    expect(body.streamUrl).toBe("/api/chat/stream?runId=run-1");
    expect(registry.resolveStreamToken({ runId: "run-1", streamToken: body.streamToken })?.ownerSubject).toBe(testUser.subject);
  });

  test("续跑窗口事务冲突只允许核对原轮，决策复原、零新轮和零扣费", async () => {
    const { session: fenceSession, fence } = makeFenceSession();
    const workflow = { status: "suspended", state: { suspendedPaths: { "execute-one": [0] }, context: {
      "execute-one": { status: "suspended", suspendPayload: writeConfirmPayload, suspendedAt: 1 },
    } } };
    let attempts = 0;
    const session = {
      close: async () => {},
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("UPDATE workflow_run SET resume_fence")) {
          attempts++;
          throw new QueryError({ code: -32000, message: "Transaction conflict: PRIVATE_TRACE_FIXTURE" });
        }
        if (sql.includes("FROM chat_delivery")) return [[{ run_id: "run-1", status: "suspended" }]];
        if (sql.includes("FROM workflow_run")) return [[workflow]];
        if (sql.includes("RETURN fn::current_user() != NONE")) return [true];
        return fenceSession.query(sql, params);
      },
    } as unknown as Surreal;
    const service = stubService();
    const usage: string[] = [];
    const app = makeApp({ deliveries, service, sessionFactory: async () => session,
      allowance: { async reserve(){ usage.push("reserve"); return { metered: true }; },
        async resume(){ usage.push("resume"); return { metered: true }; },
        async finishByRun(){ usage.push("finish"); } },
    });
    const r = await app.request("/api/chat/runs/run-1/resume", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "run-1", decision: { kind: "write-rejected" } }),
    });
    expect(r.status).toBe(409);
    const result = await r.text();
    expect(JSON.parse(result).error.code).toBe("chat-resume-window-busy");
    expect(result).not.toContain("PRIVATE_TRACE_FIXTURE");
    expect(attempts).toBe(1);
    expect(fence.status).toBe("pending");
    const recovered = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ runId: "run-1", suspended: { kind: "await-write-confirm" } });
    expect(usage).toEqual([]);
    expect(service.startCalls).toEqual([]);
    expect(service.resumeCalls).toEqual([]);
  });

  test("跨节点续跑已受理后，旧 origin 不重挂旧执行段或返回旧卡", async () => {
    let deliveryStatus = "suspended";
    const { session: fenceSession, fence } = makeFenceSession();
    const workflowRow = {
      status: "suspended",
      active_resume_fence: undefined as string | undefined,
      state: {
        suspendedPaths: { "execute-one": [0] },
        context: {
          "execute-one": { status: "suspended", suspendPayload: writeConfirmPayload, suspendedAt: 1 },
        },
      },
    };
    const session = {
      close: async () => {},
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("UPDATE workflow_run SET resume_fence")) workflowRow.active_resume_fence = String(params?.fence);
        if (sql.includes("FROM chat_delivery")) return [[{ run_id: "run-1", status: deliveryStatus }]];
        if (sql.includes("FROM workflow_run")) return [[workflowRow]];
        if (sql.includes("RETURN fn::current_user() != NONE")) return [true];
        return fenceSession.query(sql, params);
      },
    } as unknown as Surreal;
    const service = stubService();
    const registry = createRunRegistry();
    const app = makeApp({ deliveries, registry, service, sessionFactory: async () => session });

    const resumed = await app.request("/api/chat/runs/run-1/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "run-1", decision: { kind: "write-rejected" } }),
    });
    expect(resumed.status).toBe(200);
    expect(fence.status).toBe("resumed");
    expect(registry.get("run-1")).toBeDefined();

    const recovered = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });
    expect(service.resumeCalls).toHaveLength(1);
    expect(recovered.status).toBe(200);
    const body = await recovered.json() as { streamToken: string; suspended?: unknown };
    expect(body.suspended).toBeUndefined();
    expect(registry.resolveStreamToken({ runId: "run-1", streamToken: body.streamToken })?.resume?.fence).toBe(workflowRow.active_resume_fence);

    // 另一节点即使还缓存了同一次暂停的旧执行窗，也不能换签或重现卡片。
    const staleRegistry = createRunRegistry();
    staleRegistry.register({ runId: "run-1", ownerSubject: testUser.subject, resume: { fence: "old-fence", suspendKey: "execute-one#0" } });
    const bridge = makeApp({ deliveries, registry: staleRegistry, service, sessionFactory: async () => session });
    const recoverFromBridge = () => bridge.request("/api/chat/runs/run-1/recover", { method: "POST" });
    for (deliveryStatus of ["suspended", "running"]) {
      const unavailable = await recoverFromBridge();
      expect(unavailable.status).toBe(503);
      expect((await unavailable.json()).error.code).toBe("chat-stream-temporarily-unavailable");
    }
    workflowRow.status = "running";
    expect((await recoverFromBridge()).status).toBe(503);
    expect((await app.request("/api/chat/runs/run-1/recover", { method: "POST" })).status).toBe(200);
    expect(service.resumeCalls).toHaveLength(1);
  });

  test("suspended 且 workflow_run 不可见（他人/丢失）→ 409，不泄露 run 状态", async () => {
    const { session } = recoverSession({ deliveryStatus: "suspended", workflowRow: null });
    const app = makeApp({ deliveries, sessionFactory: async () => session });

    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });

    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("chat-run-not-running");
  });

  test("suspended 但持久载荷无法映射为已知决策事件 → 409，不伪造确认卡", async () => {
    const { session } = recoverSession({
      deliveryStatus: "suspended",
      workflowRow: {
        status: "suspended",
        state: { context: { "execute-one": { status: "suspended", suspendPayload: { kind: "unknown" }, suspendedAt: 1 } } },
      },
    });
    const app = makeApp({ deliveries, sessionFactory: async () => session });

    const res = await app.request("/api/chat/runs/run-1/recover", { method: "POST" });

    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("chat-run-not-running");
  });
});

describe("PG-1：终态诊断快照持久化（有界 best-effort）", () => {
  test("run_diagnostic 审计写挂起：有界超时收尾，不拖住/不掩盖业务终态", async () => {
    const deliveries = new ChatDeliveryStore("a".repeat(64));
    const diag = createRunDiagnostics({ auditWriteTimeoutMs: 40 });
    const queries: Array<{ sql: string; params?: Record<string, unknown> }> = [];
    const session = attachRunDiagnostics({
      close: async () => {},
      query: async (sql: string, params?: Record<string, unknown>) => {
        queries.push({ sql, params });
        if (sql.includes("INSERT INTO chat_delivery")) {
          const content = params?.content as { run_id: string; request_hash: string; nonce: string };
          return [[{ ...content, status: "running" }]];
        }
        if (sql.includes("SELECT * FROM chat_delivery")) {
          return [[{ run_id: params?.runId, status: "running" }]];
        }
        if (sql.includes("run_diagnostic")) {
          // 诊断写自身挂起：必须由 auditWriteTimeoutMs 兜底，不能拖住终态。
          return new Promise(() => {});
        }
        return [[]];
      },
    } as unknown as Surreal, diag);
    // 终态时刻仍在飞的工具操作：审计快照必须带上。
    diag.begin({ name: "analyzeRow", phase: "tool", argShape: ["sheetId"] });

    const service = stubService({
      async startChat(input) {
        await input.onTerminal?.("failed");
      },
    });
    const app = makeApp({ service, deliveries, sessionFactory: async () => session });

    const startedAt = Date.now();
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "分析一下" }),
    });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(res.status).toBe(200);

    expect(res.headers.get("server-timing")).toMatch(/^ai_origin;dur=\d+\.\d$/);
    const diagWrite = queries.find((q) => q.sql.includes("run_diagnostic"));
    expect(diagWrite).toBeDefined();
    const snapshot = diagWrite?.params?.diag as { reason?: string; inFlight?: Array<{ name: string; phase: string }> } | undefined;
    expect(snapshot?.reason).toBe("failed");
    const timed = snapshot as typeof snapshot & { latency?: { stages: Record<string, number>; models: unknown[] } };
    expect(timed?.latency?.stages.oidcVerified).toEqual(expect.any(Number));
    expect(timed?.latency?.stages.callerVerified).toEqual(expect.any(Number));
    expect(timed?.latency?.stages.allowanceReserved).toEqual(expect.any(Number));
    expect(timed?.latency?.models).toEqual([]); // 测试服务不调用上游

    expect(snapshot?.inFlight?.[0]?.name).toBe("analyzeRow");
    expect(snapshot?.inFlight?.[0]?.phase).toBe("tool");
    // 脱敏自检：快照里不允许出现参数值/SQL 原文。
    expect(JSON.stringify(snapshot)).not.toContain("分析一下");
  });

  // 验收退回回归：onTerminal 首步 find 抛错不得跳过后续终态链——
  // status 落库、额度释放、诊断写各尽力而为且失败可见（不静默整链吞掉）。
  test.each([false, true])("onTerminal 查询失败时仍结算，只在工作区可写时保存终态和诊断（失效=%s）", async (lapse) => {
    const deliveries = new ChatDeliveryStore("a".repeat(64));
    const diag = createRunDiagnostics();
    const finishCalls: Array<{ db: string; runId: string; outcome: string }> = [];
    const queries: string[] = [];
    let lapsed = false;
    const session = attachRunDiagnostics({
      close: async () => {},
      query: async (sql: string, params?: Record<string, unknown>) => {
        queries.push(sql);
        if (sql.includes("INSERT INTO chat_delivery")) {
          const content = params?.content as { run_id: string; request_hash: string; nonce: string };
          return [[{ ...content, status: "running" }]];
        }
        if (sql.includes("RETURN fn::current_user()")) return [["user:u1"]];
        if (sql.includes("SELECT * FROM chat_delivery")) throw new Error("find exploded");
        return [[]];
      },
    } as unknown as Surreal, diag);

    const service = stubService({
      async startChat(input) {
        await input.assertWritable?.();
        lapsed = lapse;
        if (lapsed) await expect(input.assertWritable?.()).rejects.toThrow("workspace-read-only");
        await input.onTerminal?.("failed");
      },
    });
    const app = makeApp({
      service,
      deliveries,
      sessionFactory: async () => session,
      assertWorkspaceWritable: async (db) => {
        expect(db).toBe("ws_demo");
        if (lapsed) throw new Error("workspace-read-only");
      },
      allowance: {
        reserve: async () => ({ metered: true }),
        finishByRun: async (input) => { finishCalls.push(input); },
      },
    });

    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "查一下" }),
    });
    expect(res.status).toBe(200);
    const { runId } = (await res.json()) as { runId: string };

    // find 已抛错，但后续链没有断：
    expect(queries.some((sql) => sql.includes("SET status"))).toBe(!lapse);    // delivery 终态落库
    expect(finishCalls).toEqual([{ db: "ws_demo", runId, outcome: "failure" }]); // 额度释放
    expect(queries.some((sql) => sql.includes("run_diagnostic"))).toBe(!lapse); // 诊断快照写
  });
});
