const dayMs = 86_400_000;
export type TrialReminderBand = 1 | 3 | 7;

export function trialReminderBand(remainingMs: number): TrialReminderBand | null {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > 7 * dayMs) return null;
  return remainingMs <= dayMs ? 1 : remainingMs <= 3 * dayMs ? 3 : 7;
}

/** Use only durations from the origin; the browser calendar is not a trial clock. */
export function nextTrialCheck(remainingMs: number): number {
  const band = trialReminderBand(remainingMs);
  const nextBoundary = band === 7 ? 3 * dayMs : band === 3 ? dayMs : band === 1 ? 0 : 7 * dayMs;
  return Math.max(100, Math.min(300_000, remainingMs - nextBoundary));
}

export function trialReminderKey(subject: string, database: string) {
  return "sck-trial-reminder:v1:" + JSON.stringify([subject, database]);
}

type Dismissal = { endsAt: string; band: TrialReminderBand };
type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;
const fallback = new Map<string, Dismissal>();

function readDismissal(storage: Storage | undefined, key: string, endsAt: string): TrialReminderBand | undefined {
  const remembered = fallback.get(key);
  let prior = remembered?.endsAt === endsAt ? remembered.band : undefined;
  try {
    const raw = storage?.getItem(key);
    if (raw) {
      const value = JSON.parse(raw) as Partial<Dismissal> | null;
      if (value?.endsAt === endsAt && (value.band === 1 || value.band === 3 || value.band === 7)) {
        if (prior === undefined || value.band < prior) prior = value.band;
      }
    }
  } catch { /* Private browsers can disable local storage. */ }
  return prior;
}

export function trialReminderDismissed(storage: Storage | undefined, key: string, endsAt: string, band: TrialReminderBand): boolean {
  const prior = readDismissal(storage, key, endsAt);
  return prior !== undefined && prior <= band;
}

export function dismissTrialReminder(storage: Storage | undefined, key: string, endsAt: string, band: TrialReminderBand): void {
  const prior = readDismissal(storage, key, endsAt);
  const next: Dismissal = { endsAt, band: prior !== undefined && prior < band ? prior : band };
  if (fallback.size >= 64 && !fallback.has(key)) fallback.delete(fallback.keys().next().value!);
  fallback.set(key, next);
  try { storage?.setItem(key, JSON.stringify(next)); } catch { /* dismissal still holds this page */ }
}
