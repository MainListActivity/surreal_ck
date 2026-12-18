import { tokenStart } from "./startup-clock";
import { writable } from "svelte/store";
import { waitUntilVisible } from "./idle-refresh";

export const apiUnavailable = writable(false);

// One probe per tab, only after a failed API request. Never queue or replay writes.
let recovery: Promise<void> | undefined;
export function pendingRecovery() {
  return recovery;
}

async function probe(request: typeof fetch, health: URL) {
  const visible = new AbortController();
  // Cover short origin restarts promptly, then back off for longer outages.
  const delays = [1000, 2000, 4000, 5000, 5000, 5000, 10000];
  for (let attempt = 0; ; attempt++) {
    await new Promise<void>(resolve => window.setTimeout(resolve, delays[attempt] ?? 30000));
    await waitUntilVisible(visible.signal);
    try {
      const response = await request(health, {
        cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(6000),
      });
      // Pages may return the SPA fallback with status 200.
      if (response.ok) {
        const body: unknown = await response.json();
        if (body && typeof body === "object" && "status" in body &&
          (body.status === "ok" || body.status === "degraded") &&
          "surrealdb" in body && body.surrealdb === "up") return;
      }
    } catch {
      // A refused connection and a gateway error have the same recovery path.
    }
  }
}

export function monitorApi(request: typeof fetch, health: URL): typeof fetch {
  function unavailable() {
    if (recovery) return;
    apiUnavailable.set(true);
    recovery = probe(request, health).finally(() => {
      recovery = undefined;
      apiUnavailable.set(false);
    });
  }

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, document.baseURI);
    if (url.origin !== health.origin || !url.pathname.startsWith("/api/") ||
      url.pathname === "/api/rum" || url.pathname.startsWith("/api/rum/")) {
      return request(input, init);
    }
    try {
      if (url.pathname === "/api/auth/token") tokenStart();
      const response = await request(input, init);
      if (response.status === 502 || response.status === 503) unavailable();
      return response;
    } catch (error) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
      if (!signal?.aborted && error instanceof TypeError) unavailable();
      throw error;
    }
  };
}
