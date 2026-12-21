import { describe, expect, test } from "bun:test";
import type {
  ControlPlaneObject,
  QuotaSweepName,
} from "@surreal-ck/shared/native-quota";
import { DateTime, StringRecordId } from "surrealdb";
import type {
  MaterializationLease,
  QuotaReconcileResult,
} from "./reconciler";
import { QuotaReconciler } from "./reconciler";
import {
  ControlPlaneSweep,
  MaterializationWorker,
  NativeAuditSweep,
  ProviderReconciliation,
  quotaLoopErrorBackoffMs,
  startQuotaLoop,
  type PersistentSweepStore,
  type SweepLease,
} from "./sweeps";

type CursorState = {
  cursor?: string;
  epoch: number;
  leaseOwner?: string;
  leaseExpiresAt?: DateTime;
  fencingToken: number;
  attemptCount: number;
  nextAttemptAt?: DateTime;
  lastErrorCode?: string;
};

const start = new DateTime("2026-08-02T00:00:00.000Z");

function at(milliseconds: number): DateTime {
  return DateTime.fromEpochNanoseconds(
    start.nanoseconds + BigInt(milliseconds) * 1_000_000n,
  );
}

class MemorySweepStore implements PersistentSweepStore {
  readonly states = new Map<QuotaSweepName, CursorState>();

  state(name: QuotaSweepName): CursorState {
    let current = this.states.get(name);
    if (!current) {
      current = {
        epoch: 0,
        fencingToken: 0,
        attemptCount: 0,
      };
      this.states.set(name, current);
    }
    return current;
  }

  async claimSweep(input: {
    name: QuotaSweepName;
    workerId: string;
    now: DateTime;
    leaseDurationMs: number;
  }): Promise<SweepLease | undefined> {
    const state = this.state(input.name);
    if (
      state.nextAttemptAt
      && input.now.nanoseconds < state.nextAttemptAt.nanoseconds
    ) {
      return undefined;
    }
    if (
      state.leaseOwner
      && state.leaseExpiresAt
      && input.now.nanoseconds < state.leaseExpiresAt.nanoseconds
    ) {
      return undefined;
    }
    state.fencingToken += 1;
    state.attemptCount += 1;
    state.leaseOwner = input.workerId;
    state.leaseExpiresAt = at(
      Number((input.now.nanoseconds - start.nanoseconds) / 1_000_000n)
        + input.leaseDurationMs,
    );
    return {
      name: input.name,
      workerId: input.workerId,
      fencingToken: state.fencingToken,
      cursor: state.cursor,
      epoch: state.epoch,
      attemptNumber: state.attemptCount,
      startedAt: input.now,
      leaseExpiresAt: state.leaseExpiresAt,
    };
  }

  async checkpointSweep(
    lease: SweepLease,
    checkpoint: {
      cursor?: string;
      completed: boolean;
      processed: number;
      failed: number;
      completedAt: DateTime;
    },
  ): Promise<boolean> {
    const state = this.state(lease.name);
    if (
      state.fencingToken !== Number(lease.fencingToken)
      || state.leaseOwner !== lease.workerId
    ) {
      return false;
    }
    state.cursor = checkpoint.completed ? undefined : checkpoint.cursor;
    if (checkpoint.completed) state.epoch += 1;
    state.leaseOwner = undefined;
    state.leaseExpiresAt = undefined;
    state.attemptCount = 0;
    state.nextAttemptAt = undefined;
    state.lastErrorCode = undefined;
    return true;
  }

  async failSweep(
    lease: SweepLease,
    failure: {
      errorCode: string;
      errorRetryable: boolean;
      errorDetails: ControlPlaneObject;
      nextAttemptAt: DateTime;
      failedAt: DateTime;
    },
  ): Promise<boolean> {
    const state = this.state(lease.name);
    if (
      state.fencingToken !== Number(lease.fencingToken)
      || state.leaseOwner !== lease.workerId
    ) {
      return false;
    }
    state.leaseOwner = undefined;
    state.leaseExpiresAt = undefined;
    state.nextAttemptAt = failure.nextAttemptAt;
    state.lastErrorCode = failure.errorCode;
    return true;
  }
}

