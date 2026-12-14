import { NativeQuotaStartupGateError } from "./native-quota/startup-gate";

/**
 * 启动期 db 就绪等待：db 不可达时按有上限的指数退避重试（无总时长上限），
 * db 可达但能力不兼容时必须硬失败退出，不被退避吞掉。
 *
 * 两类失败的区分点：
 * - 不可达（退避）：网络层失败（fetch 抛出、连接拒绝/超时）、db 仍在自身
 *   启动 warmup（readiness 非 200、capability 5xx）、根连接在探测通过后
 *   仍不可达、能力文档非 JSON（端口后面是什么尚不确定，不构成不兼容证据）；
 * - 不兼容（硬失败）：capability 文档校验失败（版本/契约/配额不匹配）、
 *   capability 端点 404（二进制不含该路由，即错的 db 版本）、根连接存活
 *   而 quota INFO 握手校验失败（ledger/format_version 等结构性不符）。
 */

export type StartupDbFailureClass = "unreachable" | "incompatible";

export class StartupDbIncompatibleError extends Error {
  constructor(readonly stage: string, readonly detail: string, options?: ErrorOptions) {
    super(`startup db incompatible at ${stage}: ${detail}`, options);
    this.name = "StartupDbIncompatibleError";
  }
}

/**
 * 退避序列：1s 起步、乘 2、封顶 15s，不设总时长上限（db 长停机时 origin
 * 必须在原地等待而不是崩溃循环）。jitter ±20% 避免多实例同步重试。
 */
export function startupDbWaitDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(1000 * 2 ** Math.max(0, attempt - 1), 15_000);
  const jitter = 1 + (random() * 2 - 1) * 0.2;
  return Math.round(base * jitter);
}

/** capability/readiness 探测失败的分类。incompatible 误判为 unreachable 会让错误版本永远静默等待，宁可严格。 */
export function classifyStartupProbeFailure(cause: unknown): StartupDbFailureClass {
  if (!(cause instanceof NativeQuotaStartupGateError)) {
    // gate 只抛 NativeQuotaStartupGateError；非 gate 错误是实现缺陷或意外，
    // 不是「db 不可达」的证据——硬失败，不能被退避吞掉。
    return "incompatible";
  }
  const code = cause.diagnosticCode;
  if (code === "request_failed") {
    // HTTP 非 200：capability 404 说明二进制没有该端点（错的版本），其余按 warmup 退避。
    const httpStatus = cause.diagnostics
      .map((line) => /returned HTTP (\d{3})/.exec(line)?.[1])
      .find((status) => status !== undefined);
    if (httpStatus === "404" && cause.stage === "capability") {
      return "incompatible";
    }
    return "unreachable";
  }
  if (code === "invalid_document") {
    return "unreachable";
  }
  if (code === "invalid_info") {
    // quota INFO 握手失败：调用方必须先实测根连接——连接活着才是真的不兼容。
    return "incompatible";
  }
  // 契约校验类（版本、能力串、配额语义不符）。
  return "incompatible";
}

export type StartupDbWaitDeps = {
  /** capability + readiness HTTP 探测；不兼容版本抛 NativeQuotaStartupGateError。 */
  probe: () => Promise<unknown>;
  /** 根连接初始化（幂等：内部单飞，重复调用安全）。 */
  initRoot: () => Promise<unknown>;
  /** 根连接实测（半开探测）。 */
  checkRoot: (timeoutMs?: number) => Promise<boolean>;
  /** quota INFO 握手校验。 */
  verify: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: (line: { attempt: number; delayMs: number; reason: string }) => void;
  /** 单次 checkRoot 的预算。 */
  checkTimeoutMs?: number;
  /**
   * 首次确认需要等待（attempt 1 不可达）后、第一次退避前调用，恰好一次。
   * 用途：调用方此时再启动提前监听——首轮即就绪的正常路径完全不触发，
   * 监听点保持原有时序（boot 完成后），发布激活语义零变化。
   */
  beforeFirstRetry?: () => void;
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 等待 db 就绪并完成启动期握手。返回即代表：HTTP 能力探测通过、根连接实测存活、
 * quota INFO 握手校验通过。不兼容时抛 StartupDbIncompatibleError（或原始 gate error
 * 已是不兼容证据时原样抛出），调用方必须让进程硬失败退出。
 */
export async function waitForStartupDb(deps: StartupDbWaitDeps): Promise<void> {
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const checkTimeoutMs = deps.checkTimeoutMs ?? 3_000;
  const log = deps.log ?? ((line) => console.warn("[server] db not ready; waiting", line));

  let enteredWait = false;
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await attemptOnce(deps, checkTimeoutMs);
    if (outcome === "ready") return;
    if (outcome.failureClass === "incompatible") {
      throw outcome.error;
    }
    if (!enteredWait) {
      enteredWait = true;
      deps.beforeFirstRetry?.();
    }
    const delayMs = startupDbWaitDelayMs(attempt, random);
    log({ attempt, delayMs, reason: outcome.reason });
    await sleep(delayMs);
  }
}

type AttemptOutcome =
  | "ready"
  | { failureClass: StartupDbFailureClass; error: unknown; reason: string };

async function attemptOnce(deps: StartupDbWaitDeps, checkTimeoutMs: number): Promise<AttemptOutcome> {
  try {
    await deps.probe();
  } catch (cause) {
    return {
      failureClass: classifyStartupProbeFailure(cause),
      error: cause,
      reason: cause instanceof Error ? cause.message : String(cause),
    };
  }

  // 能力探测已过：db HTTP 可达且版本兼容。根连接走 ws，独立实测一次——
  // 探测通过的瞬间 db 又宕掉的竞态由这里兜住，归 unreachable 继续等。
  await deps.initRoot();
  const alive = await deps.checkRoot(checkTimeoutMs);
  if (!alive) {
    return {
      failureClass: "unreachable",
      error: new Error("root connection unavailable after successful probe"),
      reason: "root connection unavailable after successful probe",
    };
  }

  try {
    await deps.verify();
    return "ready";
  } catch (cause) {
    // 连接存活前提下的握手失败是结构性不兼容；连接同时死掉则仍按不可达退避。
    const stillAlive = await deps.checkRoot(Math.min(checkTimeoutMs, 2_000));
    if (!stillAlive) {
      return {
        failureClass: "unreachable",
        error: cause,
        reason: "root connection lost during handshake",
      };
    }
    return {
      failureClass: "incompatible",
      error: cause,
      reason: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
