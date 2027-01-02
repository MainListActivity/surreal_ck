import { expect, test } from "bun:test";
import { mediaLost, sfuReconnectPolicy } from "./sfu-reconnect";

test("保留仍有媒体的连接，未建立连接也不主动关闭", () => {
  expect(mediaLost(["connected", "disconnected"])).toBeFalse();
  expect(mediaLost(["failed", "completed"])).toBeFalse();
  expect(mediaLost(["new", "new"])).toBeFalse();
  expect(mediaLost(["disconnected", "checking"])).toBeFalse();
  expect(mediaLost(["disconnected", "failed"])).toBeTrue();
  expect(mediaLost(["new", "disconnected"])).toBeTrue();
});

test("只在长断舍弃失效媒体后限制退避，恢复后回到 SDK 默认策略", () => {
  let lost = false;
  const policy = sfuReconnectPolicy(() => lost, { nextRetryDelayInMs: () => 7100 });
  for (const elapsedMs of [3000, 12000, 35000]) {
    expect(policy.nextRetryDelayInMs({ elapsedMs, retryCount: 5 })).toBe(7100);
  }
  lost = true;
  for (let n = 6; n <= 14; n++) {
    const delay = policy.nextRetryDelayInMs({ elapsedMs: 18_000 + (n - 6) * 3000, retryCount: n });
    expect(delay).toBeGreaterThanOrEqual(2500);
    expect(delay).toBeLessThanOrEqual(3000);
  }
  expect(policy.nextRetryDelayInMs({ elapsedMs: 48_000, retryCount: 16 })).toBeNull();
  expect(policy.nextRetryDelayInMs({ elapsedMs: 40_000, retryCount: 17 })).toBeNull();
  lost = false;
  expect(policy.nextRetryDelayInMs({ elapsedMs: 0, retryCount: 0 })).toBe(7100);
});
