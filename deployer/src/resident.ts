type RunStage = (signal: AbortSignal, onClaimed: () => void) => Promise<boolean>;

export function uploadRateLimit(now: () => number = Date.now) {
  let window = 0;
  let total = 0;
  const perAddress = new Map<string, number>();
  return (request: Request) => {
    const current = Math.floor(now() / 60_000);
    if (current !== window) {
      window = current;
      total = 0;
      perAddress.clear();
    }
    const address = request.headers.get("X-Delivery-Client-IP") ?? "";
    const count = perAddress.get(address) ?? 0;
    if (count >= 60 || total >= 600) return false;
    perAddress.set(address, count + 1);
    total++;
    return true;
  };
}

export async function runDeliveryLoop(options: {
  runStage: RunStage;
  sweep: (signal: AbortSignal) => Promise<unknown>;
  stop: AbortSignal;
  abortStage: AbortSignal;
  onStageError: () => void;
  onSweepError: () => void;
  pollMs?: number;
  /** 空闲轮询上限。交付订单极少而进程常驻，上限必须压低控制面轮询基线。 */
  maxPollMs?: number;
  /** 本地清理与低频后台任务间隔；只有存在未清理凭证或到期续费时才会产生控制面请求。 */
  sweepMs?: number;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}) {
  const pollMs = options.pollMs ?? 2_000;
  const maxPollMs = options.maxPollMs ?? 120_000;
  const sweepMs = options.sweepMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;
  let idleMs = pollMs;
  let nextSweep = 0;
  let sweep: Promise<unknown> | undefined;
  const wait = options.wait ?? ((ms: number) => new Promise<void>(resolve => {
    if (options.stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      options.stop.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    options.stop.addEventListener("abort", done, { once: true });
  }));
  let lastErrored = false;
  let lastErrorLogAt = 0;
  while (!options.stop.aborted) {
    if (!sweep && now() >= nextSweep) {
      nextSweep = now() + sweepMs;
      sweep = options.sweep(options.stop).catch(options.onSweepError).finally(() => { sweep = undefined; });
    }
    let claimed = false;
    let delayMs = pollMs;
    try {
      const advanced = await options.runStage(options.abortStage, () => {
        claimed = true;
        idleMs = pollMs;
      });
      lastErrored = false;
      lastErrorLogAt = 0;
      if (advanced) {
        idleMs = pollMs;
        continue;
      }
      if (!claimed) {
        delayMs = idleMs;
        idleMs = Math.min(maxPollMs, idleMs * 2);
      }
    } catch (error) {
      if (!options.abortStage.aborted) {
        // 连续失败（如备份围栏/控制面 outage）：首次错误保持快轮询以捕捉瞬时抖动，
        // 其后按 idle 同样节奏退避；错误日志 60 秒窗口合并，避免每秒刷屏淹没真实告警。
        const erroredAt = now();
        if (lastErrorLogAt === 0 || erroredAt - lastErrorLogAt >= 60_000) {
          lastErrorLogAt = erroredAt;
          options.onStageError();
        }
        if (lastErrored) {
          delayMs = idleMs;
          idleMs = Math.min(maxPollMs, idleMs * 2);
        }
        const retryAfterMs = error && typeof error === "object" && "retryAfterMs" in error
          && typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)
          ? error.retryAfterMs : undefined;
        if (retryAfterMs !== undefined) {
          delayMs = Math.max(delayMs, retryAfterMs);
          idleMs = Math.max(idleMs, retryAfterMs);
        }
        lastErrored = true;
      }
    }
    const min = Math.max(pollMs, delayMs * 0.8);
    const max = Math.min(maxPollMs, delayMs * 1.2);
    await wait(min + Math.random() * (max - min));
  }
  await sweep;
}
