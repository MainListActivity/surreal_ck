import { expect, test } from "bun:test";
import { QueryError, StringRecordId } from "surrealdb";
import { refillPriority } from "./refill-priority";
import { ReserveAlerts, PERSISTENCE_MS } from "./reserve-alerts";
import { buildOneReserve, RESERVE_LIMIT, RESERVE_LOW_WATERMARK, shouldRefillReserve } from "./workspace-reserve";

test("备用池只有降到低水位才启动，启动后逐个补到目标", () => {
  expect(RESERVE_LIMIT).toBe(10);
  expect(RESERVE_LOW_WATERMARK).toBe(8);
  expect(shouldRefillReserve(9, false)).toBe(false);
  expect(shouldRefillReserve(9, true)).toBe(true);
  expect(shouldRefillReserve(8, false)).toBe(true);
  expect(shouldRefillReserve(0, false)).toBe(true);
  expect(shouldRefillReserve(10, true)).toBe(false);
});

test("补池失败首次告警，持续失败三十分钟内限流，恢复只告警一次", async () => {
  const alerts: unknown[] = [];
  let now = 1_000;
  const notifier = new ReserveAlerts(async alert => { alerts.push(alert); }, () => now);
  notifier.failure(new TypeError("hidden details"));
  await notifier.flush();
  now += PERSISTENCE_MS - 1;
  notifier.failure(new Error("second failure"));
  await notifier.flush();
  now++;
  notifier.failure(new Error("third failure"));
  await notifier.flush();
  notifier.recovered();
  await notifier.flush();
  notifier.recovered();
  await notifier.flush();
  expect(alerts).toEqual([{
    key: "workspace-reserve-refill-failed",
    severity: "critical",
    title: "工作区备用池补充失败，将自动重试",
    detail: { error: "TypeError", retryInMs: 15_000 },
  }, {
    key: "workspace-reserve-refill-failed",
    severity: "critical",
    title: "工作区备用池补充失败，将自动重试",
    detail: { error: "Error", retryInMs: 15_000 },
  }, {
    key: "workspace-reserve-refill-recovered",
    severity: "info",
    title: "工作区备用池补充已恢复",
    detail: { retryInMs: 15_000 },
  }]);
});

test("前台繁忙时 buildOneReserve 入口立即让行，不发起建库事务", async () => {
  const leave = refillPriority.enter();
  let systemQueries = 0;
  try {
    const built = await buildOneReserve(async () => ({
      async query() {
        systemQueries += 1;
        return [[]];
      },
    }), "main");
    expect(built).toBeUndefined();
    expect(systemQueries).toBe(0);
  } finally {
    leave();
  }
});

test("后台补池迁移写入遇冲突且前台繁忙时，立即释放 batch 门并让行，前台结束后才重试", async () => {
  let gateHeld = false;
  let builderRow: Record<string, unknown> | undefined;
  let firstMigrationAttempts = 0;
  let attemptsWhileForegroundBusy = 0;
  let gateHeldWhileForegroundWaiting = false;
  let releaseForeground: (() => void) | undefined;
  const foregroundEntered = Promise.withResolvers<void>();
  const controller = new AbortController();

  const buildPromise = buildOneReserve(async (database) => ({
    async query(sql, params) {
      const normalized = sql.trim().replace(/\s+/g, " ");
      if (database === "_system") {
        if (normalized.includes("DEFINE DATABASE")) {
          const name = String(params?.name ?? "ws_aabbccddeeff");
          const marker = String(params?.marker ?? "reserve-00000000-0000-0000-0000-000000000001");
          builderRow = { db_name: name, marker, physical_id: 7, version: Number(params?.version ?? 1), ready: false };
          return [[]];
        }
        if (normalized.includes("FROM workspace_reserve:builder")) {
          return [builderRow ? [builderRow] : []];
        }
        if (normalized.includes("UPDATE provisioning_write_gate:global") && normalized.includes("RETURN VALUE id")) {
          gateHeld = true;
          return [[new StringRecordId("provisioning_write_gate:global")]];
        }
        if (normalized.includes("UPDATE provisioning_write_gate:global")) {
          gateHeld = false;
          return [[]];
        }
        if (normalized.includes("DELETE workspace_reserve")) {
          builderRow = undefined;
          return [[]];
        }
        if (normalized.includes("RETURN array::len")) {
          return [0, [{ due: false, generation: 0 }]];
        }
        return [[]];
      }

      if (normalized.includes("UPSERT schema_version:current")) {
        firstMigrationAttempts += 1;
        if (firstMigrationAttempts === 1) {
          releaseForeground = refillPriority.enter();
          foregroundEntered.resolve();
          throw new QueryError({
            kind: "Query",
            message: "Cannot COMMIT: Transaction conflict: /*\\x00\\x00\\x00\\x00*\\x00\\x00\\x00\\x0c!cf. This transaction can be retried",
          });
        }
        if (refillPriority.busy) {
          attemptsWhileForegroundBusy += 1;
        }
        // 中止测试以避免执行完整迁移链；只需验证让行后确实重新进入即可。
        controller.abort(new Error("stop-after-resume"));
        throw new Error("stop-after-resume");
      }
      return [[]];
    },
  }), "main", controller.signal);

  try {
    await Promise.race([
      foregroundEntered.promise,
      buildPromise.then(() => { throw new Error("补池在首次迁移冲突前已退出"); }),
    ]);
    // 给后台充足时间（> retryAtomicConflict 初始退避）观察它是否仍持有 gate 或盲重试。
    await Bun.sleep(150);
    gateHeldWhileForegroundWaiting = gateHeld;
    expect(attemptsWhileForegroundBusy).toBe(0);
    expect(gateHeldWhileForegroundWaiting).toBe(false);
  } finally {
    releaseForeground?.();
  }
  await buildPromise.catch((error: unknown) => {
    expect(String(error)).toContain("stop-after-resume");
  });
  expect(firstMigrationAttempts).toBe(2);
});
