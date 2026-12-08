export type TranscriptionQuotaMetrics = {
  recordLookup(hit: boolean): void;
  recordCheck(durationMs: number): void;
};

const intervalMs = 60_000;
const bucketUpperMs = [0.25, 0.5, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 80, 100, 160, 320, 640, Infinity];
type Sample = {
  checks: number;
  lookups: number;
  cacheHits: number;
  p50MsUpper: number | null;
  p95MsUpper: number | null;
  maxMs: number;
};

function scheduleMinute(flush: () => void) {
  setTimeout(flush, intervalMs).unref();
}

/** 活动时按分钟聚合。日志只记录计数和耗时。 */
export function createTranscriptionQuotaMetrics(
  report: (sample: Sample) => void = sample => console.info(`[meeting-transcript-quota] ${JSON.stringify(sample)}`),
  schedule = scheduleMinute,
): TranscriptionQuotaMetrics {
  let pending = false;
  let lookups = 0;
  let cacheHits = 0;
  let checks = 0;
  let maxMs = 0;
  const histogram = new Float64Array(bucketUpperMs.length);

  function upper(percentile: number) {
    if (!checks) return null;
    const target = Math.ceil(checks * percentile);
    let count = 0;
    for (const [index, n] of histogram.entries()) {
      count += n;
      if (count >= target) return Math.min(maxMs, bucketUpperMs[index]!);
    }
    return maxMs;
  }

  function requestFlush() {
    if (pending) return;
    pending = true;
    schedule(() => {
      const sample = { checks, lookups, cacheHits, p50MsUpper: upper(0.5), p95MsUpper: upper(0.95), maxMs };
      pending = false;
      checks = lookups = cacheHits = maxMs = 0;
      histogram.fill(0);
      report(sample);
    });
  }

  return {
    recordLookup(hit) {
      lookups += 1;
      if (hit) cacheHits += 1;
      requestFlush();
    },
    recordCheck(durationMs) {
      checks += 1;
      maxMs = Math.max(maxMs, durationMs);
      const index = bucketUpperMs.findIndex(upperMs => durationMs <= upperMs);
      histogram[index]! += 1;
      requestFlush();
    },
  };
}
