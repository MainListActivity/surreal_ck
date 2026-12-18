import { apiUrl } from "./api-url";
import { workspaceRequest } from "./workspace-read-request";

const version = "workspace-scope-receipt/v1";
const header = "x-workspace-scope-receipt-protocol";
const prefix = "/api/session/workspace-selection-receipts/v1";
const eligibleSlug = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;
const quiet = () => ({ end() {}, headers() {}, finish() {} });
type Kind = "startup" | "switch";
type Choice<T> = { available: false } | { available: true; value: T };
export class WorkspaceSelectionUnconfirmed extends Error {}
export const selectionUnconfirmedStatus = (status: number) => status === 404 || status === 409 || status >= 500;

export function workspaceSelectionDeadline(now = performance.now()) {
  const end = now + 15_000;
  return () => Math.max(0, end - performance.now());
}

export function receiptResponse(response: Response) {
  return response.headers.get(header) === version;
}

function sameOriginBase(explicit?: string) {
  const page = typeof window === "undefined" ? undefined : window;
  const origin = explicit ?? page?.location.origin;
  if (origin === undefined || !globalThis.crypto?.randomUUID) return false;
  try {
    const own = new URL(origin);
    return new URL(apiUrl(prefix), own.origin).origin === own.origin;
  } catch {
    return false;
  }
}

/**
 * Only these two v1 paths may use write replacement. Select old/new once
 * before sending a POST. After an unknown result no old or fresh-ID request.
 * The ephemeral proof and exact request ID live in this invocation only.
 */
export async function requestWorkspaceSelectionReceipt<T>(opts: {
  kind: Kind; slug: string; token: string; current(): boolean; remaining(): number;
  fetcher?: typeof fetch; signal?: AbortSignal; decode(response: Response): Promise<T>;
  /** Explicit origin and fast clocks are fixture-only; production pins location.origin. */
  fixture?: { origin: string; firstMs: number; checkMs: number };
}): Promise<Choice<T>> {
  if (!eligibleSlug.test(opts.slug) || !sameOriginBase(opts.fixture?.origin)) return { available: false };
  const page = typeof window === "undefined" ? undefined : window;
  const path = page?.location.href;
  // Remains false after pagehide, including a restored bfcache generation.
  let left = false;
  const departed = () => { left = true; };
  page?.addEventListener("pagehide", departed, { once: true });
  const readFetch = opts.fetcher ?? globalThis.fetch;
  const common: RequestInit = {
    cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", priority: "high",
  };
  const current = () => !left && !opts.signal?.aborted && page?.location.href === path && opts.current() && opts.remaining() > 0;
  const firstMs = opts.fixture?.firstMs ?? 5_000;
  const abort = () => new DOMException("Workspace selection stopped", "AbortError");
  let selectedVersion = false;
  try {
    if (!current()) throw abort();
    const available = await workspaceRequest({
      intent: "single-attempt", current, signal: opts.signal, observe: quiet,
      send: signal => readFetch(apiUrl(`${prefix}/status`), {
        ...common, method: "GET", headers: { Authorization: `Bearer ${opts.token}`,
          "X-Workspace-Selection-Kind": opts.kind, "X-Workspace-Selection-Slug": opts.slug }, signal,
      }),
      read: async response => {
        if (response.status !== 200) return false;
        const body: unknown = await response.json();
        return body !== null && typeof body === "object" && Reflect.get(body, "protocol") === version
          && Reflect.get(body, "allowed") === true;
      },
    }, { firstMs, totalMs: Math.min(opts.fixture?.checkMs ?? 1200, opts.remaining()) }).catch(() => false);
    if (!current()) throw abort();
    if (!available) return { available: false };
    selectedVersion = true;

    const requestId = crypto.randomUUID();
    const proof = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
    const envelope = JSON.stringify({ workspaceSlug: opts.slug, requestId, proof });
    return {
      available: true,
      value: await workspaceRequest({
        intent: "selection-receipt", current, signal: opts.signal, observe: quiet,
        send: signal => readFetch(apiUrl(`${prefix}/${opts.kind}`), {
          ...common, method: "POST", headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" },
          body: envelope, signal,
        }),
        read: async response => {
          if (response.ok && !receiptResponse(response)) throw new WorkspaceSelectionUnconfirmed("Workspace selection receipt unsupported");
          return opts.decode(response);
        },
      }, { firstMs, totalMs: opts.remaining() }),
    };
  } catch (error) {
    if (selectedVersion && !opts.signal?.aborted && page?.location.href === path && !left && opts.current()
      && (error instanceof TypeError || (error instanceof DOMException && error.name === "AbortError"))) {
      throw new WorkspaceSelectionUnconfirmed();
    }
    throw error;
  } finally {
    page?.removeEventListener("pagehide", departed);
  }
}
