export { releaseSeat } from "./exit-request";
import workerUrl from "./exit-worker.ts?worker&url";
import type { ExitRequest } from "./exit-request";

const RELOAD = "ck.meeting-refresh";
type Seat = { namespace: string; code: string; join: string; attempt: number; at: number };

export function createPageExit() {
  let registration: ServiceWorkerRegistration | undefined;
  return {
    async prepare() {
      if (!navigator.serviceWorker) return;
      const scope = new URL("meeting-exit/", new URL(workerUrl, location.href)).href;
      registration = await navigator.serviceWorker.register(workerUrl, { scope });
    },
    defer(request: ExitRequest, namespace: string, code: string, attempt: number): boolean {
      const worker = registration?.active;
      if (!worker || worker.scriptURL !== new URL(workerUrl, location.href).href) return false;
      const key = crypto.randomUUID();
      try {
        const seat: Seat = { namespace, code, attempt, join: request.join, at: Date.now() };
        sessionStorage.setItem(RELOAD, JSON.stringify({ ...seat, key, scope: registration?.scope }));
        worker.postMessage({ key, request });
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function refreshedSeat(namespace: string | null, code: string): Seat | undefined {
  try {
    if (!namespace || (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)?.type !== "reload") return;
    const seat: Seat | null = JSON.parse(sessionStorage.getItem(RELOAD) ?? "null");
    if (!seat || seat.namespace !== namespace || seat.code !== code || Date.now() - seat.at > 45_000 ||
        !/^[0-9a-f]{64}$/.test(seat.join) || !Number.isSafeInteger(seat.attempt) || seat.attempt < 0) return;
    return seat;
  } catch { return; }
}
