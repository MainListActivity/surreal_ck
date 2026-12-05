import { expect, test } from "bun:test";
import { CLAIMS_RISK_REASON, createClaimsRiskReconcileTick } from "./claims-risk-dispatcher";
import { createEmployeeTriggerRuntime, type EmployeeTarget, type TriggerSession } from "./employee-trigger-runtime";
import {
  createOfficeReconcileTick,
  notifyOfficeRequestResolved,
  notifyOfficeTask,
  OFFICE_BOOTSTRAP_KEY,
  officeManagerEmployeeId,
} from "./office-trigger-adapter";
import { OFFICE_BOOTSTRAP_REASON } from "./project-manager";

const minuteMs = 60_000;
const date = "2026-09-30";
const key = ({ database, employeeId }: EmployeeTarget) => `${database}/${employeeId}`;

function sessionCounter(now: () => Date) {
  const opened: string[] = [];
  const closed: string[] = [];
  const pending = new Set<string>();
  const leases = new Map<string, Date>();
  const discovered = new Map<string, { tasks: string[]; requests: string[] }>();
  const inserted = new Map<string, string[]>();
  const runtime = createEmployeeTriggerRuntime({
    now,
    sessions: {
      async openSession(database, employeeId) {
        const id = key({ database, employeeId });
        opened.push(id);
        return {
          query: (async (sql, params) => {
            if (sql.includes("INSERT INTO employee_trigger")) {
              const content = params?.content as { idempotency_key: string };
              const keys = inserted.get(id) ?? [];
              keys.push(content.idempotency_key);
              inserted.set(id, keys);
              return [[{ id: `employee_trigger:t${keys.length}`, status: "completed" }]];
            }
            if (sql.includes("FROM office_meta")) return [[{ goal: "g", primary_contact: "user:owner" }]];
            if (sql.includes("FROM office_task")) {
              expect(String(params?.employee)).toBe(employeeId);
              expect(sql).toContain("from_employee = $employee");
              const items = discovered.get(id);
              return [
                (items?.tasks ?? []).map((id) => ({ id })),
                (items?.requests ?? []).map((id) => ({ id })),
              ];
            }
            if (sql.includes("SELECT lease_expires_at")) {
              const expires = leases.get(id);
              return [
                pending.has(id) ? [{ id: "employee_trigger:pending" }] : [],
                expires ? [{ lease_expires_at: expires }] : [],
              ];
            }
            if (sql.includes("FROM employee_trigger")) return [[]];
            throw new Error(`unexpected employee query: ${sql}`);
          }) as TriggerSession["query"],
        };
      },
      async close(database, employeeId) {
        closed.push(key({ database, employeeId }));
      },
    },
    driver() { throw new Error("idle sweep must not run the driver"); },
  });
  runtime.start();
  return { opened, closed, pending, leases, discovered, inserted, runtime };
}

test("24 名员工/调度器：原空闲每分钟 96 次 SIGNIN，改后普通分钟 0 次，含兜底平均每分钟 4.8 次", async () => {
  let time = Date.parse(`${date}T00:00:00Z`);
  const now = () => new Date(time);
  const claims = Array.from({ length: 24 }, (_, i) => ({
    database: `ws_claims_${i}`, employeeId: "user:claims_risk_reminder",
  }));
  const office = Array.from({ length: 24 }, (_, i) => {
    const database = `ws_office_${i}`;
    return { database, employeeId: officeManagerEmployeeId(database) };
  });
  const before = sessionCounter(now);
  for (const target of claims) {
    await before.runtime.reconcile(target);
    await before.runtime.enqueue({
      ...target, reason: CLAIMS_RISK_REASON, payloadRef: date,
      idempotencyKey: `${CLAIMS_RISK_REASON}:${target.employeeId}:${date}`,
    });
  }
  for (const target of office) {
    await before.runtime.reconcile(target);
    await before.runtime.enqueue({ ...target, reason: OFFICE_BOOTSTRAP_REASON, idempotencyKey: OFFICE_BOOTSTRAP_KEY });
  }
  expect(before.opened.filter((id) => id.startsWith("ws_claims"))).toHaveLength(48);
  expect(before.opened.filter((id) => id.startsWith("ws_office"))).toHaveLength(48);
  expect(before.closed).toEqual(before.opened);

  const after = sessionCounter(now);
  const claimsTick = createClaimsRiskReconcileTick({
    now, listEmployees: async () => [...claims, claims[0]!], triggerRuntime: after.runtime,
  });
  const officeDeps = {
    now, triggerRuntime: after.runtime,
    listDatabases: async () => [...office.map(({ database }) => database), office[0]!.database],
    rootSession: async (database: string) => ({
      query: (async (sql) => {
        if (sql === "SELECT id, employee, revision FROM office_reconcile_wake;") return [[]];
        expect(sql).toMatch(/^SELECT id FROM user WHERE kind = "virtual"/);
        const id = officeManagerEmployeeId(database);
        return [[{ id }, { id }]];
      }) as TriggerSession["query"],
    }),
    onError: (_database: string, cause: unknown) => { throw cause; },
  };
  const officeTick = createOfficeReconcileTick(officeDeps);
  const fleet = [...claims, ...office].map(key);
  const sweep = async () => {
    await claimsTick();
    await officeTick();
    expect(after.closed.splice(0)).toEqual(after.opened);
    return after.opened.splice(0);
  };
  expect(await sweep()).toEqual(fleet);
  const steadyState: number[] = [];
  for (let minute = 1; minute <= 10; minute += 1) {
    time += minuteMs;
    const opened = await sweep();
    expect(opened).toEqual(minute === 10 ? fleet : []);
    steadyState.push(opened.length);
  }
  expect(steadyState.reduce((total, count) => total + count, 0) / steadyState.length).toBe(4.8);

  const restart = sessionCounter(now);
  await createClaimsRiskReconcileTick({ now, listEmployees: async () => claims, triggerRuntime: restart.runtime })();
  await createOfficeReconcileTick({ ...officeDeps, triggerRuntime: restart.runtime })();
  expect(restart.opened).toEqual(fleet);
});

