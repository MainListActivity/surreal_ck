import { expect, test } from "bun:test";
import { createEmployeeReconciler } from "./employee-reconciler";
import type { EmployeeTarget, TriggerDelivery, TriggerSession } from "./employee-trigger-runtime";

const minuteMs = 60_000;
const employee = "user:ve";
const riskEmployee = "user:claims_risk_reminder";

function fixture(databases = ["ws_work", "ws_idle"]) {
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
  const coordinator = createEmployeeReconciler({
    now: () => time,
    connection: () => connection,
    async listDatabases() {
      queries.system += 1;
      return [...known];
    },
    async watch(_connection, database, wake) {
      let alive = true;
      watched.push(database);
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
    queries, watches, watched, closed, office, leases, risks, reconciled, delivered, known, errors, failReads,
    restartConnection: () => { connection = {}; },
    async tick(ms = 2_000) {
      time += ms;
      await coordinator.tick();
    },
    stop: coordinator.stop,
  };
}

test("24 个空闲工作区连续 11 轮仅各查一次 _system，工作区查询与员工会话均为零", async () => {
  const databases = Array.from({ length: 24 }, (_, i) => "ws_idle_" + i);
  const f = fixture(databases);
  for (const database of databases) {
    await f.tick();
    expect(f.watched.at(-1)).toBe(database);
  }
  expect(f.queries.workspace.size).toBe(24);
  f.queries.workspace.clear();
  f.queries.system = 0;
  for (let minute = 0; minute < 11; minute++) {
    await f.tick(minuteMs);
    expect(f.queries.system).toBe(minute + 1);
    expect(f.queries.workspace.size).toBe(0);
  }
  expect(f.watched).toEqual(databases);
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
  expect(f.watched).toEqual(["ws_work", "ws_idle", "ws_work"]);

  f.office.clear();
  f.restartConnection();
  f.known.delete("ws_work");
  f.leases.set("ws_idle", [{ employee, status: "pending" }]);
  await f.tick();
  expect(f.closed).toHaveLength(3);
  expect(f.watched).toEqual(["ws_work", "ws_idle", "ws_work", "ws_idle"]);
  expect(f.reconciled).toEqual([{ database: "ws_idle", employeeId: employee }]);
  await f.stop();
});
