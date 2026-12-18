import { describe, expect, test } from "bun:test";
import { requestWorkspaceSelectionReceipt } from "./workspace-selection-receipt";

const PROTOCOL = "workspace-scope-receipt/v1";
const ready = () => Response.json({ protocol: PROTOCOL, allowed: true });
const finished = () => Response.json({ ok: true }, { headers: { "X-Workspace-Scope-Receipt-Protocol": PROTOCOL } });
function blocked(signal?: AbortSignal | null) {
  return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("Isolated", "AbortError")), { once: true }));
}
function partial(signal?: AbortSignal | null) {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"ok":'));
      signal?.addEventListener("abort", () => controller.error(new DOMException("Isolated", "AbortError")), { once: true });
    },
  }), { headers: { "X-Workspace-Scope-Receipt-Protocol": PROTOCOL } });
}
function fixture(transport: (path: string, init: RequestInit, phase: number) => Promise<Response>, current = () => true) {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetcher = ((path: string, init: RequestInit) => {
    calls.push({ path, init });
    return transport(path, init, calls.length);
  }) as typeof fetch;
  const began = performance.now();
  return { calls, run: requestWorkspaceSelectionReceipt({
    kind: "switch", slug: "proof-workspace", token: "isolated-bearer", current, fetcher,
    remaining: () => 210 - (performance.now() - began),
    fixture: { origin: "http://127.0.0.1:8000", firstMs: 25, checkMs: 50 },
    decode: async r => ({ status: r.status, value: r.ok ? await r.json() : null }),
  }) };
}
describe("W5 negotiation + immutable browser envelope", () => {
  test("old and disabled Origins never get a versioned POST", async () => {
    for (const code of [404, 503, 401]) {
      const f = fixture(async () => new Response(null, { status: code }));
      expect(await f.run).toEqual({ available: false });
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]?.path).toBe("/api/session/workspace-selection-receipts/v1/status");
      expect(f.calls[0]?.init).toMatchObject({ method: "GET", cache: "no-store", credentials: "omit", redirect: "error" });
    }
  });
  test("headers and incomplete positive body get exactly one replacement of the exact ID, proof, source token, path", async () => {
    for (const mode of ["headers", "body"] as const) {
      const f = fixture(async (_, init, n) => n === 1 ? ready() : n === 3 ? finished() : mode === "headers" ? blocked(init.signal) : partial(init.signal));
      expect(await f.run).toEqual({ available: true, value: { status: 200, value: { ok: true } } });
      expect(f.calls).toHaveLength(3);
      const [_, first, second] = f.calls;
      expect(first?.path).toBe("/api/session/workspace-selection-receipts/v1/switch");
      expect(second?.path).toBe(first?.path);
      expect(second?.init.body).toBe(first?.init.body);
      expect(second?.init.headers).toEqual(first?.init.headers);
      const body = JSON.parse(first!.init.body as string);
      expect(Object.keys(body)).toEqual(["workspaceSlug", "requestId", "proof"]);
      expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(body.proof).toMatch(/^[a-zA-Z0-9_-]{43}$/u);
      expect(first?.init.signal?.aborted).toBeTrue();
      expect(first?.init.signal).not.toBe(second?.init.signal);
    }
  });
  test("an attempted v1 operation with business errors or old deployment response never returns legacy capability", async () => {
    for (const code of [401, 403, 404, 409, 429, 503]) {
      const f = fixture(async (_, __, n) => n === 1 ? ready() : new Response(null, { status: code }));
      expect(await f.run).toEqual({ available: true, value: { status: code, value: null } });
      expect(f.calls).toHaveLength(2);
    }
    const noMarker = fixture(async (_, __, n) => n === 1 ? ready() : Response.json({ ok: true }));
    await expect(noMarker.run).rejects.toThrow("receipt unsupported");
    expect(noMarker.calls).toHaveLength(2);
  });
  test("changing account aborts without another POST or an old-path fallback", async () => {
    let current = true;
    const f = fixture(async (_, init, n) => {
      if (n === 1) return ready();
      current = false;
      return blocked(init.signal);
    }, () => current);
    await expect(f.run).rejects.toThrow();
    expect(f.calls).toHaveLength(2);
  });
});
