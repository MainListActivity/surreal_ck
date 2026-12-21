import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { TEST_KIT_LOGIN_REDEEM_PATH, TEST_KIT_LOGIN_PROOF, TEST_KIT_LOGIN_TIME, testKitLoginProofMessage } from "@surreal-ck/shared";
import { forwardPrivateTestKitLogin } from "./test-kit-login-authority";
import edge, {
  canRetryUpstreamFailure,
  type Env,
} from "./edge-proxy";

const UPSTREAM_RETRY_DELAY_MS = 250;
const UPSTREAM_UNAVAILABLE_CODE = "hono-origin-unreachable";
const UPSTREAM_RETRY_AFTER_SECONDS = "1";

const BASE_ENV = {
  ORIGIN_BASE_URL: "https://origin.invalid",
  EDGE_PROXY_SECRET: "fixture-secret",
  PUBLIC_ENTRY_LIMIT: { limit: async () => ({ success: true }) },
  PUBLIC_MEETING_LIMIT: { limit: async () => ({ success: true }) },
} as Env;

describe("edge-proxy upstream retry on deploy switchover", () => {
  test("retry delay constant stays within 1 second total wait", () => {
    expect(UPSTREAM_RETRY_DELAY_MS).toBeGreaterThan(0);
    expect(UPSTREAM_RETRY_DELAY_MS).toBeLessThanOrEqual(1000);
  });

  test("GET 1st failure then 2nd success retries once within 1s and returns origin response", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async (req: Request) => {
        calls += 1;
        expect(req.method).toBe("GET");
        if (calls === 1) throw new TypeError("connection reset");
        return Response.json({ ok: true, attempt: calls }, { status: 200 });
      }) as unknown as typeof fetch;

      const t0 = Date.now();
      const res = await edge.fetch(
        new Request("https://fixture.invalid/api/session/workspaces", {
          headers: { "x-request-id": "req-get-recover" },
        }),
        BASE_ENV,
      );
      const elapsed = Date.now() - t0;
      expect(calls).toBe(2);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, attempt: 2 });
      expect(elapsed).toBeGreaterThanOrEqual(UPSTREAM_RETRY_DELAY_MS - 30);
      expect(elapsed).toBeLessThanOrEqual(1000);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("bodyless HEAD 1st failure then 2nd success retries once", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async (req: Request) => {
        calls += 1;
        expect(req.method).toBe("HEAD");
        if (calls === 1) throw new Error("connection refused");
        return new Response(null, { status: 200, headers: { "x-ok": "yes" } });
      }) as unknown as typeof fetch;

      const res = await edge.fetch(
        new Request("https://fixture.invalid/api/health", { method: "HEAD" }),
        BASE_ENV,
      );
      expect(calls).toBe(2);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ok")).toBe("yes");
    } finally {
      globalThis.fetch = original;
    }
  });

  test("GET both attempts fail returns 503 with Retry-After, fixed code, request id, and warn log", async () => {
    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    const warns: string[] = [];
    let calls = 0;
    try {
      console.warn = (...args: unknown[]) => {
        warns.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      };
      globalThis.fetch = (async () => {
        calls += 1;
        throw new TypeError("offline");
      }) as unknown as typeof fetch;

      const t0 = Date.now();
      const res = await edge.fetch(
        new Request("https://fixture.invalid/api/session/workspaces", {
          headers: { "x-request-id": "req-get-both-fail" },
        }),
        BASE_ENV,
      );
      const elapsed = Date.now() - t0;
      expect(calls).toBe(2);
      expect(elapsed).toBeLessThanOrEqual(1000);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe(UPSTREAM_RETRY_AFTER_SECONDS);
      expect(res.headers.get("x-request-id")).toBe("req-get-both-fail");
      expect(await res.json()).toEqual({ error: { code: UPSTREAM_UNAVAILABLE_CODE } });
      expect(warns.length).toBe(1);
      expect(warns[0]).toContain("[edge-proxy] upstream_unreachable");
      const payload = JSON.parse(warns[0]!.slice(warns[0]!.indexOf("{")));
      expect(payload).toMatchObject({
        method: "GET",
        path: "/api/session/workspaces",
        status: 503,
        code: UPSTREAM_UNAVAILABLE_CODE,
        attempts: 2,
        retried: true,
        retryAfter: 1,
        requestId: "req-get-both-fail",
        errorName: "TypeError",
      });
    } finally {
      globalThis.fetch = originalFetch;
      console.warn = originalWarn;
    }
  });

  test("GET/HEAD with body indicators are not retried", async () => {
    const reqWithLength = new Request("https://fixture.invalid/api/data", {
      method: "GET",
      headers: { "content-length": "5" },
    });
    const reqWithChunked = new Request("https://fixture.invalid/api/data", {
      method: "HEAD",
      headers: { "transfer-encoding": "chunked" },
    });
    expect(canRetryUpstreamFailure(reqWithLength)).toBe(false);
    expect(canRetryUpstreamFailure(reqWithChunked)).toBe(false);

    const original = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async () => {
        calls += 1;
        throw new Error("refused");
      }) as unknown as typeof fetch;

      const res = await edge.fetch(reqWithLength, BASE_ENV);
      expect(calls).toBe(1);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe(UPSTREAM_RETRY_AFTER_SECONDS);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("disconnect after response headers received never retries", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async () => {
        calls += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
            controller.error(new Error("mid-stream reset"));
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
      }) as unknown as typeof fetch;

      const res = await edge.fetch(
        new Request("https://fixture.invalid/api/stream"),
        BASE_ENV,
      );
      expect(res.status).toBe(200);
      await expect(res.text()).rejects.toThrow("mid-stream reset");
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("write requests POST/PUT/PATCH/DELETE reach origin only once and return 503 + Retry-After + fixed code", async () => {
    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    try {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        let calls = 0;
        const warns: string[] = [];
        console.warn = (...args: unknown[]) => {
          warns.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        };
        globalThis.fetch = (async (req: Request) => {
          calls += 1;
          expect(req.method).toBe(method);
          throw new Error("origin down");
        }) as unknown as typeof fetch;

        const reqId = `req-${method.toLowerCase()}-1`;
        const res = await edge.fetch(
          new Request("https://fixture.invalid/api/claims-portal/demo-slug/secret-token-123/submit", {
            method,
            headers: { "content-type": "application/json", "x-request-id": reqId },
            body: JSON.stringify({ amount: 1 }),
          }),
          BASE_ENV,
        );
        expect(calls).toBe(1);
        expect(res.status).toBe(503);
        expect(res.headers.get("retry-after")).toBe(UPSTREAM_RETRY_AFTER_SECONDS);
        expect(res.headers.get("x-request-id")).toBe(reqId);
        expect(await res.json()).toEqual({ error: { code: UPSTREAM_UNAVAILABLE_CODE } });
        expect(warns.length).toBe(1);
        expect(warns[0]).not.toContain("secret-token-123");
        const payload = JSON.parse(warns[0]!.slice(warns[0]!.indexOf("{")));
        expect(payload).toMatchObject({
          method,
          path: "/api/claims-portal/demo-slug/[redacted]/submit",
          status: 503,
          code: UPSTREAM_UNAVAILABLE_CODE,
          attempts: 1,
          retried: false,
          retryAfter: 1,
          requestId: reqId,
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
      console.warn = originalWarn;
    }
  });

  test("WebSocket upgrade never retries on failure and passes through 101 unchanged", async () => {
    const original = globalThis.fetch;
    try {
      let failCalls = 0;
      globalThis.fetch = (async () => {
        failCalls += 1;
        throw new Error("ws refused");
      }) as unknown as typeof fetch;

      const wsReq = new Request("https://fixture.invalid/api/ws", {
        method: "GET",
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(canRetryUpstreamFailure(wsReq)).toBe(false);
      const failRes = await edge.fetch(wsReq, BASE_ENV);
      expect(failCalls).toBe(1);
      expect(failRes.status).toBe(503);
      expect(failRes.headers.get("retry-after")).toBe(UPSTREAM_RETRY_AFTER_SECONDS);
      expect(await failRes.json()).toEqual({ error: { code: UPSTREAM_UNAVAILABLE_CODE } });

      let okCalls = 0;
      const upgradeResponse = new Response(null, { status: 101 } as unknown as ResponseInit);
      globalThis.fetch = (async () => {
        okCalls += 1;
        return upgradeResponse;
      }) as unknown as typeof fetch;
      const okRes = await edge.fetch(
        new Request("https://fixture.invalid/api/ws", {
          method: "GET",
          headers: { upgrade: "websocket", connection: "Upgrade" },
        }),
        BASE_ENV,
      );
      expect(okCalls).toBe(1);
      expect(okRes).toBe(upgradeResponse);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("client abort during retry wait skips second upstream attempt", async () => {
    const original = globalThis.fetch;
    const controller = new AbortController();
    let calls = 0;
    try {
      globalThis.fetch = (async () => {
        calls += 1;
        setTimeout(() => controller.abort(), 30);
        throw new Error("first attempt failed");
      }) as unknown as typeof fetch;

      const t0 = Date.now();
      const res = await edge.fetch(
        new Request("https://fixture.invalid/api/session/workspaces", {
          signal: controller.signal,
        }),
        BASE_ENV,
      );
      expect(calls).toBe(1);
      expect(res.status).toBe(503);
      expect(Date.now() - t0).toBeLessThan(UPSTREAM_RETRY_DELAY_MS);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test("test-kit redemption is private and its named hop signs method, purpose, timestamp and body", async () => {
  const url = "https://l.maplayer.top" + TEST_KIT_LOGIN_REDEEM_PATH;
  const payload = JSON.stringify({ token: "a".repeat(64), login_challenge: "fixture_challenge_value" });
  const blocked = await edge.fetch(new Request(url, { method: "POST", body: payload }), BASE_ENV);
  expect(blocked.status).toBe(404);
  let called = 0;
  const forward = (async (target: URL, init: RequestInit) => {
    called += 1;
    const headers = new Headers(init.headers);
    const timestamp = headers.get(TEST_KIT_LOGIN_TIME)!;
    const expected = createHmac("sha256", BASE_ENV.EDGE_PROXY_SECRET)
      .update(testKitLoginProofMessage(timestamp, payload)).digest("hex");
    expect(headers.get(TEST_KIT_LOGIN_PROOF) === expected).toBe(true);
    expect(String(target).endsWith("/__surreal_ck_hono" + TEST_KIT_LOGIN_REDEEM_PATH)).toBe(true);
    expect(init.method === "POST" && init.redirect === "error").toBe(true);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const valid = await forwardPrivateTestKitLogin(new Request(url, { method: "POST", body: payload }), BASE_ENV, forward);
  expect(valid.status).toBe(204);
  expect(called).toBe(1);
});