describe("persistent quota sweeps", () => {
  test("two Bun workers cannot concurrently own one sweep lease", async () => {
    const store = new MemorySweepStore();
    const first = await store.claimSweep({
      name: "control_plane_sweep",
      workerId: "bun-a",
      now: start,
      leaseDurationMs: 1_000,
    });
    const second = await store.claimSweep({
      name: "control_plane_sweep",
      workerId: "bun-b",
      now: start,
      leaseDurationMs: 1_000,
    });

    expect(first?.fencingToken).toBe(1);
    expect(second).toBeUndefined();
  });

  test("expired lease is fenced and only the takeover can checkpoint", async () => {
    const store = new MemorySweepStore();
    const stale = await store.claimSweep({
      name: "native_audit_sweep",
      workerId: "bun-a",
      now: start,
      leaseDurationMs: 1_000,
    });
    const takeover = await store.claimSweep({
      name: "native_audit_sweep",
      workerId: "bun-b",
      now: at(1_001),
      leaseDurationMs: 1_000,
    });
    if (!stale || !takeover) throw new Error("expected both leases");

    await expect(store.checkpointSweep(stale, {
      completed: true,
      processed: 1,
      failed: 0,
      completedAt: at(1_002),
    })).resolves.toBeFalse();
    await expect(store.checkpointSweep(takeover, {
      completed: true,
      processed: 1,
      failed: 0,
      completedAt: at(1_002),
    })).resolves.toBeTrue();
    expect(takeover.fencingToken).toBe(2);
  });

  test("crash/restart resumes the persisted cursor after lease expiry", async () => {
    const store = new MemorySweepStore();
    store.state("provider_reconciliation").cursor = "provider:page-7";
    await store.claimSweep({
      name: "provider_reconciliation",
      workerId: "crashed",
      now: start,
      leaseDurationMs: 1_000,
    });

    let receivedCursor: string | undefined;
    const restarted = new ProviderReconciliation(
      store,
      {
        async processPage(input) {
          receivedCursor = input.cursor;
          return {
            nextCursor: "provider:page-8",
            completed: false,
            processed: 20,
            failed: 1,
          };
        },
      },
      "restarted",
      { clock: { now: () => at(1_001) } },
    );

    await expect(restarted.runOnce()).resolves.toMatchObject({
      kind: "checkpointed",
      processed: 20,
      failed: 1,
    });
    expect(receivedCursor).toBe("provider:page-7");
    expect(store.state("provider_reconciliation").cursor).toBe(
      "provider:page-8",
    );
  });

  test("failure persists exponential backoff and a restart respects it", async () => {
    const store = new MemorySweepStore();
    let now = start;
    const sweep = new ControlPlaneSweep(
      store,
      {
        async processPage() {
          throw Object.assign(new Error("temporary"), {
            code: "provider_unavailable",
          });
        },
      },
      "bun-a",
      {
        clock: { now: () => now },
        random: () => 0.5,
        baseBackoffMs: 5_000,
      },
    );

    await expect(sweep.runOnce()).resolves.toMatchObject({
      kind: "retry_scheduled",
      errorCode: "provider_unavailable",
    });
    now = at(4_999);
    await expect(sweep.runOnce()).resolves.toMatchObject({ kind: "idle" });
    now = at(5_000);
    await expect(sweep.runOnce()).resolves.toMatchObject({
      kind: "retry_scheduled",
    });
    expect(store.state("control_plane_sweep").attemptCount).toBe(2);
  });

  test("native audit and provider reconciliation keep independent cursors", async () => {
    const store = new MemorySweepStore();
    const handler = {
      async processPage() {
        return { completed: true, processed: 2, failed: 0 };
      },
    };
    const audit = new NativeAuditSweep(store, handler, "bun-a", {
      clock: { now: () => start },
    });
    const provider = new ProviderReconciliation(store, handler, "bun-a", {
      clock: { now: () => start },
    });

    await audit.runOnce();
    await provider.runOnce();

    expect(store.state("native_audit_sweep").epoch).toBe(1);
    expect(store.state("provider_reconciliation").epoch).toBe(1);
  });
});

