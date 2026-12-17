// 标准租约 120 秒。预留 40 秒供网络重试和后台定时器迟到，短租约避免立即循环。
export function leaseDelay(expiresAt: number, now: number, failed = false): number {
  const remaining = expiresAt - now;
  if (failed) return Math.max(0, Math.min(5_000, remaining));
  return Math.max(1_000, Math.min(80_000, Math.max(remaining - 40_000, remaining / 2)));
}
