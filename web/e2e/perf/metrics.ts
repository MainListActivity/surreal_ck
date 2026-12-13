export const fields = ["lcp", "tbt", "js", "requests", "ready"] as const;
export type Sample = Record<typeof fields[number], number>;

export function blocking(tasks: { startTime: number; duration: number }[], fcp: number, end: number) {
  return Math.round(tasks.reduce((sum, t) => sum + Math.max(0,
    Math.min(end, t.startTime + t.duration) - Math.max(t.startTime, fcp) - 50), 0));
}

// Only fixed field names and bounded numbers cross the artifact boundary.
export function summarize(samples: Sample[], attempts: number) {
  if (samples.length < 7 || attempts < samples.length || !Number.isSafeInteger(attempts)) throw Error("coverage");
  return {
    attempts,
    ...Object.fromEntries(fields.map(key => {
      const raw = samples.map(s => s[key]);
      if (raw.some(x => !Number.isSafeInteger(x) || x < (key === "tbt" ? 0 : 1) || x > 1e9)) throw Error("metric");
      const sorted = [...raw].sort((a, b) => a - b);
      const mid = Math.floor(raw.length / 2);
      const median = (sorted[mid]! + sorted[Math.floor((raw.length - 1) / 2)]!) / 2;
      return [key, { raw, median, p75: sorted[Math.ceil(raw.length * 0.75) - 1] }];
    })),
  };
}
