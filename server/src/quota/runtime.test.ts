import { expect, test } from "bun:test";
import { ControlPlaneWriteGate, startNativeQuotaRuntime } from "./runtime";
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

test.each([
  {
    randomValues: [0, 0, 0, 0, 0, 0],
    firstTicks: [40, 80, 0, 120, 160, 200],
  },
  {
    randomValues: [0.999, 0.999, 0.999, 0.999, 0.999, 0.999],
    firstTicks: [59, 99, 19, 139, 179, 219],
  },
])("配额六环错峰启动，并按各自原有周期继续 tick（$firstTicks）", async ({
  randomValues,
  firstTicks,
}) => {
  const clock = manualClock();
  const ticks = new Map<string, number[]>();
  const jitterSample = randomValues.values();
  const runtime = startNativeQuotaRuntime((input) => {
    const times: number[] = [];
    ticks.set(input.name, times);
    return startQuotaLoop({
      ...input,
      ...clock,
      random: () => jitterSample.next().value ?? Number.NaN,
      async runOnce() { times.push(clock.now()); },
      onSuccess: undefined,
    });
  });
  try {
    await clock.advanceTo(249);
    expect([...ticks]).toEqual([
      ["provider-events", [firstTicks[0]]],
      ["paddle-events", [firstTicks[1]]],
      ["operator-intents", [firstTicks[2]]],
      ["materialization", [firstTicks[3]]],
      ["lifecycle-boundaries", [firstTicks[4]]],
      ["native-audit", [firstTicks[5]]],
    ]);
    const phases = [...ticks.values()].map(([at]) => at).sort((a, b) => a - b);
    for (let i = 0; i < phases.length; i++) {
      const nextPhase = phases[i + 1] ?? phases[0] + 250;
      expect(nextPhase - phases[i]).toBeGreaterThanOrEqual(31);
    }

    await clock.advanceTo(120_249);
    const periods: Record<string, number> = {
      "provider-events": 250,
      "paddle-events": 250,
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
    random: () => 0,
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

test("operator intent 与 materialization 的写事务按提交顺序串行", async () => {
  const gate = new ControlPlaneWriteGate();
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = gate.run(async () => {
    events.push("first:start");
    await firstBlocked;
    events.push("first:end");
    return "first";
  });
  const second = gate.run(async () => {
    events.push("second:start");
    events.push("second:end");
    return "second";
  });

  await Bun.sleep(0);
  expect(events).toEqual(["first:start"]);
  releaseFirst();
  await expect(first).resolves.toBe("first");
  await expect(second).resolves.toBe("second");
  expect(events).toEqual([
    "first:start",
    "first:end",
    "second:start",
    "second:end",
  ]);
});
