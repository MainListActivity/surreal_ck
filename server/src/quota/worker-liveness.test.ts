import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getWorkerLivenessSnapshot,
  resetWorkerLiveness,
} from "./worker-liveness";
import { startQuotaLoop } from "./sweeps";

// setInterval 用手动触发器：单测里显式推进 tick，避免真实计时。
function manualInterval() {
  let handler: (() => void) | undefined;
  return {
    setInterval: (fn: () => void) => {
      handler = fn;
      return 0;
    },
    clearInterval: () => {
      handler = undefined;
    },
    fire: () => handler?.(),
    get active() {
      return handler !== undefined;
    },
  };
}

describe("quota worker loop liveness", () => {
  beforeEach(() => resetWorkerLiveness());
  afterEach(() => resetWorkerLiveness());

  test("成功 tick 记账为存活；报错递增 consecutiveErrors 并保留错误名", async () => {
    const timer = manualInterval();
    let calls = 0;
    const loop = startQuotaLoop({
      name: "unit-loop",
      runOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
      },
      intervalMs: 10,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
    });

    timer.fire(); // 第一次手动 tick：构造时那次已挂起（微任务未落地）→ 跳过
    await Bun.sleep(5); // 构造 tick 的报错此时结算
    let snapshot = getWorkerLivenessSnapshot().loops[0];
    expect(snapshot.loop).toBe("unit-loop");
    expect(snapshot.consecutiveErrors).toBe(1);
    expect(snapshot.lastError).toBe("Error");
    expect(snapshot.ok).toBe(false); // 报过错且从未成功 → 失活可见

    await Bun.sleep(20); // 等过首次失败的退避（10ms × ≤1.25）
    timer.fire(); // 第二次 tick：成功
    await Bun.sleep(5);
    snapshot = getWorkerLivenessSnapshot().loops[0];
    expect(snapshot.consecutiveErrors).toBe(0);
    expect(snapshot.secondsSinceLastSuccess).toBeLessThan(1);
    loop.stop();
    expect(timer.active).toBe(false);
  });

  test("挂起的 runOnce 防重入：后续 tick 跳过且不叠加查询", async () => {
    const timer = manualInterval();
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loop = startQuotaLoop({
      name: "unit-hang",
      runOnce: () => {
        calls += 1;
        return gate;
      },
      intervalMs: 10,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      tickTimeoutMs: 5_000,
    });

    timer.fire();
    expect(calls).toBe(1);
    timer.fire();
    timer.fire();
    expect(calls).toBe(1); // 未落地不叠加
    const snapshot = getWorkerLivenessSnapshot().loops[0];
    expect(snapshot.inflight).toBe(true);
    expect(snapshot.skippedTicks).toBe(3);
    release?.();
    loop.stop();
  });

  test("watchdog 超时：挂起 tick 只告警不重叠，真正结束后环路恢复推进", async () => {
    const timer = manualInterval();
    let calls = 0;
    let rejectFirst: ((reason: Error) => void) | undefined;
    const hang = new Promise<never>((_, reject) => {
      rejectFirst = reject;
    });
    const errors: unknown[] = [];
    const loop = startQuotaLoop({
      name: "unit-timeout",
      runOnce: () => {
        calls += 1;
        return calls === 1 ? hang : Promise.resolve("ok");
      },
      intervalMs: 10,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      tickTimeoutMs: 20,
      abortTimeoutMs: 0,
      onError: (error) => errors.push(error),
    });

    timer.fire(); // 仍在首轮挂起中 → 跳过
    await Bun.sleep(55); // 软超时触发（>=2 次，证明持续告警）
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect((errors[0] as Error).message).toBe("quota_loop_tick_timeout");
    let snapshot = getWorkerLivenessSnapshot().loops[0];
    expect(snapshot.timeouts).toBeGreaterThanOrEqual(1);
    expect(snapshot.consecutiveErrors).toBeGreaterThanOrEqual(1);
    expect(snapshot.inflight).toBe(true);
    expect(snapshot.ok).toBe(false); // 从未成功且已报错 → 失活可见

    timer.fire(); // 上一轮仍未结束 → 必须跳过，不能重叠
    expect(calls).toBe(1);

    // 第一轮真正落地后，等待退避窗口结束即可恢复推进。
    rejectFirst?.(new Error("late settle"));
    await Bun.sleep(25);
    timer.fire();
    expect(calls).toBe(2);
    await Bun.sleep(5);
    snapshot = getWorkerLivenessSnapshot().loops[0];
    expect(snapshot.ok).toBe(true);
    expect(snapshot.inflight).toBe(false);
    expect(snapshot.consecutiveErrors).toBe(0);
    loop.stop();
  });

  test("watchdog 超时后上一轮尚未结束时，下一轮不得重叠运行", async () => {
    const timer = manualInterval();
    let calls = 0;
    let active = 0;
    let maxConcurrent = 0;
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const errors: unknown[] = [];

    const loop = startQuotaLoop({
      name: "unit-no-overlap",
      runOnce: async () => {
        calls += 1;
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        try {
          if (calls === 1) {
            await firstGate;
          }
        } finally {
          active -= 1;
        }
      },
      intervalMs: 10,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      tickTimeoutMs: 20,
      abortTimeoutMs: 0,
      onError: (error) => errors.push(error),
    });

    try {
      expect(calls).toBe(1);
      expect(active).toBe(1);

      // 等过 watchdog 超时（20ms）与首次退避（<=12.5ms），但第一轮仍未结束。
      await Bun.sleep(60);
      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect((errors[0] as Error).message).toBe("quota_loop_tick_timeout");

      timer.fire();
      expect(maxConcurrent).toBe(1);
      expect(calls).toBe(1);

      releaseFirst?.();
      await Bun.sleep(10);
      timer.fire();
      await Bun.sleep(10);
      expect(calls).toBe(2);
      expect(maxConcurrent).toBe(1);
    } finally {
      releaseFirst?.();
      await Bun.sleep(10);
      loop.stop();
    }
  });

  test("硬取消超时触发 AbortSignal，任务退出后循环恢复不永久卡死", async () => {
    const timer = manualInterval();
    let calls = 0;
    let active = 0;
    let maxConcurrent = 0;
    const aborted: Error[] = [];
    const errors: unknown[] = [];

    const loop = startQuotaLoop({
      name: "unit-abort-recover",
      runOnce: async (signal) => {
        calls += 1;
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        try {
          if (calls === 1) {
            await new Promise<never>((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                reject(signal.reason ?? new Error("aborted"));
              }, { once: true });
            });
          }
        } finally {
          active -= 1;
        }
      },
      intervalMs: 10,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      tickTimeoutMs: 20,
      abortTimeoutMs: 45,
      onAbort: (error) => aborted.push(error),
      onError: (error) => errors.push(error),
    });

    try {
      expect(calls).toBe(1);
      await Bun.sleep(30); // 软超时已告警，但未硬取消
      timer.fire();
      expect(calls).toBe(1);
      expect(aborted).toHaveLength(0);

      await Bun.sleep(40); // 硬取消触发并让第 1 轮退出 + 退避完成
      expect(aborted).toHaveLength(1);
      expect(aborted[0]?.message).toBe("quota_loop_tick_aborted");
      expect(errors.some((e) => (e as Error).message === "quota_loop_tick_aborted")).toBe(true);

      timer.fire();
      await Bun.sleep(10);
      expect(calls).toBe(2);
      expect(maxConcurrent).toBe(1);
      const snapshot = getWorkerLivenessSnapshot().loops[0];
      expect(snapshot.ok).toBe(true);
      expect(snapshot.inflight).toBe(false);
    } finally {
      loop.stop();
    }
  });

  test("stop() 会清理看门狗与硬取消定时器，停机后不再产生告警或新轮次", async () => {
    const timer = manualInterval();
    const errors: unknown[] = [];
    const aborted: Error[] = [];
    let releaseFirst: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;

    const loop = startQuotaLoop({
      name: "unit-stop-clean",
      runOnce: async () => {
        calls += 1;
        await gate;
      },
      intervalMs: 10,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      tickTimeoutMs: 20,
      abortTimeoutMs: 35,
      onAbort: (error) => aborted.push(error),
      onError: (error) => errors.push(error),
    });

    loop.stop();
    expect(timer.active).toBe(false);
    await Bun.sleep(60);
    expect(errors).toHaveLength(0);
    expect(aborted).toHaveLength(0);
    timer.fire();
    expect(calls).toBe(1);

    releaseFirst?.();
    await Bun.sleep(5);
  });
});
