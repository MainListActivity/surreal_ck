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
  wait?: (ms: number) => Promise<void>;
}) {
  const pollMs = options.pollMs ?? 2_000;
  const maxPollMs = 30_000;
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
    if (!sweep && Date.now() >= nextSweep) {
      nextSweep = Date.now() + 60_000;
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
    } catch {
      if (!options.abortStage.aborted) {
        // 连续失败（如备份围栏/控制面 outage）：首次错误保持快轮询以捕捉瞬时抖动，
        // 其后按 idle 同样节奏退避；错误日志 60 秒窗口合并，避免每秒刷屏淹没真实告警。
        const now = Date.now();
        if (lastErrorLogAt === 0 || now - lastErrorLogAt >= 60_000) {
          lastErrorLogAt = now;
          options.onStageError();
        }
        if (lastErrored) {
          delayMs = idleMs;
          idleMs = Math.min(maxPollMs, idleMs * 2);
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
