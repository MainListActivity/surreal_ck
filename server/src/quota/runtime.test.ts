import { expect, test } from "bun:test";
import { startNativeQuotaRuntime } from "./runtime";
import { startQuotaLoop } from "./sweeps";
import { resetWorkerLiveness } from "./worker-liveness";

function manualClock() {
  let now = 0;
  type Timer = { at: number; repeat?: number; run(): void };
  const timers = new Set<Timer>();
  const schedule = (run: () => void, offset: number, repeat?: number) => {
    const timer = { at: now + offset, repeat, run };
    timers.add(timer);
    return timer;
  };
  return {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => schedule(run, ms),
    setInterval: (run: () => void, ms: number) => schedule(run, ms, ms),
    clearTimeout: (timer: unknown) => { timers.delete(timer as Timer); },
    clearInterval: (timer: unknown) => { timers.delete(timer as Timer); },
    async advanceTo(target: number) {
      while (true) {
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > target) break;
        now = next.at;
        if (next.repeat === undefined) timers.delete(next);
        else next.at += next.repeat;
        next.run();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      now = target;
    },
  };
}

test("配额五环错峰启动，并按各自原有周期继续 tick", async () => {
  const clock = manualClock();
  const ticks = new Map<string, number[]>();
  const runtime = startNativeQuotaRuntime((input) => {
    const times: number[] = [];
    ticks.set(input.name, times);
    return startQuotaLoop({
      ...input,
      ...clock,
      async runOnce() { times.push(clock.now()); },
      onSuccess: undefined,
    });
  });
  try {
    await clock.advanceTo(249);
    expect([...ticks]).toEqual([
      ["provider-events", [50]],
      ["operator-intents", [0]],
      ["materialization", [100]],
      ["lifecycle-boundaries", [150]],
      ["native-audit", [200]],
    ]);

    await clock.advanceTo(120_200);
    const periods: Record<string, number> = {
      "provider-events": 250,
      "operator-intents": 250,
      materialization: 250,
      "lifecycle-boundaries": 60_000,
      "native-audit": 10_000,
    };
    for (const [name, times] of ticks) {
      const period = periods[name];
      expect(times).toHaveLength(1 + Math.floor((clock.now() - times[0]) / period));
      expect(times.every((at, i) => at === times[0] + i * period)).toBeTrue();
    }
  } finally {
    runtime.stop();
    resetWorkerLiveness();
  }
});

test("关闭配额 runtime 会取消待启动的 tick 和已注册的周期", async () => {
  const clock = manualClock();
  const ticks: string[] = [];
  const runtime = startNativeQuotaRuntime((input) => startQuotaLoop({
    ...input,
    ...clock,
    async runOnce() { ticks.push(input.name); },
    onSuccess: undefined,
  }));
  try {
    runtime.stop();
    await clock.advanceTo(60_250);
    expect(ticks).toEqual(["operator-intents"]);
  } finally {
    resetWorkerLiveness();
  }
});
