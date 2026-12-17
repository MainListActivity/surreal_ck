import { afterEach, describe, expect, test } from "bun:test";
import { env, overrideEnv } from "../env";
import { introspectOidcAccessToken } from "./introspection";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("introspectOidcAccessToken 在途合并", () => {
  test("同一 token 并发只发一次 upstream；完成后不缓存结果", async () => {
    const previous = {
      endpoint: env.OIDC_INTROSPECTION_ENDPOINT,
      clientId: env.OIDC_CLIENT_ID,
      clientSecret: env.OIDC_CLIENT_SECRET,
    };
    overrideEnv({
      OIDC_INTROSPECTION_ENDPOINT: "http://127.0.0.1:18081/issuer/introspect",
      OIDC_CLIENT_ID: "test-client",
      OIDC_CLIENT_SECRET: "test-secret",
    });
    let calls = 0;
    const bodies: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      bodies.push(String(init?.body ?? ""));
      return Response.json({ active: true });
    }) as typeof fetch;
    try {
      const first = introspectOidcAccessToken("same-token");
      const second = introspectOidcAccessToken("same-token");
      expect(calls).toBe(1);
      expect(await Promise.all([first, second])).toEqual([true, true]);
      expect(calls).toBe(1);
      expect(bodies).toEqual(["token=same-token"]);

      expect(await introspectOidcAccessToken("same-token")).toBe(true);
      expect(calls).toBe(2);
      expect(await introspectOidcAccessToken("other-token")).toBe(true);
      expect(calls).toBe(3);
    } finally {
      overrideEnv(previous);
    }
  });
});
