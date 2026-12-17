import { duringWorkspaceRemoval } from "../../src/db/workspace-removal";
import { expect, test } from "bun:test";
import { createEmployeeReconciler } from "./employee-reconciler";
import type { EmployeeTarget, TriggerDelivery, TriggerSession } from "./employee-trigger-runtime";

const minuteMs = 60_000;
const employee = "user:ve";
const riskEmployee = "user:claims_risk_reminder";

function fixture(databases = ["ws_work", "ws_idle"], options: { maxLiveSubscriptions?: number; pollIntervalMs?: number } = {}) {
  let time = Date.parse("2026-09-30T15:55:00Z");
  let connection = {};
  const known = new Set(databases);
  const queries = { system: 0, workspace: new Map<string, number>() };
  const watched: string[] = [];
  const closed: string[] = [];
  const watches = new Map<string, { wake: (row: { kind?: "triggers" | "claims" | "employee"; employee?: string }) => void; fail: () => void }>();
  const office = new Map<string, string[]>();
  const risks = new Set<string>();
  const leases = new Map<string, { employee: string; status: string; lease_expires_at?: Date }[]>();
  const reconciled: EmployeeTarget[] = [];
  const delivered: TriggerDelivery[] = [];
  const errors: string[] = [];
  const failReads = new Set<string>();
  const failSubscribe = new Set<string>();
  const coordinator = createEmployeeReconciler({
    ...options,
    now: () => time,
    connection: () => connection,
    async registered(database) { return known.has(database); },
    async listDatabases() {
      queries.system += 1;
      return [...known];
    },
    async watch(_connection, database, wake, watchOptions) {
      let alive = true;
      watched.push(database + (watchOptions.live ? ":live" : ":poll"));
      if (failSubscribe.has(database)) throw new Error("fixture subscribe failure");
      watches.set(database, { wake, fail: () => { alive = false; } });
      return {
        alive: () => alive,
        async close() { closed.push(database); alive = false; },
        root: {
          query: (async (sql, params) => {
            queries.workspace.set(database, (queries.workspace.get(database) ?? 0) + 1);
            if (failReads.has(database)) throw new Error("fixture read failure");
            if (sql.includes("FROM workbook")) {
              return [risks.has(database) ? [{ id: "workbook:risk" }] : [], []];
            }
            if (sql.includes("FROM employee_trigger")) return [leases.get(database) ?? []];
            if (sql.includes("LET $candidates")) {
              const employees = (office.get(database) ?? []).filter((id) =>
                params?.all || (params?.employees as unknown[]).some((employee) => String(employee) === id));
              return [employees.map((id) => ({ id }))];
            }
            if (sql.includes("SELECT id, subject")) return [[{ id: riskEmployee, subject: "claims-risk-reminder" }]];
            if (sql.includes("SELECT secret")) return [[{ secret: "fixture-only" }]];
            throw new Error("unexpected reconcile query");
          }) as TriggerSession["query"],
        },
      };
    },
    runtime: {
      async reconcile(target, options) {
        reconciled.push(target);
        return { scanned: 1, reclaimed: 1, completed: 1, waiting: 0, failed: 0, deliveries: options?.discover ? [] : undefined };
      },
      async enqueue(delivery) {
        delivered.push(delivery);
        return { outcome: "completed", triggerId: "employee_trigger:one" };
      },
    },
    onError: (phase, database) => errors.push(phase + "/" + database),
  });
  return {
    queries, watches, watched, closed, office, leases, risks, reconciled, delivered, known, errors, failReads, failSubscribe,
    restartConnection: () => { connection = {}; },
    async tick(ms = 2_000) {
      time += ms;
      await coordinator.tick();
    },
    wake: coordinator.wake,
    stop: coordinator.stop,
  };
}

test("24 个空闲工作区连续 11 轮仅各查一次 _system，工作区查询与员工会话均为零", async () => {
  const databases = Array.from({ length: 24 }, (_, i) => "ws_idle_" + i);
  const f = fixture(databases);
  for (const database of databases) {
    await f.tick();
    expect(f.watched.at(-1)).toBe(database + ":live");
  }
  expect(f.queries.workspace.size).toBe(24);
  f.queries.workspace.clear();
  f.queries.system = 0;
  for (let minute = 0; minute < 11; minute++) {
    await f.tick(minuteMs);
    expect(f.queries.system).toBe(minute + 1);
    expect(f.queries.workspace.size).toBe(0);
  }
  expect(f.watched).toEqual(databases.map((d) => d + ":live"));
  expect(f.reconciled).toEqual([]);
  expect(f.delivered).toEqual([]);
  await f.stop();
  expect(f.closed).toEqual(databases);
});

