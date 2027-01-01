import type { EndReason } from "@surreal-ck/shared/workspace-request-observation";

type Observation = { headers(): void; end(reason: EndReason): void; finish(): void };
export type ReadIntent = "list-get" | "startup-read" | "single-attempt" | "selection-receipt";

// 有业务副作用的 {} / workspaceSlug 永远不属于只读重发。验证实际发出的 JSON，
// 而不是相信上层调用者对对象的描述（包括今后可能新增的选项）。
export function startupIntent(json: string): ReadIntent {
  if (json === '{"listOnly":true}' || /^\{"recheckSlug":"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}"\}$/u.test(json)) return "startup-read";
  return "single-attempt";
}

const retry = Symbol("first workspace read stalled");
export const listTimeout = "Workspace list timed out";
const abortError = () => new DOMException("Workspace request stopped", "AbortError");

/** Only the authoritative GET may opt into a third attempt. Other reads and
 * negotiated selection receipts retain their existing shared deadline. */
export async function workspaceRequest<T>(opts: {
  onRetry?(): () => void;
  intent: ReadIntent; send(signal: AbortSignal): Promise<Response>; read(reply: Response): Promise<T>;
  current(): boolean; observe(): Observation; signal?: AbortSignal; cancelReason?(): EndReason;
}, limits: { firstMs: number; secondMs?: number; totalMs: number } = { firstMs: 5_000, totalMs: 15_000 }): Promise<T> {
  let finishRetry: (() => void) | undefined;
  const started = performance.now();
  const page = typeof window === "undefined" ? undefined : window;
  const path = page?.location?.href;
  let stopped: Error | undefined, controller: AbortController | undefined, observation: Observation | undefined;
  let rejectStopped!: (e: unknown) => void;
  const stopPromise = new Promise<never>((_, reject) => { rejectStopped = reject; });
  // stop may fire synchronously before the first race is installed.
  void stopPromise.catch(() => {});
  const stop = (reason: EndReason) => {
    if (stopped) return;
    stopped = reason === "deadline" && opts.intent === "list-get" ? new Error(listTimeout) : abortError();
    observation?.end(reason);
    rejectStopped(stopped);
    controller?.abort();
  };
  const caller = () => stop(opts.cancelReason?.() ?? "caller_abort");
  const leave = () => stop("pagehide_pending");
  const guard = () => {
    if (opts.signal?.aborted) caller();
    if (page?.location?.href !== path) stop("route_changed");
    if (!opts.current()) stop("session_changed");
    if (performance.now() - started >= limits.totalMs) stop("deadline");
    if (stopped) throw stopped;
  };
  opts.signal?.addEventListener("abort", caller, { once: true });
  page?.addEventListener("pagehide", leave, { once: true });
  const deadline = setTimeout(() => stop("deadline"), limits.totalMs);
  try {
    for (let n = 0; ; n++) {
      guard();
      controller = new AbortController();
      observation = opts.observe();
      const second = n === 1 && opts.intent === "list-get" && limits.secondMs !== undefined;
      const replaceable = second || n === 0 && (opts.intent === "list-get" || opts.intent === "startup-read" || opts.intent === "selection-receipt");
      const stage = async <V>(work: Promise<V>, replace: boolean): Promise<V | typeof retry> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const candidates: Promise<V | typeof retry>[] = [work, stopPromise];
          if (replace) candidates.push(new Promise(resolve => {
            timer = setTimeout(() => resolve(retry), second ? limits.secondMs : limits.firstMs);
          }));
          const result = await Promise.race(candidates);
          guard();
          return result;
        } finally {
          clearTimeout(timer);
        }
      };
      const abandon = () => {
        finishRetry ??= opts.onRetry?.();
        observation?.end("read_retry");
        controller?.abort();
      };
      try {
        const reply = await stage(opts.send(controller.signal), replaceable);
        if (reply === retry) {
          abandon();
          continue;
        }
        observation.headers();
        // A known HTTP failure is authoritative even when its error body stalls.
        const result = await stage(opts.read(reply).then(value => ({ value })), replaceable && reply.ok && reply.body !== null);
        if (result === retry) {
          abandon();
          continue;
        }
        return result.value;
      } catch (e) {
        if (!stopped && e instanceof TypeError) observation.end("unknown");
        throw stopped ?? e;
      } finally {
        observation.finish();
      }
    }
  } finally {
    finishRetry?.();
    clearTimeout(deadline);
    opts.signal?.removeEventListener("abort", caller);
    page?.removeEventListener("pagehide", leave);
  }
}
