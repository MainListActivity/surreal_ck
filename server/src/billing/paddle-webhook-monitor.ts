type FailureKind = "signature" | "processing";

const FAILURE_THRESHOLD = 5;

export function createPaddleWebhookMonitor(
  now = Date.now,
  alert = (details: { kind: FailureKind; minute: string; count: number; consecutive: number }) =>
    console.error("[paddle-webhook] 连续失败告警", details),
) {
  let minute = -1;
  let counts = { signature: 0, processing: 0 };
  let streaks = { signature: 0, processing: 0 };
  let lastAlert = { signature: -1, processing: -1 };

  return (kind: FailureKind | "success") => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) {
      for (const key of ["signature", "processing"] as const) {
        if (current !== minute + 1 || counts[key] === 0) streaks[key] = 0;
      }
      minute = current;
      counts = { signature: 0, processing: 0 };
    }
    if (kind === "success") {
      streaks = { signature: 0, processing: 0 };
      return;
    }
    counts[kind]++;
    const consecutive = ++streaks[kind];
    if (consecutive === FAILURE_THRESHOLD + 1 && lastAlert[kind] !== minute) {
      lastAlert[kind] = minute;
      alert({ kind, minute: new Date(minute * 60_000).toISOString(), count: counts[kind], consecutive });
    }
  };
}
