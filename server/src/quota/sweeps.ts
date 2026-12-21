import type {
  ControlPlaneObject,
  QuotaSweepName,
  SurrealInteger,
} from "@surreal-ck/shared/native-quota";
import { DateTime, type StringRecordId } from "surrealdb";
import type { MaterializationLease } from "./reconciler";
import { QuotaReconciler } from "./reconciler";
import {
  beginWorkerLoopTick,
  endWorkerLoopTick,
  markWorkerLoopTickTimeout,
  registerWorkerLoop,
  skipWorkerLoopTick,
} from "./worker-liveness";

const DEFAULT_SWEEP_LEASE_MS = 60_000;
const DEFAULT_SWEEP_BACKOFF_MS = 5_000;
const DEFAULT_SWEEP_MAX_BACKOFF_MS = 15 * 60_000;

export interface MaterializationQueue {
  claimNextMaterialization(input: Readonly<{
    workerId: string;
    now: DateTime;
    leaseDurationMs: number;
    workspace?: StringRecordId;
  }>): Promise<MaterializationLease | undefined>;
}

export type MaterializationWorkerResult =
  | Readonly<{ kind: "idle" }>
  | Readonly<{
      kind: "processed";
      reconcile: Awaited<ReturnType<QuotaReconciler["reconcile"]>>;
    }>;

export class MaterializationWorker {
  constructor(
    private readonly queue: MaterializationQueue,
    private readonly reconciler: QuotaReconciler,
    private readonly workerId: string,
    private readonly options: Readonly<{
      leaseDurationMs?: number;
      clock?: Readonly<{ now(): DateTime }>;
    }> = {},
  ) {}

  async runOnce(workspace?: StringRecordId): Promise<MaterializationWorkerResult> {
    const lease = await this.queue.claimNextMaterialization({
      workerId: this.workerId,
      ...(workspace ? { workspace } : {}),
      now: this.options.clock?.now() ?? DateTime.now(),
      leaseDurationMs:
        this.options.leaseDurationMs ?? DEFAULT_SWEEP_LEASE_MS,
    });
    if (!lease) return Object.freeze({ kind: "idle" });
    return Object.freeze({
      kind: "processed",
      reconcile: await this.reconciler.reconcile(lease),
    });
  }
}

export type SweepLease = Readonly<{
  name: QuotaSweepName;
  workerId: string;
  fencingToken: SurrealInteger;
  cursor?: string;
  epoch: SurrealInteger;
  attemptNumber: SurrealInteger;
  startedAt: DateTime;
  leaseExpiresAt: DateTime;
}>;

export interface PersistentSweepStore {
  claimSweep(input: Readonly<{
    name: QuotaSweepName;
    workerId: string;
    now: DateTime;
    leaseDurationMs: number;
  }>): Promise<SweepLease | undefined>;
  checkpointSweep(
    lease: SweepLease,
    checkpoint: Readonly<{
      cursor?: string;
      completed: boolean;
      processed: number;
      failed: number;
      completedAt: DateTime;
    }>,
  ): Promise<boolean>;
  failSweep(
    lease: SweepLease,
    failure: Readonly<{
      errorCode: string;
      errorRetryable: boolean;
      errorDetails: ControlPlaneObject;
      nextAttemptAt: DateTime;
      failedAt: DateTime;
    }>,
  ): Promise<boolean>;
}

export type SweepPageResult = Readonly<{
  nextCursor?: string;
  completed: boolean;
  processed: number;
  failed: number;
}>;

export interface SweepPageHandler {
  processPage(input: Readonly<{
    cursor?: string;
    limit: number;
    fencingToken: SurrealInteger;
  }>): Promise<SweepPageResult>;
}

export type PersistentSweepResult =
  | Readonly<{ kind: "idle"; name: QuotaSweepName }>
  | Readonly<{
      kind: "checkpointed";
      name: QuotaSweepName;
      completed: boolean;
      processed: number;
      failed: number;
    }>
  | Readonly<{ kind: "retry_scheduled"; name: QuotaSweepName; errorCode: string }>
  | Readonly<{ kind: "lease_lost"; name: QuotaSweepName }>;

