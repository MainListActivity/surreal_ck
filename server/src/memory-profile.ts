import { heapStats, memoryUsage as jscMemoryUsage } from "bun:jsc";
import { env } from "./env";

export type MemoryProfileSample = {
  phase: string;
  at: string;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  arrayBufferBytes: number;
  jscHeapSizeBytes: number;
  jscHeapCapacityBytes: number;
  jscExtraMemoryBytes: number;
  jscObjectCount: number;
  jscProtectedObjectCount: number;
  jscCurrentBytes: number;
  jscPeakBytes: number;
  objectTypeCounts?: Record<string, number>;
};

export function memoryProfileEnabled(): boolean {
  return env.STARTUP_MEMORY_PROFILE === "1";
}

export function captureMemoryProfile(phase: string, detail = false): MemoryProfileSample {
  const processMemory = process.memoryUsage();
  const heap = heapStats();
  const jscMemory = jscMemoryUsage();
  return {
    phase,
    at: new Date().toISOString(),
    rssBytes: processMemory.rss,
    heapUsedBytes: processMemory.heapUsed,
    heapTotalBytes: processMemory.heapTotal,
    externalBytes: processMemory.external,
    arrayBufferBytes: processMemory.arrayBuffers,
    jscHeapSizeBytes: heap.heapSize,
    jscHeapCapacityBytes: heap.heapCapacity,
    jscExtraMemoryBytes: heap.extraMemorySize,
    jscObjectCount: heap.objectCount,
    jscProtectedObjectCount: heap.protectedObjectCount,
    jscCurrentBytes: jscMemory.current,
    jscPeakBytes: jscMemory.peak,
    ...(detail ? { objectTypeCounts: heap.objectTypeCounts } : {}),
  };
}

export function logMemoryProfile(phase: string, detail = false): void {
  if (!memoryProfileEnabled()) return;
  console.info(`[memory-profile] ${JSON.stringify(captureMemoryProfile(phase, detail))}`);
}
