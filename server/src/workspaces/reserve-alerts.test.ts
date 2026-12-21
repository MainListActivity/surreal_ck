import { expect, test } from "bun:test";
import { checkReserveHealth, reconcileReserves } from "./workspace-reserve";
import { ReserveAlerts, PERSISTENCE_MS } from "./reserve-alerts";

test("发送失败不占去重窗口，故障和恢复按序补投，恢复无需再建一个库", async () => {
  const keys: string[] = [];
  const alerts = new ReserveAlerts(async ({ key }) => {
    keys.push(key);
    if (keys.length % 2) throw new Error("offline");
  });
  alerts.failure(new Error());
  await alerts.flush();
  alerts.recovered();
  await alerts.flush();
  await alerts.flush();
  await alerts.flush();
  await alerts.flush();
  expect(keys).toEqual(["workspace-reserve-refill-failed", "workspace-reserve-refill-failed",
    "workspace-reserve-refill-recovered", "workspace-reserve-refill-recovered"]);
});

test("空池投递阻塞时仍可返回数量，发送失败继续补投，投递成功后才确认原空池期", async () => {
  const gate = Promise.withResolvers<void>();
  let sends = 0, confirmed = 0;
  const alerts = new ReserveAlerts(async () => {
    if (++sends === 1) await gate.promise;
  });
  const system = { query: async () => [0, [{ due: true, generation: 42 }]] };
  let generation = 0;
  const count = await checkReserveHealth(system, alerts, async value => { confirmed++; generation = value; });
  expect(count).toBe(0);
  const pending = alerts.flush();
  await alerts.flush();
  expect(sends).toBe(1);
  gate.reject(new Error("offline"));
  await pending;
  expect(confirmed).toBe(0);
  await alerts.flush();
  expect(confirmed).toBe(1);
  expect(generation).toBe(42);
  expect(sends).toBe(2);
});

test("持续 30 分钟才告警，确认恢复重新计时，三类告警独立", async () => {
  const sent: string[] = [];
  const alerts = new ReserveAlerts(async ({ key }) => { sent.push(key); });
  for (const issue of ["conflict", "unregistered", "backup"] as const) {
    alerts.observe(issue, true, 0);
    alerts.observe(issue, false, 10);
    alerts.observe(issue, true, 11);
    alerts.observe(issue, true, PERSISTENCE_MS + 10);
    await alerts.flush();
    expect(sent).toHaveLength(0);
  }
  for (const issue of ["conflict", "unregistered", "backup"] as const) {
    alerts.observe(issue, true, PERSISTENCE_MS + 11);
    await alerts.flush();
    alerts.observe(issue, true, PERSISTENCE_MS + 12);
    await alerts.flush();
  }
  expect(sent).toEqual(["workspace-reserve-conflict", "workspace-reserve-unregistered", "workspace-reserve-backup"]);
});

test("未登记物理库持续存在时报告公司，确认失败只重试确认，不重复投递", async () => {
  const sent: string[] = [];
  let now = 0;
  const alerts = new ReserveAlerts(async ({ key }) => { sent.push(key); }, () => now);
  const system = { query: async () => [[], { databases: [{ name: "ws_aabbccddeeff", comment: "reserve-test", id: 1 }] }, []] };
  await reconcileReserves(system, alerts);
  now = PERSISTENCE_MS;
  await reconcileReserves(system, alerts);
  let attempts = 0;
  alerts.empty(async () => { if (++attempts === 1) throw new Error("db unavailable"); });
  await alerts.flush();
  await alerts.flush();
  expect(attempts).toBe(2);
  expect(sent).toEqual(["workspace-reserve-unregistered", "workspace-reserve-empty"]);
});