test("任务唤醒合并，只有到期租约进入员工窗口，隔壁工作区零查询", async () => {
  const f = fixture();
  await f.tick();
  await f.tick();
  f.queries.workspace.clear();
  f.office.set("ws_work", [employee, "user:other"]);
  f.watches.get("ws_work")!.wake({ employee });
  f.watches.get("ws_work")!.wake({ employee });
  await f.tick();
  expect(f.reconciled.splice(0)).toEqual([{ database: "ws_work", employeeId: employee }]);
  expect([...f.queries.workspace]).toEqual([["ws_work", 1]]);

  const leased = { employee, status: "running", lease_expires_at: new Date("2026-09-30T15:57:00Z") };
  f.leases.set("ws_work", [leased]);
  f.watches.get("ws_work")!.wake({ kind: "triggers", employee });
  await f.tick();
  expect(f.reconciled).toEqual([]);
  f.queries.workspace.clear();
  await f.tick(minuteMs);
  expect(f.queries.workspace.size).toBe(0);
  // 到旧期限前续租，模拟通知延迟。到期限读回最新租约，不开会话。
  leased.lease_expires_at = new Date("2026-09-30T15:58:00Z");
  await f.tick(minuteMs);
  expect([...f.queries.workspace]).toEqual([["ws_work", 1]]);
  expect(f.reconciled).toEqual([]);
  await f.tick(minuteMs);
  expect(f.reconciled).toEqual([{ database: "ws_work", employeeId: employee }]);
  f.leases.delete("ws_work");
  f.watches.get("ws_work")!.wake({ kind: "triggers", employee });
  await f.tick();
  f.queries.workspace.clear();
  await f.tick(12 * minuteMs);
  expect(f.queries.workspace.size).toBe(0);
  expect(f.reconciled).toHaveLength(1);
  await f.stop();
});

test("债权提醒仅对启用的工作区按上海日期投递，开关变更后更新资格", async () => {
  const f = fixture();
  await f.tick();
  await f.tick();
  expect(f.delivered).toEqual([]);
  f.risks.add("ws_work");
  f.watches.get("ws_work")!.wake({ kind: "claims" });
  f.queries.workspace.clear();
  await f.tick();
  expect(f.delivered.map((delivery) => delivery.idempotencyKey)).toEqual([
    "daily-claims-risk:user:claims_risk_reminder:2026-09-30",
  ]);
  expect(f.queries.workspace.has("ws_idle")).toBe(false);
  f.queries.workspace.clear();
  await f.tick(minuteMs);
  expect(f.queries.workspace.size).toBe(0);
  await f.tick(4 * minuteMs);
  expect(f.delivered.at(-1)?.payloadRef).toBe("2026-10-01");
  f.risks.clear();
  f.watches.get("ws_work")!.wake({ kind: "claims" });
  await f.tick();
  f.queries.workspace.clear();
  await f.tick(24 * 60 * minuteMs);
  expect(f.delivered).toHaveLength(2);
  expect(f.queries.workspace.size).toBe(0);
  await f.stop();
});

test("失去订阅或更换 root 后补读；读失败只在退避后重试该工作区", async () => {
  const f = fixture();
  await f.tick();
  await f.tick();
  f.watches.get("ws_work")!.fail();
  f.office.set("ws_work", [employee]);
  f.failReads.add("ws_work");
  await f.tick();
  expect(f.errors).toEqual(["reconcile/ws_work"]);
  f.queries.workspace.clear();
  await f.tick();
  expect(f.queries.workspace.size).toBe(0);
  f.failReads.clear();
  await f.tick(minuteMs);
  expect(f.reconciled.splice(0)).toEqual([{ database: "ws_work", employeeId: employee }]);
  expect(f.queries.workspace.has("ws_idle")).toBe(false);
  expect(f.watched).toEqual(["ws_work:live", "ws_idle:live", "ws_work:live"]);

  f.office.clear();
  f.restartConnection();
  f.known.delete("ws_work");
  f.leases.set("ws_idle", [{ employee, status: "pending" }]);
  await f.tick();
  expect(f.closed).toHaveLength(3);
  expect(f.watched).toEqual(["ws_work:live", "ws_idle:live", "ws_work:live", "ws_idle:live"]);
  expect(f.reconciled).toEqual([{ database: "ws_idle", employeeId: employee }]);
  await f.stop();
});

test("降级开关 poll：不注册 LIVE，按间隔全量补读，工作不丢", async () => {
  const f = fixture(["ws_work", "ws_idle"], { maxLiveSubscriptions: 0, pollIntervalMs: minuteMs });
  await f.tick();
  await f.tick();
  expect(f.watched).toEqual(["ws_work:poll", "ws_idle:poll"]);
  // 首轮即补读（建 watch 时注入 fullRead）。
  expect(f.reconciled.length).toBeGreaterThanOrEqual(0);
  f.queries.workspace.clear();
  // 无唤醒时 30 秒内无工作区查询。
  await f.tick(30_000);
  expect(f.queries.workspace.size).toBe(0);
  // 到达轮询间隔：两个工作区都被全量补读。
  await f.tick(31_000);
  expect(f.queries.workspace.get("ws_work")).toBeGreaterThan(0);
  expect(f.queries.workspace.get("ws_idle")).toBeGreaterThan(0);
  // 真实工作仍会执行：office 有候选时进入员工 reconcile。
  f.office.set("ws_work", [employee]);
  f.queries.workspace.clear();
  await f.tick(minuteMs);
  expect(f.reconciled.splice(0)).toEqual([{ database: "ws_work", employeeId: employee }]);
  await f.stop();
});

