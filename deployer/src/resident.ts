type RunStage = (signal: AbortSignal) => Promise<boolean>;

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
}) {
  let nextSweep = 0;
  let sweep: Promise<unknown> | undefined;
  const wait = (ms: number) => new Promise<void>(resolve => {
    if (options.stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      options.stop.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    options.stop.addEventListener("abort", done, { once: true });
  });
  while (!options.stop.aborted) {
    if (!sweep && Date.now() >= nextSweep) {
      nextSweep = Date.now() + 60_000;
      sweep = options.sweep(options.stop).catch(options.onSweepError).finally(() => { sweep = undefined; });
    }
    try {
      if (await options.runStage(options.abortStage)) continue;
    } catch {
      if (!options.abortStage.aborted) options.onStageError();
    }
    await wait(options.pollMs ?? 2_000);
  }
  await sweep;
}
