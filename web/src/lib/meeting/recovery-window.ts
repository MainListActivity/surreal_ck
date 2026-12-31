// 一个控制器共用一段恢复预算。其他成员断开、换席和重复失败都不能延长它。
export class RecoveryWindow {
  #start = -Infinity;
  #interruptions = new Map<string, number>();
  #absent = new Map<string, number>();

  interrupt(member: string, now: number): boolean {
    if (this.#interruptions.has(member)) return false;
    this.#interruptions.set(member, now);
    if (now - this.#start < 90_000) return false;
    this.#start = now;
    return true;
  }

  connected(member: string) {
    this.#absent.delete(member);
    this.#interruptions.delete(member);
  }

  missing(member: string, expired: boolean, now: number) {
    if (expired) this.interrupt(member, now);
    else this.#interruptions.delete(member);
    // 过期后立即减人数，仅保留重连提示，覆盖 40 秒断网及媒体恢复时间。
    const until = Math.min(now + 20_000, (this.#interruptions.get(member) ?? now) + 50_000);
    this.#absent.set(member, expired ? Math.max(now, until) : now);
  }

  present(member: string) {
    this.#absent.delete(member);
  }

  notices(now: number) {
    const rows: { member: string; reconnecting: boolean }[] = [];
    for (const [member, until] of this.#absent) {
      if (now >= until) this.#interruptions.delete(member);
      if (now >= until + 12_000) this.#absent.delete(member);
      else rows.push({ member, reconnecting: now < until });
    }
    return rows;
  }

  interval(now: number): number | undefined {
    if (!this.#interruptions.size) return undefined;
    const elapsed = now - this.#start;
    if (elapsed < 50_000) return 1250;
    if (elapsed < 60_000) return 2500;
    if (elapsed < 70_000) return 5000;
    return 10_000;
  }
}
