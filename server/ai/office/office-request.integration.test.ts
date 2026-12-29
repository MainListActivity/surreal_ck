import { afterEach, describe, expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { StringRecordId, Surreal } from "surrealdb";
import { SignJWT, exportSPKI, generateKeyPair } from "jose";
import { homedir } from "node:os";
import { createEmployeeReconciler, watchWorkspaceReconcile } from "./employee-reconciler";
import { createEmployeeLifecycle } from "./employee-lifecycle";
import { createEmployeeRuntime, type EmployeeRuntime } from "./employee-runtime";
import { createMastraEmployeeDriver } from "./employee-mastra-runner";
import { createEmployeeTriggerRuntime, type EmployeeTriggerRuntime } from "./employee-trigger-runtime";
import {
  bootstrapOffice,
  notifyOfficeTask,
  officeManagerEmployeeId,
  reconcileOfficeWorkspace,
  wakeResolvedOfficeRequest,
  type OfficeBootstrapResult,
  type OfficeRequestWakeResult,
  notifyOfficeRequestResolved,
} from "./office-trigger-adapter";
import { registerProjectManagerHandlers } from "./project-manager";
import { createOfficeRequest } from "./office-domain";

/**
 * VO03 真实 SurrealDB 纵切：PM 经 ask_human brief 发起结构化人类请求 → 通知落
 * 同一 user_notification 收件箱 → 收件人 CAS 写终态 → wake 端点经 adapter 以
 * office-request:<id> 幂等键恰好唤醒一次后续执行 → PM 回读答复并继续任务。
 * 断言：
 * - 请求携带 task/run/trigger 关联；员工可读回自己的请求，非收件人不可见；
 * - answer/reject/cancel 都是持久终态：重复 CAS、重复点击、守卫改写全部收敛；
 * - 唤醒幂等：重复 wake、reconcile 补投撞同一触发键，不产生第二次后续执行；
 * - 唤醒丢失时 reconcile 补投——收件人不需要重新回答；
 * - 债权提醒（purpose=claims-risk）走同一收件箱且老 resolution 路径不受影响。
 */

const opened: Surreal[] = [];
const fixtures: Array<ReturnType<typeof Bun.spawn>> = [];
const reconcilers: { stop(): Promise<void> }[] = [];
const stacks = new Set<Stack>();
const pendingWakes: Promise<PromiseSettledResult<OfficeRequestWakeResult>[]>[] = [];

async function stopStack(stack: Stack, options?: { deadlineMs?: number }): Promise<void> {
  try {
    await stack.triggerRuntime.stop(options);
  } finally {
    try {
      await stack.employeeRuntime.stop();
    } finally {
      stacks.delete(stack);
    }
  }
}

afterEach(async () => {
  const failures: unknown[] = [];
  const recordFailures = (results: PromiseSettledResult<unknown>[]) => {
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  };
  try {
    // 即使业务断言先抛错，也先停投递源，再按创建的逆序结束 runtime。
    // 留给真实取消结算的宽限不变，不能等到库或连接已经被清理。
    recordFailures(await Promise.allSettled(reconcilers.splice(0).map((reconciler) => reconciler.stop())));
    for (const stack of [...stacks].reverse()) {
      recordFailures(await Promise.allSettled([stopStack(stack, { deadlineMs: 0 })]));
    }
    // 中断回归中的旧 wake 也必须结束其调用者会话，不能游离到下一个用例。
    recordFailures((await Promise.all(pendingWakes.splice(0))).flat());
  } finally {
    // 先停止 SDK 重连；并行退出本用例独占的内存库，避免关库依赖所有 WS 收到关闭帧。
    const sockets = Promise.allSettled(opened.splice(0).map((db) => db.close()));
    await Promise.all(fixtures.splice(0).map(async (proc) => {
      proc.kill();
      await proc.exited;
    }));
    await sockets;
  }
  if (failures.length > 0) throw new AggregateError(failures, "VO03 fixture shutdown failed");
});

type Fixture = {
  url: string;
  namespace: string;
  database: string;
  issuer: string;
  privateKey: CryptoKey;
  root: Surreal;
};

async function setupFixture(database: string): Promise<Fixture> {
  const port = 23000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const keys = await generateKeyPair("ES256");
  const publicKey = await exportSPKI(keys.publicKey);
  const issuer = "https://vo03-fixture.example.test";
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = Bun.spawn(
    [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "test", "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  const namespace = "main";
  const root = new Surreal();
  opened.push(root);
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* startup */ }
      await Bun.sleep(50);
    }
    const url = `ws://127.0.0.1:${port}/rpc`;
    await root.connect(url);
    await root.signin({ username: "test", password });
    await root.query(
      `DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};`,
    ).collect();
    await root.use({ namespace, database });
    for (const script of await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` })) {
      // 本地 fork 可能未启用 jwks feature；只替换 fixture 的签名验证来源，
      // 保留生产 admin/participant access 类型、AUTHENTICATE 与真实 ES256 JWT。
      const sql = script.sql.replaceAll(
        `JWT URL "${issuer}/jwks"`,
        `JWT ALGORITHM ES256 KEY ${JSON.stringify(publicKey)}`,
      );
      await root.query(sql).collect();
    }
    await root.query(`
      CREATE user:owner CONTENT {
        subject: "owner-sub", email: "owner@example.test", display_name: "Owner",
        kind: "human", is_admin: true
      };
      CREATE user:member CONTENT {
        subject: "member-sub", email: "member@example.test", display_name: "Member",
        kind: "human", is_admin: false
      };
      CREATE user:other CONTENT {
        subject: "other-sub", email: "other@example.test", display_name: "Other",
        kind: "human", is_admin: false
      };
    `).collect();
    fixtures.push(proc);
    return { url, namespace, database, issuer, privateKey: keys.privateKey, root };
  } catch (cause) {
    proc.kill();
    await proc.exited;
    throw cause;
  }
}

type SessionOptions = {
  /** 注入的底层驱动选项——测试用 websocketImpl 获得真实断线原语。 */
  driver?: ConstructorParameters<typeof Surreal>[0];
  /** connect() 选项——重连测试用更短的重试间隔。 */
  connect?: Parameters<Surreal["connect"]>[1];
};

async function jwtSession(
  fixture: Fixture,
  input: { sub: string; ac: "admin" | "participant" },
  options: SessionOptions = {},
): Promise<Surreal> {
  const claims: Record<string, unknown> = {
    ns: fixture.namespace,
    db: fixture.database,
    ac: input.ac,
    email: `${input.sub}@example.test`,
  };
  if (input.ac === "admin") claims.RL = ["Owner"];
  const token = await new SignJWT(claims)
    .setSubject(input.sub)
    .setIssuer(fixture.issuer)
    .setExpirationTime("120s")
    .setIssuedAt()
    .setProtectedHeader({ alg: "ES256", kid: "fixture" })
    .sign(fixture.privateKey);
  const db = new Surreal(options.driver);
  opened.push(db);
  await db.connect(fixture.url, options.connect);
  await db.authenticate(token);
  return db;
}

/** 断线原语：真实关闭底层 WebSocket（服务端仍在运行），SDK 走断线→自动重连路径。 */
class CuttableSocket extends WebSocket {
  static #open = new Set<CuttableSocket>();

  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    CuttableSocket.#open.add(this);
    this.addEventListener("close", () => CuttableSocket.#open.delete(this));
  }

  /** 切断当前所有底层 socket；连接 Surreal 实例保留并自动重连。 */
  static severAll(): void {
    for (const socket of [...CuttableSocket.#open]) socket.close();
  }
}

const FAST_RECONNECT: SessionOptions = {
  driver: { websocketImpl: CuttableSocket },
  connect: {
    reconnect: {
      enabled: true,
      attempts: -1,
      retryDelay: 40,
      retryDelayMax: 300,
      retryDelayMultiplier: 1,
      retryDelayJitter: 0,
    },
  },
};

/** 等 SDK 完成一次断线重连；必须在切断前调用，拿到下一次 connected 的 promise。 */
function waitForReconnect(db: Surreal): () => Promise<void> {
  let resolveNext!: () => void;
  const next = new Promise<void>((resolve) => {
    resolveNext = resolve;
  });
  const off = db.subscribe("connected", () => {
    off();
    resolveNext();
  });
  return () => next;
}

type Stack = {
  employeeRuntime: EmployeeRuntime;
  triggerRuntime: EmployeeTriggerRuntime;
  bootstrap: (input: { slug: string; callerToken: string }) => Promise<OfficeBootstrapResult>;
  wake: (input: {
    slug: string;
    callerToken: string;
    notificationId: string;
  }) => Promise<OfficeRequestWakeResult>;
};

/** token 约定："<sub>:<ac>"——admin 走 JWT access，participant 走 RECORD access。 */
function callerSessionFor(fixture: Fixture) {
  return (_db: string, token: string) => {
    const [sub, ac] = token.split(":");
    return jwtSession(fixture, { sub: sub ?? token, ac: ac === "admin" ? "admin" : "participant" });
  };
}

type QueryInterruption = {
  phase: "before" | "after";
  matches(sql: string, params: Record<string, unknown>): boolean;
  reached: boolean;
};

function buildStack(
  fixture: Fixture,
  interruption?: QueryInterruption,
  driver: Parameters<typeof createEmployeeTriggerRuntime>[0]["driver"] = createMastraEmployeeDriver,
): Stack {
  const employeeRuntime = createEmployeeRuntime({
    surrealUrl: fixture.url,
    namespace: fixture.namespace,
    rootSession: async () => ({
      query: (sql: string, params?: Record<string, unknown>) =>
        fixture.root.query(sql, params),
    }),
  });
  const lifecycle = createEmployeeLifecycle({
    resolveWorkspace: async () => ({ dbName: fixture.database }),
    callerSession: callerSessionFor(fixture),
    rootSession: async () => ({
      query: (sql: string, params?: Record<string, unknown>) =>
        fixture.root.query(sql, params),
    }),
    runtime: employeeRuntime,
  });
  const triggerRuntime = createEmployeeTriggerRuntime({
    sessions: interruption ? {
      async openSession(database, employeeId) {
        const session = await employeeRuntime.openSession(database, employeeId);
        return {
          async query<R extends unknown[] = unknown[]>(sql: string, params: Record<string, unknown> = {}): Promise<R> {
            const interrupt = async (phase: "before" | "after") => {
              if (!interruption.reached && interruption.phase === phase && interruption.matches(sql, params)) {
                interruption.reached = true;
                // 模拟进程消失：旧窗口不再提交任何状态；新 runtime 从过期租约恢复。
                await new Promise<never>(() => {});
              }
            };
            await interrupt("before");
            const result = await session.query<R>(sql, params);
            await interrupt("after");
            return result;
          },
        };
      },
      close: (database, employeeId) => employeeRuntime.close(database, employeeId),
    } : employeeRuntime,
    driver,
    // 真库夹具使用真实时钟；sleep 同时控制真实取消结算的宽限，不只是重试退避。
  });
  registerProjectManagerHandlers(triggerRuntime);
  triggerRuntime.start();
  const stack: Stack = {
    employeeRuntime,
    triggerRuntime,
    bootstrap: (input) =>
      bootstrapOffice(
        {
          lifecycle,
          triggerRuntime,
          resolveWorkspace: async () => ({ dbName: fixture.database }),
          callerSession: callerSessionFor(fixture),
        },
        input,
      ),
    wake: (input) =>
      wakeResolvedOfficeRequest(
        {
          triggerRuntime,
          resolveWorkspace: async () => ({ dbName: fixture.database }),
          callerSession: callerSessionFor(fixture),
        },
        input,
      ),
  };
  stacks.add(stack);
  return stack;
}

async function rows<T>(fixture: Fixture, sql: string, params?: Record<string, unknown>): Promise<T[]> {
  await fixture.root.use({ namespace: fixture.namespace, database: fixture.database });
  const [result] = await fixture.root.query<[T[]]>(sql, params);
  return result ?? [];
}

async function waitFor<T>(
  fn: () => Promise<T | null>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last != null && last !== false) return last;
    await Bun.sleep(100);
  }
  throw new Error("waitFor 超时：" + JSON.stringify(last));
}

/** 与浏览器侧一致的终态 CAS 写入：只有首个提交落库。 */
async function memberResolve(
  conn: Surreal,
  id: string,
  input: { action: string; text?: string },
): Promise<number> {
  const [result] = await conn.query<[unknown[]]>(
    `UPDATE $notification SET
       answer = $answer,
       resolution = $resolution,
       resolved_at = time::now()
     WHERE resolved_at = NONE
     RETURN AFTER;`,
    {
      notification: new StringRecordId(id),
      answer: { action: input.action, text: input.text ?? "", at: new Date().toISOString() },
      resolution: input.text?.trim() || `已${input.action === "answered" ? "答复" : input.action === "rejected" ? "拒绝" : "取消"}`,
    },
  );
  return (result ?? []).length;
}

test("VO03 普通夹具关停等待在途取消结算", async () => {
  const fixture = await setupFixture("ws_vo03_shutdown");
  const bootstrap = buildStack(fixture);
  const admin = await jwtSession(fixture, { sub: "owner-sub", ac: "admin" });
  await admin.query(`CREATE office_meta:office CONTENT {
    goal: "测试关停", primary_contact: user:member, state: "onboarding", import_state: "skipped"
  };`).collect();
  expect((await bootstrap.bootstrap({ slug: "acme", callerToken: "owner-sub:admin" })).kind).toBe("ok");
  const pmId = officeManagerEmployeeId(fixture.database);
  await waitFor(async () => {
    const [task] = await rows<{ status: string }>(fixture, "SELECT status FROM office_task:pm_initial");
    return task?.status === "done" ? true : null;
  });
  await stopStack(bootstrap);

  const bodyRelease = Promise.withResolvers<void>();
  const cancellation = Promise.withResolvers<void>();
  let started = false;
  let cancellationSettledAt: number | undefined;
  const stack = buildStack(fixture, undefined, () => ({
    loadRunState: async () => null,
    async start() {
      started = true;
      await bodyRelease.promise;
      return { status: "failed", error: "fixture-shutdown" };
    },
    restart: async () => { throw new Error("unexpected restart"); },
    resume: async () => { throw new Error("unexpected resume"); },
    async abort() {
      // 普通任务的取消确认有短暂延迟；真实宽限远大于此延迟。
      await Bun.sleep(120);
      cancellationSettledAt = performance.now();
      bodyRelease.resolve();
      cancellation.resolve();
    },
  }));
  stack.triggerRuntime.registerHandler("fixture-shutdown", async () => ({ ok: true }));
  const delivery = stack.triggerRuntime.enqueue({
    database: fixture.database, employeeId: pmId,
    reason: "fixture-shutdown", idempotencyKey: "fixture-shutdown-once",
  });

  try {
    await waitFor(async () => started ? true : null);
    await stopStack(stack, { deadlineMs: 0 });
    const stopReturnedAt = performance.now();
    await cancellation.promise;
    expect((await delivery).outcome).toBe("failed");
    expect(stack.triggerRuntime.metrics().shutdown.abandonedAborts).toBe(0);
    expect(cancellationSettledAt).toBeDefined();
    expect(cancellationSettledAt!).toBeLessThanOrEqual(stopReturnedAt);
    expect(stack.employeeRuntime.activeSessions()).toBe(0);
  } finally {
    bodyRelease.resolve();
    if (stacks.has(stack)) await stopStack(stack, { deadlineMs: 0 });
    await delivery;
  }
}, 60_000);

describe("VO03 人类请求一次性解决闭环（真实 SurrealDB）", () => {
  test("ask_human → 收件箱 → 答复唤醒恰好一次 → 任务续跑 done；重试/重放/reconcile 收敛", async () => {
    const fixture = await setupFixture("ws_vo03_main");
    const stack = buildStack(fixture);
    const admin = await jwtSession(fixture, { sub: "owner-sub", ac: "admin" });
    await admin.query(
      `CREATE office_meta:office CONTENT {
        goal: "合并重复债权行",
        primary_contact: user:member,
        state: "onboarding", import_state: "skipped"
      };`,
    ).collect();
    expect((await stack.bootstrap({ slug: "acme", callerToken: "owner-sub:admin" })).kind).toBe("ok");
    const pmId = officeManagerEmployeeId(fixture.database);
    await waitFor(async () => {
      const [t] = await rows<{ status?: unknown }>(fixture,
        "SELECT status FROM office_task:pm_initial");
      return t?.status === "done" ? t : null;
    });

    // admin（模拟浏览器/产品面）建一个带 ask_human brief 的任务，经 adapter 投递。
    await admin.query(
      `CREATE office_task:ask_merge CONTENT {
        goal: "确定重复债权合并口径",
        assignee: ${pmId},
        completion: "按确认口径输出合并方案报告",
        brief: { ask_human: { prompt: "两笔债权金额一致日期不同，按哪笔为准？", to: "user:member", question_type: "free-text" } }
      };`,
    ).collect();
    const dispatched = await notifyOfficeTask(stack.triggerRuntime, {
      database: fixture.database,
      assigneeId: pmId,
      taskId: "office_task:ask_merge",
    });
    expect(dispatched.outcome).toBe("completed");

    // 任务被挂起为 blocked；请求通知落同一 user_notification 收件箱，
    // 携带 task / run / trigger 关联。
    const [task] = await rows<{ status: string }>(fixture,
      "SELECT status FROM office_task:ask_merge");
    expect(task?.status).toBe("blocked");
    const requests = await rows<Record<string, unknown>>(fixture,
      `SELECT id, purpose, to_user, from_employee, task, payload, resolved_at
       FROM user_notification WHERE purpose = "office-request"`);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(String(request.id)).toMatch(/^user_notification:ofreq_office_task_ask_merge_[0-9a-f]{10}$/);
    expect(String(request.to_user)).toBe("user:member");
    expect(String(request.from_employee)).toBe(pmId);
    expect(String(request.task)).toBe("office_task:ask_merge");
    expect(request.resolved_at ?? null).toBeNull();
    const payload = request.payload as Record<string, unknown>;
    expect(payload.prompt).toBe("两笔债权金额一致日期不同，按哪笔为准？");
    expect(payload.question_type).toBe("free-text");
    expect(typeof payload.run_id).toBe("string");
    expect(String(payload.request_trigger)).toMatch(/^employee_trigger:/);
    const notificationId = String(request.id);

    // 未落终态时 wake 拒绝（409 语义），不消耗触发键。
    const premature = await stack.wake({
      slug: "acme", callerToken: "member-sub:participant", notificationId,
    });
    expect(premature.kind).toBe("unresolved");
    expect(await rows(fixture,
      `SELECT id FROM employee_trigger WHERE reason = "office-request-resolved"`)).toHaveLength(0);

    // 收件人 CAS 写终态：答复持久化。
    const member = await jwtSession(fixture, { sub: "member-sub", ac: "participant" });
    expect(await memberResolve(member, notificationId, { action: "answered", text: "以先到期的为准" }))
      .toBe(1);
    // 直接绕过浏览器 CAS 也不能改写/清空首个终态。
    await expect(member.query(
      `UPDATE $notification SET answer = { action: "rejected", text: "改口" };`,
      { notification: new StringRecordId(notificationId) },
    ).collect()).rejects.toThrow("resolution is terminal");
    // 重复提交（重复点击/刷新重试）：CAS 写不到行，首个终态不被改写。
    expect(await memberResolve(member, notificationId, { action: "rejected", text: "改口" }))
      .toBe(0);
    const [afterDup] = await rows<{ resolution: string }>(fixture,
      `SELECT resolution FROM ${notificationId}`);
    expect(afterDup?.resolution).toBe("以先到期的为准");

    // 收件人唤醒请求员工——恰好一次后续执行：PM 回读答复、留消息、任务收 done。
    const woken = await stack.wake({
      slug: "acme", callerToken: "member-sub:participant", notificationId,
    });
    expect(woken).toMatchObject({ kind: "ok" });
    await waitFor(async () => {
      const [t] = await rows<{ status?: unknown }>(fixture,
        "SELECT status FROM office_task:ask_merge");
      return t?.status === "done" ? t : null;
    });
    const answerMsg = await rows<{ id: string; author: unknown; body: string }>(fixture,
      `SELECT id, author, body FROM office_message WHERE id = office_message:pm_answer_${notificationId.replace(/[^a-zA-Z0-9_]/g, "_")}`);
    expect(answerMsg).toHaveLength(1);
    expect(String(answerMsg[0]!.author)).toBe(pmId);
    expect(answerMsg[0]!.body).toContain("已答复");
    expect(answerMsg[0]!.body).toContain("以先到期的为准");
    const [report] = await rows<{ summary: string; to: unknown }>(fixture,
      "SELECT summary, to FROM office_report:pm_answer_office_task_ask_merge");
    expect(report?.summary).toContain("以先到期的为准");
    expect(String(report!.to)).toBe("user:member");

    // 恰好一次：重复 wake 与 reconcile 都收敛 coalesced，答复消息/报告各一条。
    const dupWake = await stack.wake({
      slug: "acme", callerToken: "member-sub:participant", notificationId,
    });
    expect(dupWake).toMatchObject({ kind: "ok", outcome: "coalesced" });
    const summary = await reconcileOfficeWorkspace({
      runtime: stack.triggerRuntime,
      root: { query: (sql, params) => fixture.root.query(sql, params) },
      database: fixture.database,
    });
    expect(summary.failed).toBe(0);
    await Bun.sleep(150);
    const triggers = await rows<{ id: string }>(fixture,
      `SELECT id FROM employee_trigger WHERE reason = "office-request-resolved"`);
    expect(triggers).toHaveLength(1);
    expect(await rows(fixture,
      `SELECT id FROM office_message WHERE id = office_message:pm_answer_${notificationId.replace(/[^a-zA-Z0-9_]/g, "_")}`))
      .toHaveLength(1);

    // 员工可读回自己发出的请求（select 放行 from_employee）。
    const pm = await stack.employeeRuntime.openSession(fixture.database, pmId);
    try {
      const [visible] = await pm.query<[unknown[]]>(
        `SELECT id FROM ${notificationId};`,
      );
      expect(visible).toHaveLength(1);
    } finally {
      await stack.employeeRuntime.close(fixture.database, pmId);
    }

    await stopStack(stack);
  }, 120_000);

  test("越权与补投：非收件人读不到/写不进；唤醒丢失由 reconcile 补投；拒绝与取消都是终态", async () => {
    const fixture = await setupFixture("ws_vo03_bounds");
    const stack = buildStack(fixture);
    const admin = await jwtSession(fixture, { sub: "owner-sub", ac: "admin" });
    await admin.query(
      `CREATE office_meta:office CONTENT {
        goal: "权限与补投", primary_contact: user:member, state: "onboarding", import_state: "skipped"
      };`,
    ).collect();
    expect((await stack.bootstrap({ slug: "acme", callerToken: "owner-sub:admin" })).kind).toBe("ok");
    const pmId = officeManagerEmployeeId(fixture.database);
    await waitFor(async () => {
      const [t] = await rows<{ status?: unknown }>(fixture,
        "SELECT status FROM office_task:pm_initial");
      return t?.status === "done" ? t : null;
    });

    await admin.query(
      `CREATE office_task:ask_pick CONTENT {
        goal: "请求选择口径",
        assignee: ${pmId},
        brief: { ask_human: { prompt: "选哪个批次？", to: "user:member", question_type: "choice", options: ["A批", "B批"] } }
      };
      CREATE office_task:ask_cancel CONTENT {
        goal: "将被取消的请求",
        assignee: ${pmId},
        brief: { ask_human: { prompt: "还需要继续吗？", to: "user:member" } }
      };`,
    ).collect();
    for (const taskId of ["office_task:ask_pick", "office_task:ask_cancel"]) {
      const r = await notifyOfficeTask(stack.triggerRuntime, {
        database: fixture.database, assigneeId: pmId, taskId,
      });
      expect(r.outcome).toBe("completed");
    }
    const requests = await rows<{ id: string; task: string }>(fixture,
      `SELECT id, task FROM user_notification WHERE purpose = "office-request" ORDER BY id`);
    expect(requests).toHaveLength(2);
    const byTask = new Map(requests.map((r) => [String(r.task), String(r.id)]));
    const pickId = byTask.get("office_task:ask_pick")!;
    const cancelId = byTask.get("office_task:ask_cancel")!;

    // 非收件人 participant：读不到行、写不进终态、wake 得到 not-found。
    const other = await jwtSession(fixture, { sub: "other-sub", ac: "participant" });
    const [seen] = await other.query<[unknown[]]>(`SELECT id FROM ${pickId};`);
    expect(seen).toHaveLength(0);
    expect(await memberResolve(other, pickId, { action: "answered", text: "越权答复" })).toBe(0);
    const foreignWake = await stack.wake({
      slug: "acme", callerToken: "other-sub:participant", notificationId: pickId,
    });
    expect(foreignWake.kind).toBe("not-found");
    await other.close();

    let at = Date.now();
    const reconciler = createEmployeeReconciler({
      now: () => at, listDatabases: async () => [fixture.database],
      connection: () => fixture.root,
      watch: (root, _database, wake) => watchWorkspaceReconcile(root, wake),
      runtime: stack.triggerRuntime,
      onError: (phase, database) => { throw new Error(phase + " failed: " + database); },
    });
    reconcilers.push(reconciler);
    await reconciler.tick();

    // 收件人拒绝 ask_pick——终态落库但**不**调用 wake（模拟浏览器在两者之间崩溃）。
    const member = await jwtSession(fixture, { sub: "member-sub", ac: "participant" });
    expect(await memberResolve(member, pickId, { action: "rejected", text: "不选，重新盘点" })).toBe(1);
    expect(await rows(fixture, 'SELECT id FROM employee_trigger WHERE reason = "office-request-resolved"')).toHaveLength(0);

    // reconcile 补投丢失的唤醒：同幂等键投递，收件人不需要重新回答。
    at += 60_000;
    const triggers = await waitFor(async () => {
      await reconciler.tick();
      const result = await rows(fixture, 'SELECT id FROM employee_trigger WHERE reason = "office-request-resolved"');
      return result.length ? result : null;
    });
    expect(triggers).toHaveLength(1);
    const summary = await reconcileOfficeWorkspace({
      runtime: stack.triggerRuntime,
      root: { query: (sql, params) => fixture.root.query(sql, params) },
      database: fixture.database,
    });
    expect(summary.dispatched + summary.coalesced).toBeGreaterThanOrEqual(1);
    await waitFor(async () => {
      const [t] = await rows<{ status?: unknown }>(fixture,
        "SELECT status FROM office_task:ask_pick");
      return t?.status === "done" ? t : null;
    });
    const rejectMsg = await rows<{ body: string }>(fixture,
      `SELECT body FROM office_message WHERE id = office_message:pm_answer_${pickId.replace(/[^a-zA-Z0-9_]/g, "_")}`);
    expect(rejectMsg).toHaveLength(1);
    expect(rejectMsg[0]!.body).toContain("已拒绝");
    // 拒绝终态不被补投改写。
    const [pickRow] = await rows<{ resolution: string }>(fixture, `SELECT resolution FROM ${pickId}`);
    expect(pickRow?.resolution).toBe("不选，重新盘点");

    // 取消路径：成员直接取消请求——任务由 resolved handler 收口。
    expect(await memberResolve(member, cancelId, { action: "cancelled" })).toBe(1);
    const woken = await stack.wake({
      slug: "acme", callerToken: "member-sub:participant", notificationId: cancelId,
    });
    expect(woken).toMatchObject({ kind: "ok" });
    await waitFor(async () => {
      const [t] = await rows<{ status?: unknown }>(fixture,
        "SELECT status FROM office_task:ask_cancel");
      return t?.status === "done" ? t : null;
    });
    const [cancelRow] = await rows<{ resolution: string; answer: { action?: string } }>(fixture,
      `SELECT resolution, answer FROM ${cancelId}`);
    expect(cancelRow?.answer?.action).toBe("cancelled");

    // 债权提醒兼容：员工建一条 claims-risk 通知，收件人走老 resolution 路径解决；
    // 它不出现在 office-request 唤醒面（purpose 闸），也不被 request UI 误认。
    await stack.triggerRuntime.reconcile({ database: fixture.database, employeeId: pmId });
    const pm = await stack.employeeRuntime.openSession(fixture.database, pmId);
    try {
      await pm.query(
        `CREATE user_notification:risk_compat CONTENT {
          dedupe_key: "risk-compat-1", to_user: user:member, purpose: "claims-risk",
          title: "材料缺失：签收单", body: "缺少三月份签收单", severity: "warning"
        };`,
      ).collect();
    } finally {
      await stack.employeeRuntime.close(fixture.database, pmId);
    }
    const [riskVisible] = await member.query<[unknown[]]>(
      `SELECT id FROM user_notification:risk_compat;`,
    );
    expect(riskVisible).toHaveLength(1);
    await member.query(
      `UPDATE user_notification:risk_compat SET resolution = "已补齐材料", resolved_at = time::now();`,
    ).collect();
    const [riskRows] = await member.query<[{ resolution?: string }[]]>(
      `SELECT resolution FROM user_notification:risk_compat;`,
    );
    expect(riskRows?.[0]?.resolution).toBe("已补齐材料");
    // claims-risk 行不是人类请求：wake 拒绝为 not-request，不产生触发。
    const notRequest = await stack.wake({
      slug: "acme", callerToken: "member-sub:participant",
      notificationId: "user_notification:risk_compat",
    });
    expect(notRequest.kind).toBe("not-request");

    await reconciler.stop();
    reconcilers.splice(reconcilers.indexOf(reconciler), 1);
    await stopStack(stack);
  }, 120_000);
});


describe("VO03 续跑中断恢复（真实 fork + Mastra + effect 账本）", () => {
  const boundaries = ["resume-committed", "report-written", "before-finish", "finish-written"] as const;
  for (const boundary of boundaries) {
    test(`${boundary} 中断后续跑收尾，重复 wake 不重复业务效果`, async () => {
      const fixture = await setupFixture("ws_vo03_recovery");
      const interruption: QueryInterruption = {
        reached: false,
        phase: boundary === "before-finish" ? "before" : "after",
        matches(sql, params) {
          if (boundary === "resume-committed") {
            return sql.includes("UPDATE employee_effect") &&
              String(params.effectKey).endsWith(":resume-task");
          }
          if (boundary === "report-written") {
            const content = params.content as Record<string, unknown> | undefined;
            return sql.includes("INSERT IGNORE INTO office_report") &&
              String(content?.id).startsWith("office_report:pm_answer_");
          }
          const result = params.result as Record<string, unknown> | undefined;
          return sql.includes("UPDATE $task") && params.status === "done" && !!result?.requestId;
        },
      };
      const stack = buildStack(fixture, interruption);
      const admin = await jwtSession(fixture, { sub: "owner-sub", ac: "admin" });
      await admin.query(`CREATE office_meta:office CONTENT {
        goal: "恢复派单", primary_contact: user:member, state: "onboarding", import_state: "skipped"
      };`).collect();
      expect((await stack.bootstrap({ slug: "acme", callerToken: "owner-sub:admin" })).kind).toBe("ok");
      const pmId = officeManagerEmployeeId(fixture.database);
      await waitFor(async () => {
        const [t] = await rows<{ status: string }>(fixture, "SELECT status FROM office_task:pm_initial");
        return t?.status === "done" ? true : null;
      });
      await admin.query(`CREATE office_task:recover CONTENT {
        goal: "按答复交付报告", assignee: ${pmId},
        brief: { ask_human: { prompt: "采用哪个口径？", to: "user:member" } }
      };`).collect();
      expect((await notifyOfficeTask(stack.triggerRuntime, {
        database: fixture.database, assigneeId: pmId, taskId: "office_task:recover",
      })).outcome).toBe("completed");
      const [request] = await rows<{ id: unknown }>(fixture,
        'SELECT id FROM user_notification WHERE purpose = "office-request"');
      const notificationId = String(request!.id);
      const member = await jwtSession(fixture, { sub: "member-sub", ac: "participant" });
      expect(await memberResolve(member, notificationId, { action: "answered", text: "口径A" })).toBe(1);
      const interruptedWake = Promise.allSettled([
        stack.wake({ slug: "acme", callerToken: "member-sub:participant", notificationId }),
      ]);
      pendingWakes.push(interruptedWake);
      await waitFor(async () => interruption.reached ? true : null);
      const [before] = await rows<{ status: string }>(fixture, "SELECT status FROM office_task:recover");
      expect(before!.status).toBe(boundary === "finish-written" ? "done" : "in_progress");
      // 拨快租约时钟；旧窗口被悬停，新 runtime 使用真实持久 snapshot restart。
      await fixture.root.query(`
        UPDATE employee_trigger SET lease_expires_at = time::now() - 1s WHERE status = "running";
        UPDATE employee_window SET lease_expires_at = time::now() - 1s;
      `).collect();
      // 新进程不复用旧进程的连接池。否则恢复流程释放同一员工连接时，
      // 旧窗口的取消操作仍可能使用这条连接。
      const restarted = buildStack(fixture);
      const recovery = restarted.triggerRuntime;
      try {
        const summary = await recovery.reconcile({ database: fixture.database, employeeId: pmId });
        expect(summary).toMatchObject({ reclaimed: 1, completed: 1 });
        const [after] = await rows<{ status: string; result: { requestId: string } }>(fixture,
          "SELECT status, result FROM office_task:recover");
        expect(after).toMatchObject({ status: "done", result: { requestId: notificationId } });
        const reports = await rows<{ summary: string }>(fixture,
          'SELECT summary FROM office_report WHERE task = office_task:recover');
        expect(reports).toHaveLength(1);
        expect(reports[0]!.summary).toContain("口径A");
        const key = notificationId.replace(/[^a-zA-Z0-9_]/g, "_");
        expect(await rows(fixture, `SELECT id FROM office_message:pm_answer_${key}`)).toHaveLength(1);
        const triggers = await rows<{ id: unknown; status: string; attempts: number }>(fixture,
          'SELECT id, status, attempts FROM employee_trigger WHERE reason = "office-request-resolved"');
        expect(triggers).toHaveLength(1);
        expect(triggers[0]).toMatchObject({ status: "completed", attempts: 2 });
        const effects = await rows<{ status: string }>(fixture,
          'SELECT status FROM employee_effect WHERE trigger = $trigger',
          { trigger: new StringRecordId(String(triggers[0]!.id)) });
        expect(effects).toHaveLength(4);
        expect(effects.every((effect) => effect.status === "committed")).toBe(true);
        expect((await notifyOfficeRequestResolved(recovery, {
          database: fixture.database, notificationId, employeeId: pmId,
        })).outcome).toBe("coalesced");
        expect(await rows(fixture, 'SELECT id FROM office_report WHERE task = office_task:recover')).toHaveLength(1);
      } finally {
        try {
          await stopStack(restarted);
        } finally {
          // 旧窗口刻意悬停，立即进入中止阶段，等它完成收尾后再释放会话。
          await stopStack(stack, { deadlineMs: 0 });
          await interruptedWake;
        }
      }
    }, 60_000);
  }
});


test("VO03 续跑关联守卫：其他请求、其他 assignee 和取消终态均不收尾", async () => {
  const fixture = await setupFixture("ws_vo03_unrelated");
  const stack = buildStack(fixture);
  const admin = await jwtSession(fixture, { sub: "owner-sub", ac: "admin" });
  await admin.query(`CREATE office_meta:office CONTENT {
    goal: "关联守卫", primary_contact: user:member, state: "onboarding", import_state: "skipped"
  };`).collect();
  expect((await stack.bootstrap({ slug: "acme", callerToken: "owner-sub:admin" })).kind).toBe("ok");
  const pmId = officeManagerEmployeeId(fixture.database);
  await waitFor(async () => {
    const [t] = await rows<{ status: string }>(fixture, "SELECT status FROM office_task:pm_initial");
    return t?.status === "done" ? true : null;
  });
  const member = await jwtSession(fixture, { sub: "member-sub", ac: "participant" });
  for (const caseName of ["blocked", "in_progress", "other-assignee", "cancelled"] as const) {
    const taskId = `office_task:unrelated_${caseName.replaceAll("-", "_")}`;
    const notificationId = `user_notification:unrelated_${caseName.replaceAll("-", "_")}`;
    const status = caseName === "other-assignee" ? "blocked" : caseName;
    await admin.query(`CREATE $task CONTENT {
      goal: "不得被本请求收尾", assignee: $assignee
    }; UPDATE $task SET status = $status, result = $result;`, {
      task: new StringRecordId(taskId),
      assignee: new StringRecordId(caseName === "other-assignee" ? "user:member" : pmId),
      status,
      result: { waiting_on: caseName === "other-assignee" ? notificationId : "user_notification:different" },
    }).collect();
    await stack.triggerRuntime.reconcile({ database: fixture.database, employeeId: pmId });
    // reconcile 返回时可能已经排了后续窗口。openSession 会复用同一员工的连接，
    // 等窗口释放租约并关闭会话后，夹具才可自行打开和关闭，避免中断取件。
    await waitFor(async () => {
      const { windows, sessions } = stack.triggerRuntime.metrics();
      return windows.running === 0 && windows.queued === 0 && sessions.open === 0 ? true : null;
    });
    const pm = await stack.employeeRuntime.openSession(fixture.database, pmId);
    try {
      await createOfficeRequest(pm, {
        id: notificationId, dedupeKey: notificationId, task: taskId,
        to: "user:member", prompt: "独立请求",
      });
    } finally {
      await stack.employeeRuntime.close(fixture.database, pmId);
    }
    expect(await memberResolve(member, notificationId, { action: "answered", text: "答复" })).toBe(1);
    expect(await stack.wake({ slug: "acme", callerToken: "member-sub:participant", notificationId }))
      .toMatchObject({ kind: "ok", outcome: "completed" });
    const [task] = await rows<{ status: string }>(fixture, "SELECT status FROM $task", {
      task: new StringRecordId(taskId),
    });
    expect(task!.status).toBe(status);
    expect(await rows(fixture, "SELECT id FROM office_report WHERE task = $task", {
      task: new StringRecordId(taskId),
    })).toHaveLength(0);
  }
  expect(stack.triggerRuntime.metrics().windows.crashed).toBe(0);
  await stopStack(stack);
}, 60_000);


describe("VO03 断线重连（真实 WS 中断与 SDK 自动恢复）", () => {
  test("答复提交在途断线 + 终态与唤醒间断线：重连收敛唯一终态、恰好一次续跑、债权提醒兼容", async () => {
    const fixture = await setupFixture("ws_vo03_reconnect");
    const stack = buildStack(fixture);
    const admin = await jwtSession(fixture, { sub: "owner-sub", ac: "admin" });
    await admin.query(`CREATE office_meta:office CONTENT {
      goal: "断线重连闭环", primary_contact: user:member, state: "onboarding", import_state: "skipped"
    };`).collect();
    expect((await stack.bootstrap({ slug: "acme", callerToken: "owner-sub:admin" })).kind).toBe("ok");
    const pmId = officeManagerEmployeeId(fixture.database);
    await waitFor(async () => {
      const [t] = await rows<{ status?: unknown }>(fixture,
        "SELECT status FROM office_task:pm_initial");
      return t?.status === "done" ? t : null;
    });
    await admin.query(`CREATE office_task:ask_reconnect CONTENT {
      goal: "断线期间的答复", assignee: ${pmId},
      brief: { ask_human: { prompt: "断网期间的答复会丢吗？", to: "user:member" } }
    };`).collect();
    expect((await notifyOfficeTask(stack.triggerRuntime, {
      database: fixture.database, assigneeId: pmId, taskId: "office_task:ask_reconnect",
    })).outcome).toBe("completed");
    const [request] = await rows<{ id: unknown }>(fixture,
      'SELECT id FROM user_notification WHERE purpose = "office-request"');
    const notificationId = String(request!.id);

    // 收件人经可强制断开的真实 WebSocket 读取收件箱——请求可见（快照读）。
    const member = await jwtSession(fixture, { sub: "member-sub", ac: "participant" }, FAST_RECONNECT);
    const [pending] = await member.query<[unknown[]]>(
      `SELECT id FROM ${notificationId} WHERE resolved_at = NONE;`);
    expect(pending).toHaveLength(1);

    // 断线点 A：答复提交在途时切断底层 socket。提交结果不确定——服务端可能已
    // 提交但响应丢失，也可能根本没送达；SDK 重连后按连接状态重放在途调用，
    // WHERE resolved_at = NONE 的 CAS 保证重复递交也不改写首个终态。
    const reconnectedA = waitForReconnect(member);
    const attempt = memberResolve(member, notificationId, { action: "answered", text: "首次答复" })
      .then((count) => ({ ok: true as const, count }), (cause) => ({ ok: false as const, cause }));
    CuttableSocket.severAll();
    const first = await attempt;
    if (first.ok) expect([0, 1]).toContain(first.count);
    await reconnectedA();

    // 会话恢复后读回真实状态收敛不确定响应；若首次未落库则补交同一份答复。
    const [[mid]] = await member.query<[{ resolved_at?: unknown }[]]>(
      `SELECT resolved_at FROM ${notificationId};`);
    if (mid?.resolved_at == null) {
      expect(await memberResolve(member, notificationId, { action: "answered", text: "首次答复" }))
        .toBe(1);
    }
    // 终态唯一：重复点击/改口 CAS 均写不到行，首个答复不被覆盖。
    expect(await memberResolve(member, notificationId, { action: "answered", text: "改口" }))
      .toBe(0);
    const [[terminal]] = await member.query<[
      { resolved_at?: unknown; answer?: { action?: string; text?: string } }[],
    ]>(`SELECT resolved_at, answer FROM ${notificationId};`);
    expect(terminal?.resolved_at ?? null).not.toBeNull();
    expect(terminal?.answer?.action).toBe("answered");
    expect(terminal?.answer?.text).toBe("首次答复");

    // 断线点 B：终态已落库、唤醒未发出时再次断线。断线窗口里由其他会话写入
    // 债权提醒；收件人重连后的快照读必须能看到它（缺口由快照收敛，不靠 LIVE 重放）。
    const reconnectedB = waitForReconnect(member);
    CuttableSocket.severAll();
    await admin.query(`CREATE user_notification:risk_gap CONTENT {
      dedupe_key: "risk-gap-1", to_user: user:member, purpose: "claims-risk",
      title: "断线窗口提醒", body: "断线期间产生", severity: "warning"
    };`).collect();
    await reconnectedB();
    const [gapRow] = await member.query<[unknown[]]>(
      `SELECT id FROM user_notification:risk_gap;`);
    expect(gapRow).toHaveLength(1);

    // 唤醒走服务端窄端点的调用者会话（与浏览器 HTTP 调用同构）：恰好一次续跑。
    const woken = await stack.wake({
      slug: "acme", callerToken: "member-sub:participant", notificationId,
    });
    expect(woken).toMatchObject({ kind: "ok" });
    await waitFor(async () => {
      const [t] = await rows<{ status?: unknown }>(fixture,
        "SELECT status FROM office_task:ask_reconnect");
      return t?.status === "done" ? t : null;
    });
    const msgKey = notificationId.replace(/[^a-zA-Z0-9_]/g, "_");
    const [task] = await rows<{ status: string; result?: { requestId?: string } }>(fixture,
      "SELECT status, result FROM office_task:ask_reconnect");
    expect(task).toMatchObject({ status: "done", result: { requestId: notificationId } });
    const answerMsgs = await rows<{ body: string }>(fixture,
      `SELECT body FROM office_message:pm_answer_${msgKey}`);
    expect(answerMsgs).toHaveLength(1);
    expect(answerMsgs[0]!.body).toContain("首次答复");
    const reports = await rows<{ summary: string }>(fixture,
      "SELECT summary FROM office_report WHERE task = office_task:ask_reconnect");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.summary).toContain("首次答复");

    // 重复唤醒与 reconcile 都收敛同一触发键——不重复后续效果。
    const dupWake = await stack.wake({
      slug: "acme", callerToken: "member-sub:participant", notificationId,
    });
    expect(dupWake).toMatchObject({ kind: "ok", outcome: "coalesced" });
    const summary = await reconcileOfficeWorkspace({
      runtime: stack.triggerRuntime,
      root: { query: (sql, params) => fixture.root.query(sql, params) },
      database: fixture.database,
    });
    expect(summary.failed).toBe(0);
    await Bun.sleep(150);
    expect(await rows(fixture,
      'SELECT id FROM employee_trigger WHERE reason = "office-request-resolved"'))
      .toHaveLength(1);
    expect(await rows(fixture,
      `SELECT id FROM office_message:pm_answer_${msgKey}`)).toHaveLength(1);
    expect(await rows(fixture,
      "SELECT id FROM office_report WHERE task = office_task:ask_reconnect")).toHaveLength(1);

    // 债权提醒仍走老 resolution 路径可读可解决，不受请求闭环影响。
    await member.query(
      `UPDATE user_notification:risk_gap SET resolution = "已处理", resolved_at = time::now();`,
    ).collect();
    const [[riskRow]] = await member.query<[{ resolution?: string; resolved_at?: unknown }[]]>(
      `SELECT resolution, resolved_at FROM user_notification:risk_gap;`);
    expect(riskRow?.resolution).toBe("已处理");
    expect(riskRow?.resolved_at ?? null).not.toBeNull();

    await stopStack(stack);
  }, 120_000);
});