test("pending、未来 lease、首次开岗、跨上海日期及办公室变更只唤醒对应员工", async () => {
  let time = Date.parse(`${date}T15:55:00Z`);
  const now = () => new Date(time);
  const counter = sessionCounter(now);
  const { runtime, opened, pending, leases, discovered, inserted } = counter;
  const employeeId = "user:claims_risk_reminder";
  const ready = { database: "ws_ready", employeeId };
  const leased = { database: "ws_leased", employeeId };
  const newHire = { database: "ws_new", employeeId };
  const claims = [ready, leased];
  const office = { database: "ws_office", employeeId: "user:ve_office" };
  const markers: unknown[] = [];
  pending.add(key(ready));
  leases.set(key(leased), new Date(time + 2 * minuteMs));
  const claimsTick = createClaimsRiskReconcileTick({ now, triggerRuntime: runtime, listEmployees: async () => claims });
  const officeTick = createOfficeReconcileTick({
    now, triggerRuntime: runtime, listDatabases: async () => [office.database],
    rootSession: async () => ({
      query: (async (sql) => sql.includes("FROM office_reconcile_wake") ? [markers] : [[{ id: office.employeeId }]]) as TriggerSession["query"],
    }),
    onError: (_database, cause) => { throw cause; },
  });
  await claimsTick();
  await officeTick();
  expect(opened.splice(0)).toEqual([key(ready), key(leased), key(office)]);
  pending.clear();
  time += minuteMs;
  await claimsTick();
  expect(opened.splice(0)).toEqual([key(ready)]);
  time += minuteMs;
  leases.clear();
  await claimsTick();
  expect(opened.splice(0)).toEqual([key(leased)]);
  time += minuteMs;
  claims.push(newHire);
  await claimsTick();
  expect(opened.splice(0)).toEqual([key(newHire)]);

  await notifyOfficeTask(runtime, { database: office.database, assigneeId: office.employeeId, taskId: "office_task:t1" });
  await notifyOfficeRequestResolved(runtime, { ...office, notificationId: "user_notification:n1" });
  opened.length = 0;
  inserted.clear();
  discovered.set(key(office), {
    tasks: ["office_task:t1", "office_task:t2", "office_task:t1"],
    requests: ["user_notification:n1"],
  });
  time += minuteMs;
  await officeTick();
  expect(opened.splice(0)).toEqual([key(office)]);
  expect(inserted.get(key(office))).toEqual([
    "office-task:office_task:t1", "office-task:office_task:t2", "office-request:user_notification:n1",
  ]);
  time += minuteMs;
  await officeTick();
  expect(opened.splice(0)).toEqual([]);
  markers.push({ id: "office_reconcile_wake:wake", employee: office.employeeId, revision: "new" });
  await officeTick();
  expect(opened.splice(0)).toEqual([key(office)]);
  await officeTick();
  expect(opened.splice(0)).toEqual([]);
  await claimsTick();
  expect(opened.splice(0)).toEqual(claims.map(key));
  expect(inserted.get(key(leased))?.[0]).toEndWith(":2026-10-01");
});