export type PersistentSweepOptions = Readonly<{
  leaseDurationMs?: number;
  pageLimit?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  clock?: Readonly<{ now(): DateTime }>;
  random?: () => number;
}>;

function addMilliseconds(value: DateTime, milliseconds: number): DateTime {
  return DateTime.fromEpochNanoseconds(
    value.nanoseconds + BigInt(Math.round(milliseconds)) * 1_000_000n,
  );
}

function sweepError(error: unknown): Readonly<{
  code: string;
  details: ControlPlaneObject;
}> {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (
      typeof error === "object"
      && error !== null
      && "code" in error
      && typeof error.code === "string"
    )
    ? error.code
    : "quota_sweep_failed";
  return {
    code,
    details: Object.freeze({ error_name: name }),
  };
}

class PersistentSweepRunner {
  private readonly leaseDurationMs: number;
  private readonly pageLimit: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly clock: Readonly<{ now(): DateTime }>;
  private readonly random: () => number;

  constructor(
    private readonly name: QuotaSweepName,
    private readonly store: PersistentSweepStore,
    private readonly handler: SweepPageHandler,
    private readonly workerId: string,
    options: PersistentSweepOptions = {},
  ) {
    this.leaseDurationMs =
      options.leaseDurationMs ?? DEFAULT_SWEEP_LEASE_MS;
    this.pageLimit = options.pageLimit ?? 100;
    this.baseBackoffMs =
      options.baseBackoffMs ?? DEFAULT_SWEEP_BACKOFF_MS;
    this.maxBackoffMs =
      options.maxBackoffMs ?? DEFAULT_SWEEP_MAX_BACKOFF_MS;
    this.clock = options.clock ?? { now: () => DateTime.now() };
    this.random = options.random ?? Math.random;
  }

  async runOnce(): Promise<PersistentSweepResult> {
    const lease = await this.store.claimSweep({
      name: this.name,
      workerId: this.workerId,
      now: this.clock.now(),
      leaseDurationMs: this.leaseDurationMs,
    });
    if (!lease) return Object.freeze({ kind: "idle", name: this.name });

    try {
      const page = await this.handler.processPage({
        cursor: lease.cursor,
        limit: this.pageLimit,
        fencingToken: lease.fencingToken,
      });
      const accepted = await this.store.checkpointSweep(lease, {
        cursor: page.nextCursor,
        completed: page.completed,
        processed: page.processed,
        failed: page.failed,
        completedAt: this.clock.now(),
      });
      return accepted
        ? Object.freeze({
            kind: "checkpointed",
            name: this.name,
            completed: page.completed,
            processed: page.processed,
            failed: page.failed,
          })
        : Object.freeze({ kind: "lease_lost", name: this.name });
    } catch (error) {
      const classified = sweepError(error);
      const attempt = Math.max(1, Number(lease.attemptNumber));
      const backoff = Math.min(
        this.baseBackoffMs * 2 ** Math.max(0, attempt - 1),
        this.maxBackoffMs,
      );
      const jitter = 0.75 + Math.min(1, Math.max(0, this.random())) * 0.5;
      const failedAt = this.clock.now();
      const accepted = await this.store.failSweep(lease, {
        errorCode: classified.code,
        errorRetryable: true,
        errorDetails: classified.details,
        nextAttemptAt: addMilliseconds(failedAt, backoff * jitter),
        failedAt,
      });
      return accepted
        ? Object.freeze({
            kind: "retry_scheduled",
            name: this.name,
            errorCode: classified.code,
          })
        : Object.freeze({ kind: "lease_lost", name: this.name });
    }
  }
}

export class ControlPlaneSweep {
  private readonly runner: PersistentSweepRunner;

  constructor(
    store: PersistentSweepStore,
    handler: SweepPageHandler,
    workerId: string,
    options?: PersistentSweepOptions,
  ) {
    this.runner = new PersistentSweepRunner(
      "control_plane_sweep",
      store,
      handler,
      workerId,
      options,
    );
  }

  runOnce(): Promise<PersistentSweepResult> {
    return this.runner.runOnce();
  }
}

export class NativeAuditSweep {
  private readonly runner: PersistentSweepRunner;

