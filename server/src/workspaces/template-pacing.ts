// 从生产常态 142 条约 15 秒、导出期间约 36 秒冷启动。每次开通独立学习，
// 快速响应变慢，变快时逐批放宽。保留事务和索引提交的固定开销。
export class TemplatePacing {
  private unitMs: number;
  constructor(backup: boolean) {
    this.unitMs = backup ? 260 : 110;
  }

  observe(ddl: number, elapsedMs: number) {
    if (ddl < 4 || elapsedMs <= 0) return;
    const sample = elapsedMs / ddl;
    this.unitMs = Math.max(sample, this.unitMs * 0.7 + sample * 0.3);
  }

  estimate(ddl: number) {
    return Math.ceil(500 + ddl * this.unitMs);
  }

  budget(backup: boolean) {
    return Math.max(1, Math.min(200, Math.floor(9500 / Math.max(this.unitMs, backup ? 260 : 0))));
  }
}

// 两个半批保持各自的右边界。重新估速后可以再拆，不可与下一批合并。
export function bisectBatch(start: number, end: number, boundaries: Set<number>) {
  if (end - start < 2) return false;
  boundaries.add(start + Math.floor((end - start) / 2));
  boundaries.add(end);
  return true;
}
