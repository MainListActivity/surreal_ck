import type { RumRouteTemplate } from "@surreal-ck/shared/rum-constants";

export let entry: RumRouteTemplate | undefined;
export function rememberEntry(path: RumRouteTemplate) {
  if (document.hidden || (path === "/w/:slug/:page" && !location.pathname.endsWith("/home"))) return;
  entry = path;
  document.addEventListener("visibilitychange", () => { entry = undefined; }, { once: true });
}

// Keep the exact request start even when the callback UI chunk arrives later.
let elapsed: number | undefined;
let report: ((ms: number) => void) | undefined;

export function tokenStart() {
  elapsed ??= performance.now();
  report?.(elapsed);
}

export function onTokenStart(handler: (ms: number) => void) {
  report = handler;
  if (elapsed !== undefined) handler(elapsed);
}