describe("MaterializationWorker and loop scheduling", () => {
  test("worker claims one persisted operation and delegates to reconciler", async () => {
    const claimed = {
      operation: new StringRecordId("quota_materialization_operation:one"),
    } as MaterializationLease;
    const expected: QuotaReconcileResult = {
      kind: "succeeded",
      operation: claimed.operation,
      ddlExecuted: false,
      rebuilt: false,
    };
    const worker = new MaterializationWorker(
      {
        async claimNextMaterialization() {
          return claimed;
        },
      },
      {
        async reconcile() {
          return expected;
        },
      } as QuotaReconciler,
      "bun-a",
      { clock: { now: () => start } },
    );

    await expect(worker.runOnce()).resolves.toEqual({
      kind: "processed",
      reconcile: expected,
    });
  });

  test("loop runs immediately, repeats, and can be stopped", async () => {
    let runs = 0;
    let tick: (() => void) | undefined;
    let cleared = false;
    const handle = startQuotaLoop({
      name: "unit-scheduling",
      async runOnce() {
        runs += 1;
      },
      intervalMs: 1_000,
      setInterval(handler) {
        tick = handler;
        return "timer";
      },
      clearInterval(handle) {
        cleared = handle === "timer";
      },
    });

    expect(runs).toBe(1);
    await Bun.sleep(0); // 首个 tick 记账落地（防重入窗口）
    tick?.();
    await Bun.sleep(0);
    expect(runs).toBe(2);
    handle.stop();
    expect(cleared).toBeTrue();
  });

  test("error backoff doubles from the interval, caps at 15s and jitters ±25%", () => {
    expect(quotaLoopErrorBackoffMs(250, 0, 0.5)).toBe(0);
    expect(quotaLoopErrorBackoffMs(250, 1, 0.5)).toBe(250);
    expect(quotaLoopErrorBackoffMs(250, 3, 0.5)).toBe(1_000);
    expect(quotaLoopErrorBackoffMs(250, 30, 0.5)).toBe(15_000);
    expect(quotaLoopErrorBackoffMs(250, 3, 0)).toBe(750);
    expect(quotaLoopErrorBackoffMs(250, 3, 1)).toBe(1_250);
    // 抖动不突破上限
    expect(quotaLoopErrorBackoffMs(250, 30, 1)).toBe(15_000);
    // 间隔本身超过上限的环路不额外拉长
    expect(quotaLoopErrorBackoffMs(60_000, 5, 0.5)).toBe(60_000);
  });

  test("failing loop skips ticks during backoff and resets after a success", async () => {
    let clock = 0;
    let runs = 0;
    let fail = true;
    let tick: (() => void) | undefined;
    const errors: unknown[] = [];
    const handle = startQuotaLoop({
      name: "unit-backoff",
      async runOnce() {
        runs += 1;
        if (fail) throw new Error("conflict");
      },
      intervalMs: 250,
      now: () => clock,
      random: () => 0.5,
      onError: (error) => errors.push(error),
      setInterval(handler) {
        tick = handler;
        return "timer";
      },
      clearInterval() {},
    });
    const step = async (ms: number) => {
      clock += ms;
      tick?.();
      await Bun.sleep(0);
      await Bun.sleep(0);
    };

    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(runs).toBe(1); // 第 1 次失败 → 退避 250ms
    await step(100);
    expect(runs).toBe(1);
    await step(150);
    expect(runs).toBe(2); // 第 2 次失败 → 退避 500ms
    await step(250);
    expect(runs).toBe(2);
    await step(250);
    expect(runs).toBe(3); // 第 3 次失败 → 退避 1000ms
    fail = false;
    await step(999);
    expect(runs).toBe(3);
    await step(1);
    expect(runs).toBe(4); // 成功 → 复位
    await step(250);
    expect(runs).toBe(5);
    expect(errors).toHaveLength(3);
    handle.stop();
  });

  test("空闲环路按 250→500→1000ms 退避，有事件立即恢复 250ms", async () => {
    let clock = 0;
    let runs = 0;
    let next: ReturnType<typeof setTimeout> | undefined;
    let schedule: (() => void) | undefined;
    const times: number[] = [];
    const handle = startQuotaLoop({
      name: "unit-idle-backoff",
      intervalMs: 250,
      tickTimeoutMs: 0,
      abortTimeoutMs: 0,
      adaptiveIdleBackoff: true,
      isIdle: result => result === "idle",
      now: () => clock,
      async runOnce() {
        runs += 1;
        times.push(clock);
        return runs === 4 ? "processed" : "idle";
      },
      setTimeout(handler, ms) {
        expect(next).toBeUndefined();
        next = setTimeout(() => undefined, ms) as ReturnType<typeof setTimeout>;
        schedule = () => {
          next = undefined;
          handler();
        };
        return next;
      },
      clearTimeout() {},
    });
    const fire = async (at: number) => {
      clock = at;
      const callback = schedule;
      schedule = undefined;
      callback?.();
      await Bun.sleep(0);
      await Bun.sleep(0);
    };
    try {
      await Bun.sleep(0);
      expect(times).toEqual([0]);
      await fire(250);
      expect(times).toEqual([0, 250]);
      await fire(750);
      expect(times).toEqual([0, 250, 750]);
      await fire(1_750);
      expect(times).toEqual([0, 250, 750, 1_750]);
      // 有事件后的下一次仍按 250ms 轮询，而不是继续 1s。
      await fire(2_000);
      expect(times).toEqual([0, 250, 750, 1_750, 2_000]);
    } finally {
      handle.stop();
    }
  });

  test("每分钟汇总真实的 loop 调用次数，不包含跳过 tick", async () => {
    let clock = 0;
    let schedule: (() => void) | undefined;
    const summaries: number[] = [];
    const handle = startQuotaLoop({
      name: "unit-query-summary",
      intervalMs: 250,
      now: () => clock,
      onQuerySummary: count => summaries.push(count),
      async runOnce() { return "idle"; },
      setInterval(handler) {
        schedule = handler;
        return "timer";
      },
      clearInterval() {},
    });
    try {
      await Bun.sleep(0);
      for (let i = 1; i <= 240; i += 1) {
        clock = i * 250;
        schedule?.();
        await Bun.sleep(0);
      }
      expect(summaries).toEqual([240]);
    } finally {
      handle.stop();
    }
  });
});

