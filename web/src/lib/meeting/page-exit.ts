export { releaseSeat } from "./exit-request";
import workerUrl from "./exit-worker.ts?worker&url";
import { closeMeetingPage, releaseSeat, PAGE_QUERY, pageBindings, type ExitRequest } from "./exit-request";

const RELOAD = "ck.meeting-refresh";
type Seat = { page: string; namespace: string; code: string; join: string; attempt: number; at: number };

type Query = (sql: string, bindings: Record<string, unknown>) => Promise<unknown>;
export function createPageExit(query?: Query) {
  let owner: { join: string; page: string; bound: boolean } | undefined;
  let registration: ServiceWorkerRegistration | undefined;
  return {
    async bind(request: ExitRequest, page: string, resume?: Seat) {
      if (owner?.join === request.join) return;
      const current = { join: request.join, page, bound: false };
      owner = current;
      const previous = resume?.join === request.join ? resume.page : "";
      // 入会时预热 HTTPS 连接和跨域预检。迟到的响应只能修改本代对象。
      current.bound = await releaseSeat(request, page, "bind", previous)
        .catch(() => releaseSeat(request, page, "bind", previous)).catch(() => false);
    },
    async leave(request: ExitRequest) {
      const page = owner?.join === request.join ? owner.page : undefined;
      return releaseSeat(request, page).catch(() => {
        if (page && query) return query(PAGE_QUERY, pageBindings(request, page, "leave"));
        throw new Error();
      });
    },
    async prepare() {
      if (!navigator.serviceWorker) return;
      const scope = new URL("meeting-exit/", new URL(workerUrl, location.href)).href;
      registration = await navigator.serviceWorker.register(workerUrl, { scope });
    },
    defer(request: ExitRequest, namespace: string, code: string, attempt: number): boolean {
      const worker = registration?.active;
      // 不能安全撤销时只保留租约兜底，不能把刷新降级为直接离会。
      if (!owner?.bound || owner.join !== request.join || !worker ||
          worker.scriptURL !== new URL(workerUrl, location.href).href) return true;
      const page = owner.page;
      const key = crypto.randomUUID();
      try {
        const seat: Seat = { page, namespace, code, attempt, join: request.join, at: Date.now() };
        sessionStorage.setItem(RELOAD, JSON.stringify({ ...seat, key, scope: registration?.scope }));
        worker.postMessage({ key, request, page });
      } catch { return true; }
      // 最后一个窗口可能马上退出。两条通路发送同一幂等意向，不依赖后台计时器。
      void query?.(PAGE_QUERY, pageBindings(request, page, "close")).catch(() => {});
      const direct = () => releaseSeat(request, page, "close");
      if (location.origin === "https://l.maplayer.top" && new URL(request.endpoint).hostname === "data.maplayer.top") {
        void closeMeetingPage(request, page).catch(direct).catch(() => {});
      } else {
        void direct().catch(() => {});
      }
      return true;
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
