import { expect, test } from "bun:test";
import { sfuReconnectPolicy } from "./sfu-reconnect";

test("短断和只有信令失败时保留原媒体", () => {
  let lost = true;
  const policy = sfuReconnectPolicy(() => { throw new Error("unexpected restart"); }, () => lost,
    { nextRetryDelayInMs: () => 7100 });
  expect(policy.nextRetryDelayInMs({ elapsedMs: 17_999, retryCount: 5 })).toBe(7100);
  lost = false;
  expect(policy.nextRetryDelayInMs({ elapsedMs: 35_000, retryCount: 8 })).toBe(7100);
});

test("长时离线仅请求一次重建，复网后仍有重试预算，下一次断线重新计算", () => {
  let count = 0;
  let lost = true;
  const policy = sfuReconnectPolicy(() => { count++; }, () => lost);
  for (let n = 6; n <= 14; n++) {
    const delay = policy.nextRetryDelayInMs({ elapsedMs: 18_000 + (n - 6) * 3000, retryCount: n });
    expect(delay).toBeGreaterThanOrEqual(2500);
    expect(delay).toBeLessThanOrEqual(3000);
    lost = false;
  }
  expect(count).toBe(1);
  expect(policy.nextRetryDelayInMs({ elapsedMs: 48_000, retryCount: 16 })).toBeNull();
  expect(policy.nextRetryDelayInMs({ elapsedMs: 40_000, retryCount: 17 })).toBeNull();
  expect(policy.nextRetryDelayInMs({ elapsedMs: 0, retryCount: 0 })).toBe(0);
});
