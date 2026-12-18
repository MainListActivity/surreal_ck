import type { EndReason } from "@surreal-ck/shared/workspace-request-observation";

type Observation = { headers(): void; end(reason: EndReason): void; finish(): void };
export type ReadIntent = "list-get" | "startup-read" | "single-attempt";

// 有业务副作用的 {} / workspaceSlug 永远不属于只读重发。验证实际发出的 JSON，
// 而不是相信上层调用者对对象的描述（包括今后可能新增的选项）。
export function startupIntent(json: string): ReadIntent {
  if (json === '{"listOnly":true}' || /^\{"recheckSlug":"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}"\}$/u.test(json)) return "startup-read";
  return "single-attempt";
}

const retry = Symbol("read still waiting for first headers");
const abortError = () => new DOMException("Workspace request stopped", "AbortError");

/** At 5s replace a *read* still waiting for headers, not a response/body/error.
 * The single 15s lifetime includes both attempts and parsing. A fresh fetch is
 * not a promise of a fresh socket: HTTP/2 and HTTP/3 pooling belongs to the UA.
 */
export async function workspaceRequest<T>(opts: {
  intent: ReadIntent; send(signal: AbortSignal): Promise<Response>; read(reply: Response): Promise<T>;
  current(): boolean; observe(): Observation; signal?: AbortSignal; cancelReason?(): EndReason;
}, limits = { firstMs: 5_000, totalMs: 15_000 }): Promise<T> {
  const started = performance.now();
  const page = typeof window === "undefined" ? undefined : window;
  const path = page?.location?.href;
  let stopped = false, controller: AbortController | undefined, observation: Observation | undefined;
  let rejectStopped!: (e: unknown) => void;
  const stopPromise = new Promise<never>((_, reject) => { rejectStopped = reject; });
  // stop may fire synchronously before the first race is installed.
  void stopPromise.catch(() => {});
  const stop = (reason: EndReason) => {
    if (stopped) return;
    stopped = true; observation?.end(reason); controller?.abort(); rejectStopped(abortError());
  };
  const caller = () => stop(opts.cancelReason?.() ?? "caller_abort");
  const leave = () => stop("pagehide_pending");
  const guard = () => {
    if (opts.signal?.aborted) caller();
    if (page?.location?.href !== path) stop("route_changed");
    if (!opts.current()) stop("session_changed");
    if (performance.now() - started >= limits.totalMs) stop("deadline");
    if (stopped) throw abortError();
  };
  opts.signal?.addEventListener("abort", caller, { once: true });
  page?.addEventListener("pagehide", leave, { once: true });
  const deadline = setTimeout(() => stop("deadline"), limits.totalMs);
  try {
    for (let n = 0; ; n++) {
      guard();
      controller = new AbortController();
      observation = opts.observe();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = opts.send(controller.signal);
        const candidates: Promise<Response | typeof retry>[] = [response, stopPromise];
        if (n === 0 && opts.intent !== "single-attempt") candidates.push(new Promise(resolve => {
          timer = setTimeout(() => resolve(retry), limits.firstMs);
        }));
        const reply = await Promise.race(candidates);
        clearTimeout(timer); // Headers (including 4xx/5xx) end eligibility before parsing starts.
        guard();
        if (reply === retry) {
          observation.end("read_retry");
          controller.abort();
          continue;
        }
        observation.headers();
        const value = await Promise.race([opts.read(reply), stopPromise]);
        guard();
        return value;
      } catch (e) {
        if (!stopped && e instanceof TypeError) observation.end("unknown");
        throw e;
      } finally {
        clearTimeout(timer); observation.finish();
      }
    }
  } finally {
    clearTimeout(deadline);
    opts.signal?.removeEventListener("abort", caller);
    page?.removeEventListener("pagehide", leave);
  }
}