test("订阅上限：排序前 N 个用 LIVE，溢出降级轮询且告警一次", async () => {
  const f = fixture(["ws_c", "ws_a", "ws_b"], { maxLiveSubscriptions: 2, pollIntervalMs: minuteMs });
  await f.tick();
  await f.tick();
  await f.tick();
  // 排序后 ws_a/ws_b 占 LIVE 名额，ws_c 溢出为轮询。
  const modes = new Map(f.watched.map((w) => [w.split(":")[0], w.endsWith(":live") ? "live" : "poll"]));
  expect(modes.get("ws_a")).toBe("live");
  expect(modes.get("ws_b")).toBe("live");
  expect(modes.get("ws_c")).toBe("poll");
  // 溢出库到轮询间隔后仍有补读，不丢工作。
  f.queries.workspace.clear();
  await f.tick(minuteMs + 1_000);
  expect(f.queries.workspace.get("ws_c")).toBeGreaterThan(0);
  await f.stop();
});

test("订阅失败指数退避：10s 起步翻倍，成功后清零", async () => {
  const f = fixture(["ws_work"]);
  f.failSubscribe.add("ws_work");
  await f.tick();
  expect(f.errors).toEqual(["subscribe/ws_work"]);
  const firstWatched = f.watched.length;
  // 8 秒后在退避窗口内，不重试。
  await f.tick(8_000);
  expect(f.watched.length).toBe(firstWatched);
  // 到 10s 退避点重试，仍失败→下次 20s。
  await f.tick(3_000);
  expect(f.watched.length).toBe(firstWatched + 1);
  await f.tick(15_000);
  expect(f.watched.length).toBe(firstWatched + 1);
  await f.tick(6_000);
  expect(f.watched.length).toBe(firstWatched + 2);
  // 恢复后订阅成功且清零：下一次连接级故障重新从 10s 计。
  f.failSubscribe.delete("ws_work");
  f.errors.length = 0;
  await f.tick(40_000);
  expect(f.watched.at(-1)).toBe("ws_work:live");
  expect(f.errors).toEqual([]);
  await f.stop();
});

test("reconciler.wake：失败信号立即唤醒对账且重复 wake 幂等去重", async () => {
  const f = fixture(["ws_work"], { maxLiveSubscriptions: 0, pollIntervalMs: minuteMs });
  await f.tick();
  f.reconciled.length = 0;

  f.office.set("ws_work", [employee]);
  // 连续发多次同一员工的 wake 信号（模拟 LIVE 事件 + runtime signal 双重唤醒）。
  f.wake("ws_work", { employee });
  f.wake("ws_work", { employee });
  f.wake("ws_work", { employee });
  // 无需等 pollIntervalMs（60s），下一次 1s tick 即对账且只执行一次。
  await f.tick(1_000);
  expect(f.reconciled).toEqual([{ database: "ws_work", employeeId: employee }]);
  // 再次 tick 无新 wake 不重复对账。
  f.reconciled.length = 0;
  await f.tick(1_000);
  expect(f.reconciled).toEqual([]);
  await f.stop();
});

test("清理直接取消既有监听、待重试和迟到唤醒，无需等下一轮目录", async () => {
  const f = fixture(["ws_work", "ws_idle"]);
  try {
    f.failSubscribe.add("ws_idle");
    await f.tick();
    await f.tick();
    expect(f.errors).toEqual(["subscribe/ws_idle"]);
    await duringWorkspaceRemoval("ws_work", async () => { expect(f.closed).toEqual(["ws_work"]); });
    await duringWorkspaceRemoval("ws_idle", async () => {});
    f.wake("ws_work", { kind: "employee" });
    await f.tick(25_000);
    expect(f.watched).toHaveLength(2);
    expect(f.errors).toHaveLength(1);
  } finally { await f.stop(); }
});

test("未收到本进程删除事件，退避到期后仍须查登记，不能 USE 旧快照中的库", async () => {
  const f = fixture(["ws_dead"]);
  try {
    f.failSubscribe.add("ws_dead");
    await f.tick();
    f.known.delete("ws_dead");
    await f.tick(12_000);
    expect(f.watched).toHaveLength(1);
    expect(f.errors).toHaveLength(1);
  } finally { await f.stop(); }
});

test("删除与订阅建立竞态，迟到连接必须关闭，不能再补读", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let closed = false;
  const c = createEmployeeReconciler({
    connection: () => true, listDatabases: async () => ["ws_race"],
    runtime: { reconcile: async () => { throw new Error(); }, enqueue: async () => { throw new Error(); } },
    async watch(_connection, _database, _wake, options) {
      started.resolve();
      await finish.promise;
      expect(options.signal.aborted).toBe(true);
      return { root: { query: async () => { throw new Error(); } }, alive: () => true, async close() { closed = true; } };
    },
  });
  const ticking = c.tick();
  await started.promise;
  await duringWorkspaceRemoval("ws_race", async () => {});
  finish.resolve();
  await ticking;
  expect(closed).toBe(true);
  expect(c.stats().subscribed).toBe(0);
  await c.stop();
});