  constructor(
    store: PersistentSweepStore,
    handler: SweepPageHandler,
    workerId: string,
    options?: PersistentSweepOptions,
  ) {
    this.runner = new PersistentSweepRunner(
      "native_audit_sweep",
      store,
      handler,
      workerId,
      options,
    );
  }

  runOnce(): Promise<PersistentSweepResult> {
    return this.runner.runOnce();
  }
}

export class ProviderReconciliation {
  private readonly runner: PersistentSweepRunner;

  constructor(
    store: PersistentSweepStore,
    handler: SweepPageHandler,
    workerId: string,
    options?: PersistentSweepOptions,
  ) {
    this.runner = new PersistentSweepRunner(
      "provider_reconciliation",
      store,
      handler,
      workerId,
      options,
    );
  }

  runOnce(): Promise<PersistentSweepResult> {
    return this.runner.runOnce();
  }
}

export type QuotaLoopHandle = Readonly<{ stop(): void }>;

const DEFAULT_TICK_TIMEOUT_MS = 60_000;
/** 连续失败退避上限：不超过 liveness 新鲜窗口的一半，避免退避本身把环路判死。 */
const MAX_ERROR_BACKOFF_MS = 15_000;

const LOOP_AUDIT_ENABLED = process.env.LOOP_AUDIT === "1";

function loopAudit(event: string, details: Record<string, unknown>): void {
  if (!LOOP_AUDIT_ENABLED) return;
  console.info("[LOOP_AUDIT]", JSON.stringify({
    event,
    at: new Date().toISOString(),
    ...details,
  }));
}

/**
 * 连续失败后的下一次 tick 最早时间间隔：intervalMs × 2^(failures-1)，封顶
 * MAX_ERROR_BACKOFF_MS，并乘 0.75–1.25 抖动让多个环路错开。
 * 2026-12-03 事故：数据库事务冲突时 250ms 环路持续重试，放大了冲突。
 */
export function quotaLoopErrorBackoffMs(
  intervalMs: number,
  consecutiveFailures: number,
  random: number,
): number {
  if (consecutiveFailures <= 0) return 0;
  const cap = Math.max(intervalMs, MAX_ERROR_BACKOFF_MS);
  const exponent = Math.min(consecutiveFailures - 1, 20);
  const base = Math.min(cap, intervalMs * 2 ** exponent);
  const jitter = 0.75 + Math.min(1, Math.max(0, random)) * 0.5;
  return Math.round(Math.min(cap, base * jitter));
}

