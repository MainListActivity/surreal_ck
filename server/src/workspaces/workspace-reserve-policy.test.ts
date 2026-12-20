import { expect, test } from "bun:test";
import { RefillFailureNotifier, REFILL_FAILURE_ALERT_INTERVAL_MS, RESERVE_LIMIT, RESERVE_LOW_WATERMARK, shouldRefillReserve } from "./workspace-reserve";

test("备用池只有降到低水位才启动，启动后逐个补到目标", () => {
  expect(RESERVE_LIMIT).toBe(5);
  expect(RESERVE_LOW_WATERMARK).toBe(2);
  expect(shouldRefillReserve(3, false)).toBe(false);
  expect(shouldRefillReserve(3, true)).toBe(true);
  expect(shouldRefillReserve(2, false)).toBe(true);
  expect(shouldRefillReserve(1, true)).toBe(true);
  expect(shouldRefillReserve(4, true)).toBe(true);
  expect(shouldRefillReserve(5, true)).toBe(false);
});

test("补池失败首次告警，持续失败三十分钟内限流，恢复只告警一次", async () => {
  const alerts: unknown[] = [];
  const notifier = new RefillFailureNotifier(async alert => { alerts.push(alert); });
  await notifier.failure(new TypeError("hidden details"), 1_000);
  await notifier.failure(new Error("second failure"), 1_000 + REFILL_FAILURE_ALERT_INTERVAL_MS - 1);
  await notifier.failure(new Error("third failure"), 1_000 + REFILL_FAILURE_ALERT_INTERVAL_MS);
  await notifier.recovered(1_000 + REFILL_FAILURE_ALERT_INTERVAL_MS);
  await notifier.recovered(1_000 + REFILL_FAILURE_ALERT_INTERVAL_MS + 1);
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