describe("adaptive quota loop rescheduling", () => {
  type LoopInput = Parameters<typeof startQuotaLoop>[0];
  type AdaptiveLoopInput = LoopInput & {
    adaptiveIdleBackoff?: boolean;
    isIdle?: (result: unknown) => boolean;
  };

  type Timer = {
    handler: () => void;
    ms: number;
    due: number;
  };

  function makeAdaptiveLoop(
    input: Omit<AdaptiveLoopInput, "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval">,
    state: { now: number; timers: Timer[] },
  ) {
    let intervalHandler: (() => void) | undefined;
    return {
      handle: startQuotaLoop({
        ...input,
        now: () => state.now,
        setTimeout(handler, ms) {
          const timer = { handler, ms, due: state.now + ms };
          state.timers.push(timer);
          return timer;
        },
        clearTimeout(timer) {
          const index = state.timers.indexOf(timer as Timer);
          if (index >= 0) state.timers.splice(index, 1);
        },
        setInterval(handler) {
          intervalHandler = handler;
          return "interval";
        },
        clearInterval() {
          intervalHandler = undefined;
        },
      } as LoopInput),
      getIntervalHandler: () => intervalHandler,
    };
  }

  const flush = async () => {
    await Bun.sleep(0);
    await Bun.sleep(0);
  };

  test("定时器提前 1ms 触发于退避期时仍安排下一轮", async () => {
    const state = { now: 0, timers: [] as Timer[] };
    let calls = 0;
    const { handle } = makeAdaptiveLoop({
      name: "unit-early-backoff-reschedule",
      intervalMs: 250,
      tickTimeoutMs: 0,
      abortTimeoutMs: 0,
      adaptiveIdleBackoff: true,
      random: () => 0.5,
      async runOnce() {
        calls += 1;
        throw new Error("temporary");
      },
    }, state);

    try {
      await flush();
      expect(calls).toBe(1);
      expect(state.timers).toHaveLength(1);

      const first = state.timers.shift()!;
      state.now = first.due - 1;
      first.handler();
      await flush();

      expect(state.timers).toHaveLength(1);
      expect(state.timers[0]?.ms).toBeGreaterThan(0);
    } finally {
      handle.stop();
    }
  });

  test("定时器提前 1ms且上一轮未结束时仍安排下一轮", async () => {
    const state = { now: 0, timers: [] as Timer[] };
    let calls = 0;
    let resolveSecond: (() => void) | undefined;
    const { handle } = makeAdaptiveLoop({
      name: "unit-early-inflight-reschedule",
      intervalMs: 250,
      tickTimeoutMs: 0,
      abortTimeoutMs: 0,
      adaptiveIdleBackoff: true,
      isIdle: result => result === "idle",
      async runOnce() {
        calls += 1;
        if (calls === 1) return "idle";
        await new Promise<void>(resolve => {
          resolveSecond = resolve;
        });
        return "processed";
      },
    }, state);

    try {
      await flush();
      expect(calls).toBe(1);
      expect(state.timers).toHaveLength(1);

      const first = state.timers.shift()!;
      state.now = first.due - 1;
      first.handler();
      await flush();
      expect(calls).toBe(2);

      // 重复/提前触发同一回调模拟上一轮未结束时的 tick。
      first.handler();
      await flush();

      expect(state.timers).toHaveLength(1);
      expect(state.timers[0]?.ms).toBeGreaterThan(0);
      resolveSecond?.();
      await flush();
    } finally {
      handle.stop();
    }
  });
});