export function startQuotaLoop(input: Readonly<{
  /** 环路名：liveness 记账与 /health 暴露的稳定标识。 */
  name: string;
  /** 单轮任务；接收当前轮次的 AbortSignal，供支持取消的 I/O 在硬超时时主动退出。 */
  runOnce(signal: AbortSignal): Promise<unknown>;
  intervalMs: number;
  /** 首个 tick 的相位偏移；之后仍按 intervalMs 调度。 */
  startOffsetMs?: number;
  /** 首个 tick 额外延迟的随机上界（不含），只取样一次。 */
  startJitterMs?: number;
  /** 单次 runOnce 软看门狗超时：只告警记账，不提前放行下一轮以免重叠。 */
  tickTimeoutMs?: number;
  /** 单次 runOnce 硬取消超时（默认 tickTimeoutMs * 3；传 0 或 Infinity 关闭）。 */
  abortTimeoutMs?: number;
  setInterval?: (handler: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  setTimeout?: (handler: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  onError?: (error: unknown) => void;
  /** 硬取消触发回调（仍等待原轮次真正结束后才允许下一轮）。 */
  onAbort?: (error: Error) => void;
  /** runOnce 正常落地（含 idle）后回调：持久化成功心跳。 */
  onSuccess?: () => void;
  /** 轮次成功后的结果是否表示没有待处理事件。 */
  isIdle?: (result: unknown) => boolean;
  /** 仅对有明确 idle 结果的短周期环路启用 250→500→1000ms 退避。 */
  adaptiveIdleBackoff?: boolean;
  /** 每分钟汇总实际发起的 runOnce 次数，不包含被跳过的 tick。 */
  onQuerySummary?: (count: number) => void;
  /** 测试注入：时钟与随机源（启动抖动及错误退避用）。 */
  now?: () => number;
  random?: () => number;
}>): QuotaLoopHandle {
  registerWorkerLoop(input.name, input.intervalMs);
  const tickTimeoutMs = input.tickTimeoutMs ?? DEFAULT_TICK_TIMEOUT_MS;
  const abortTimeoutMs = input.abortTimeoutMs ?? tickTimeoutMs * 3;
  const now = input.now ?? Date.now;
  const random = input.random ?? Math.random;
  const setTimeoutFn = input.setTimeout ?? setTimeout;
  const clearTimeoutFn =
    input.clearTimeout
    ?? ((handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]));
  let stopped = false;
  let inflight = false;
  let consecutiveFailures = 0;
  let notBefore = 0;
  let clearActiveTickTimers: (() => void) | undefined;
  let idleStreak = 0;
  let queryCount = 0;
  let querySummaryStartedAt = now();
  let adaptiveTimer: unknown;

  const settle = (failed: boolean) => {
    if (!failed) {
      consecutiveFailures = 0;
      notBefore = 0;
      return;
    }
    consecutiveFailures += 1;
    notBefore = now() + quotaLoopErrorBackoffMs(input.intervalMs, consecutiveFailures, random());
  };

  const reportQuerySummaryIfDue = () => {
    const elapsed = now() - querySummaryStartedAt;
    if (elapsed < 60_000) return;
    input.onQuerySummary?.(queryCount);
    queryCount = 0;
    querySummaryStartedAt = now();
  };

  const runTick = () => {
    if (stopped) {
      loopAudit("tick-skipped-stopped", { loop: input.name, inflight });
      return;
    }
    // 严格防重入：上一 tick 真正落地前不启动下一轮，避免超时后重叠运行。
    if (inflight) {
      loopAudit("tick-skipped-inflight", { loop: input.name, inflight, notBefore });
      skipWorkerLoopTick(input.name);
      return;
    }
    // 连续失败退避期内不发新查询，避免在数据库争用时持续加压。
    if (now() < notBefore) {
      loopAudit("tick-skipped-backoff", { loop: input.name, inflight, now: now(), notBefore });
      skipWorkerLoopTick(input.name);
      return;
    }
    inflight = true;
    reportQuerySummaryIfDue();
    queryCount += 1;
    const seq = beginWorkerLoopTick(input.name);
    loopAudit("tick-begin", { loop: input.name, seq, inflight, consecutiveFailures, idleStreak, notBefore });
    const tickAbort = new AbortController();
    let settled = false;
    let watchdogTimer: unknown;
    let abortTimer: unknown;

    const clearTimers = () => {
      if (watchdogTimer !== undefined) {
        clearTimeoutFn(watchdogTimer);
        watchdogTimer = undefined;
      }
      if (abortTimer !== undefined) {
        clearTimeoutFn(abortTimer);
        abortTimer = undefined;
      }
    };
    clearActiveTickTimers = clearTimers;

    const scheduleWatchdog = () => {
      if (stopped || settled || !(tickTimeoutMs > 0 && Number.isFinite(tickTimeoutMs))) return;
      watchdogTimer = setTimeoutFn(() => {
        watchdogTimer = undefined;
        if (stopped || settled) return;
        const timeoutError = new Error("quota_loop_tick_timeout");
        loopAudit("watchdog-timeout", { loop: input.name, seq, inflight, settled });
        // 仅告警与标记失活，绝不提前清 inflight。
        markWorkerLoopTickTimeout(input.name, timeoutError, seq);
        input.onError?.(timeoutError);
        scheduleWatchdog();
      }, tickTimeoutMs);
    };
    scheduleWatchdog();

    if (abortTimeoutMs > 0 && Number.isFinite(abortTimeoutMs)) {
      abortTimer = setTimeoutFn(() => {
        abortTimer = undefined;
        if (stopped || settled) return;
        const abortError = new Error("quota_loop_tick_aborted");
        loopAudit("abort-timeout", { loop: input.name, seq, inflight, settled });
        tickAbort.abort(abortError);
        input.onAbort?.(abortError);
        input.onError?.(abortError);
      }, abortTimeoutMs);
    }

    let started: Promise<unknown>;
    loopAudit("call-start", { loop: input.name, seq, inflight });
    try {
      started = Promise.resolve(input.runOnce(tickAbort.signal));
    } catch (error) {
      started = Promise.reject(error);
    }

    void started
      .then(
        (result) => {
          settled = true;
          clearTimers();
          if (clearActiveTickTimers === clearTimers) clearActiveTickTimers = undefined;
          inflight = false;
          endWorkerLoopTick(input.name, undefined, seq);
          settle(false);
          if (input.adaptiveIdleBackoff) {
            if (input.isIdle?.(result) ?? isDefaultIdleResult(result)) idleStreak += 1;
            else idleStreak = 0;
          }
          loopAudit("call-end-success", { loop: input.name, seq, inflight, settled, consecutiveFailures, idleStreak, notBefore });
          if (!stopped) input.onSuccess?.();
          if (!stopped && input.adaptiveIdleBackoff) scheduleAdaptiveTick();
        },
        (error) => {
          settled = true;
          clearTimers();
          if (clearActiveTickTimers === clearTimers) clearActiveTickTimers = undefined;
          inflight = false;
          endWorkerLoopTick(input.name, error, seq);
          settle(true);
          idleStreak = 0;
          loopAudit("call-end-error", { loop: input.name, seq, inflight, settled, error: error instanceof Error ? { name: error.name, message: error.message } : String(error), consecutiveFailures, notBefore });
          if (!stopped) input.onError?.(error);
          if (!stopped && input.adaptiveIdleBackoff) scheduleAdaptiveTick();
        },
      );
  };

  const scheduleAdaptiveTick = () => {
    if (stopped) return;
    const idleDelay = Math.min(
      1_000,
      input.intervalMs * 2 ** Math.min(idleStreak, 2),
    );
    const errorDelay = now() < notBefore ? notBefore - now() : 0;
    const delay = Math.max(input.intervalMs, idleDelay, errorDelay);
    loopAudit("adaptive-timer-scheduled", { loop: input.name, delay, idleDelay, errorDelay, idleStreak, inflight, notBefore });
    adaptiveTimer = setTimeoutFn(() => {
      adaptiveTimer = undefined;
      loopAudit("adaptive-timer-fired", { loop: input.name, inflight, notBefore });
      runTick();
    }, delay);
  };
  const setIntervalFn =
    input.setInterval ?? ((handler, milliseconds) => setInterval(handler, milliseconds));
  const clearIntervalFn =
    input.clearInterval
    ?? ((handle) => clearInterval(handle as Parameters<typeof clearInterval>[0]));
  let cancelScheduledTick: () => void;
  const start = () => {
    if (input.adaptiveIdleBackoff) {
      cancelScheduledTick = () => {
        if (adaptiveTimer !== undefined) clearTimeoutFn(adaptiveTimer);
      };
      runTick();
      return;
    }
    const timer = setIntervalFn(runTick, input.intervalMs);
    cancelScheduledTick = () => clearIntervalFn(timer);
    runTick();
  };
  const startJitterMs = input.startJitterMs ?? 0;
  const startDelayMs = (input.startOffsetMs ?? 0)
    + (startJitterMs > 0 ? Math.floor(random() * startJitterMs) : 0);
  if (startDelayMs > 0) {
    const timer = setTimeoutFn(start, startDelayMs);
    cancelScheduledTick = () => clearTimeoutFn(timer);
  } else {
    start();
  }
  return Object.freeze({
    stop: () => {
      loopAudit("stop", { loop: input.name, inflight, adaptiveTimerPending: adaptiveTimer !== undefined, notBefore });
      stopped = true;
      cancelScheduledTick();
      if (adaptiveTimer !== undefined) clearTimeoutFn(adaptiveTimer);
      clearActiveTickTimers?.();
      clearActiveTickTimers = undefined;
    },
  });
}

function isDefaultIdleResult(result: unknown): boolean {
  return result === "idle"
    || (typeof result === "object" && result !== null && "kind" in result && result.kind === "idle");
}
