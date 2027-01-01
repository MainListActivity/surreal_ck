import { backupActive } from "./backup-activity";
// 和模板并发门一样，生产只有一个正式 origin 在补池。前台不等在途 DDL，
// 后台在下一笔事务前让行；将排队、认领、失败和续跑都计入前台请求。
export class RefillPriority {
  constructor(
    private readonly paused: () => boolean = () => false,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  private resumeAt = 0;

  // 交接期间没有请求持有计数。重叠的等待窗口取最晚截止时间，不累加。
  deferFor(ms: number) {
    this.resumeAt = Math.max(this.resumeAt, this.clock() + ms);
  }

  private get foregroundBusy() { return this.foreground > 0 || this.clock() < this.resumeAt; }

  private foreground = 0;

  enter() {
    this.foreground++;
    let released = false;
    return () => {
      if (!released) this.foreground--;
      released = true;
    };
  }

  get busy() { return this.foregroundBusy || this.paused(); }

  async wait(
    signal: AbortSignal | undefined,
    renew: () => Promise<void>,
    interval = 500,
    maxForegroundPauseMs = REFILL_FOREGROUND_PAUSE_MAX_MS,
  ) {
    const started = performance.now();
    let last = started;
    while (this.busy) {
      signal?.throwIfAborted();
      // 正式备份期间不能强行开始下一笔补池。备份结束后，若前台持续繁忙，
      // 也不能无限饿死后台，达到上限就让出一个事务边界继续补池。
      if (!this.paused() && this.foregroundBusy && performance.now() - started >= maxForegroundPauseMs) {
        console.warn("[reserve] foreground pause cap reached", {
          pausedMs: Math.round(performance.now() - started),
          maxForegroundPauseMs,
        });
        break;
      }
      await Bun.sleep(interval);
      if (performance.now() - last >= 60_000) {
        await renew();
        last = performance.now();
      }
    }
    signal?.throwIfAborted();
    return Math.round(performance.now() - started);
  }
}

/** 前台请求连续占用时，后台补池最多等待五分钟。 */
export const REFILL_FOREGROUND_PAUSE_MAX_MS = 5 * 60_000;

export const refillPriority = new RefillPriority(backupActive);
