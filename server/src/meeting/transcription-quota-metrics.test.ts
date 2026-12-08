import { expect, test } from "bun:test";
import { createTranscriptionQuotaMetrics } from "./transcription-quota-metrics";

test("转录额度指标按窗口汇总命中和检查延迟，下一窗口重新计数", () => {
  const samples: unknown[] = [];
  const flushes: (() => void)[] = [];
  const metrics = createTranscriptionQuotaMetrics(sample => samples.push(sample), flush => flushes.push(flush));
  for (const ms of [0.1, 0.9, 7, 29, 90, 210]) metrics.recordCheck(ms);
  metrics.recordLookup(false);
  metrics.recordLookup(true);
  expect(flushes).toHaveLength(1);
  expect(samples).toHaveLength(0);
  flushes.shift()!();
  expect(samples).toEqual([{ checks: 6, lookups: 2, cacheHits: 1, p50MsUpper: 8, p95MsUpper: 210, maxMs: 210 }]);

  metrics.recordLookup(false);
  flushes.shift()!();
  expect(samples[1]).toEqual({ checks: 0, lookups: 1, cacheHits: 0, p50MsUpper: null, p95MsUpper: null, maxMs: 0 });
});
