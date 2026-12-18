import { RUM_DEFAULT_SAMPLE_RATE, RUM_PATH, type RumRouteTemplate } from "@surreal-ck/shared/rum-constants";
import type { StartupMetric } from "@surreal-ck/shared/rum";

import { entry, onTokenStart } from "./startup-clock";

let enabled = false;
let callback = false;
let home = false;
let start: number | undefined;
let release = "";
const sent = new Set<StartupMetric>();

// Each observation belongs to one foreground document. No identity, URLs or storage.
function beginStartup(path: RumRouteTemplate, build?: string) {
  if (!build || !/^[a-f0-9]{40}$/.test(build) || window.top !== window || document.hidden) return;
  if (navigator.doNotTrack === "1" || navigator.doNotTrack === "yes"
    || (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl) return;
  if (Math.random() >= RUM_DEFAULT_SAMPLE_RATE && !/SckSynth\/\d/.test(navigator.userAgent)) return;
  release = build;
  callback = path === "/auth/callback";
  home = callback || path === "/app" || path === "/w/:slug" || path === "/w/:slug/:page";
  if (path.startsWith("/w/:slug/wb/")) start = 0;
  enabled = true;
}

function emit(metric: StartupMetric, path: RumRouteTemplate, from = 0, end = performance.now()) {
  if (!entry || !enabled || document.hidden || sent.has(metric)) return;
  const value = Math.round(end - from);
  if (value < 0 || value > 600000) return;
  sent.add(metric);
  // Defer network work until after the user request/paint.
  setTimeout(() => {
    void fetch(RUM_PATH, {
      method: "POST", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
      keepalive: true, priority: "low", body: JSON.stringify({ metric, path, release, value }),
    }).catch(() => {});
  }, 0);
}

if (entry) {
  beginStartup(entry, import.meta.env.SCK_RELEASE_SHA);
  if (enabled && callback) onTokenStart(ms => emit("TOKEN_START", "/auth/callback", 0, ms));
}

export function openingBook() {
  if (enabled) start = performance.now();
}

export function readyWhen(node: HTMLElement, selector: string, accept: (el: HTMLElement) => boolean, done: () => void) {
  if (!entry || !enabled) return;
  let frame = 0;
  const check = () => {
    frame = 0;
    for (const el of node.querySelectorAll<HTMLElement>(selector)) {
      if (el.getClientRects().length && getComputedStyle(el).visibility === "visible" && accept(el)) {
        destroy();
        done();
        return;
      }
    }
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(check); };
  const observer = new MutationObserver(schedule);
  const timer = setTimeout(destroy, 60000);
  function destroy() {
    observer.disconnect();
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  }
  observer.observe(node, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "class"] });
  schedule();
  return { destroy };
}

export function pickerReady(node: HTMLElement) {
  if (callback) return readyWhen(node, "button:enabled", el => el.dataset.available === "true",
    () => emit("PICKER_READY", "/auth/callback"));
}

export function booksReady(node: HTMLElement) {
  const metric = callback ? "BOOK_COLD" : "BOOK_HOT";
  if (home && !sent.has(metric)) return readyWhen(node, "button.card-main:enabled,button.list-row:enabled", () => true,
    () => emit(metric, "/w/:slug"));
}

export function cellsReady(node: HTMLElement, editable: (cell: HTMLElement) => boolean) {
  const from = start;
  if (from !== undefined && !sent.has("CELL_EDITABLE")) {
    return readyWhen(node, ".rgCell[data-rgrow][data-rgcol]:not(.disabled)", editable,
      () => emit("CELL_EDITABLE", "/w/:slug/wb/:workbookId", from));
  }
}
