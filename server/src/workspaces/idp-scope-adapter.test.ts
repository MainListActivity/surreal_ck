import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { env, overrideEnv, type ServerEnv } from "../env";
import { OidcUpstreamError, type OidcUpstreamFailureDetails } from "../oidc/upstream-fetch";
import { createIdpContentReaderScopeAdapter, createIdpTokenScopeAdapter } from "./idp-scope-adapter";

function stubFetch(implementation: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  globalThis.fetch = Object.assign(implementation, { preconnect: fetch.preconnect });
}

async function expectUpstreamError(exchange: Promise<unknown>, details?: OidcUpstreamFailureDetails) {
  const error: unknown = await exchange.catch((error: unknown) => error);
  if (!(error instanceof OidcUpstreamError)) throw new Error("预期收到归一化的 OIDC 上游错误");
  expect(error.message).toBe("OIDC upstream request failed");
  expect(error.details).toEqual(details);
  expect(error.cause).toBeUndefined();
}

describe("IdP token scope adapter", () => {
  test("workspace token exchange refuses reserved/configured content targets before any transport", async () => {
    const previousEnv = { ...env };
    const previousFetch = globalThis.fetch;
    let calls = 0;
    try {
      overrideEnv({ CONTENT_DATABASE: "ws_library" });
      stubFetch(async () => { calls++; throw new Error("unexpected transport"); });
      for (const db of ["_system", "platform_content", "ws_library", "", "ws_x "]) {
        await expect(createIdpTokenScopeAdapter().updateUserScope({ subjectToken: "synthetic", scope: { db, ac: "admin" } }))
          .rejects.toThrow("Invalid workspace scope");
      }
      expect(calls).toBe(0);
    } finally { overrideEnv(previousEnv); globalThis.fetch = previousFetch; }
  });

  test("exchanges user subject_token with confidential client credentials", async () => {
    const previousEnv = { ...env };
    const previousFetch = globalThis.fetch;
    const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];

    try {
      overrideEnv({
        IDP_SCOPE_API_URL: "https://idp.example.test/t/ck/scope",
        OIDC_CLIENT_ID: "web-client",
        OIDC_CLIENT_SECRET: "server-secret",
      });
      stubFetch(async (url, init) => {
        requests.push({
          url: url.toString(),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });

        return new Response(
          JSON.stringify({
            access_token: "scoped-access-token",
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const result = await createIdpTokenScopeAdapter().updateUserScope({
        subjectToken: "current-user-token",
        scope: { db: "ws_beta", ac: "participant" },
      });

      expect(result).toEqual({ accessToken: "scoped-access-token", expiresIn: 3600 });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("https://idp.example.test/t/ck/scope");
      expect(requests[0]?.headers.get("authorization")).toBe(
        `Basic ${btoa("web-client:server-secret")}`,
      );
      expect(requests[0]?.body).toEqual({
        subject_token: "current-user-token",
        claims: {
          db: "ws_beta",
          ac: "participant",
          RL: ["Editor"],
        },
      });
    } finally {
      overrideEnv(previousEnv);
      globalThis.fetch = previousFetch;
    }
  });

  test("工作区换票 4xx 仅保留归一化的上游状态", async () => {
    const previousEnv = { ...env };
    const previousFetch = globalThis.fetch;

    try {
      overrideEnv({
        IDP_SCOPE_API_URL: "https://idp.example.test/t/ck/scope",
        OIDC_CLIENT_ID: "web-client",
        OIDC_CLIENT_SECRET: "server-secret",
      });
      stubFetch(async () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            subject_token: "echoed-subject-token",
            access_token: "leaked-access-token",
            id_token: "leaked-id-token",
            client_secret: "leaked-client-secret",
            detail: { refresh_token: "leaked-refresh-token" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ));

      await expectUpstreamError(
        createIdpTokenScopeAdapter().updateUserScope({
          subjectToken: "current-user-token",
          scope: { db: "ws_beta", ac: "participant" },
        }),
        { reason: "upstream_status", upstreamStatus: 400 },
      );
    } finally {
      overrideEnv(previousEnv);
      globalThis.fetch = previousFetch;
    }
  });

  test("content_reader scope 走同一 scope 端点且不带 RL", async () => {
    const previousEnv = { ...env };
    const previousFetch = globalThis.fetch;
    const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];

    try {
      overrideEnv({
        IDP_SCOPE_API_URL: "https://idp.example.test/t/ck/scope",
        OIDC_CLIENT_ID: "web-client",
        OIDC_CLIENT_SECRET: "server-secret",
      });
      stubFetch(async (url, init) => {
        requests.push({
          url: url.toString(),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        return new Response(
          JSON.stringify({ access_token: "reader-token", expires_in: 120, token_type: "Bearer", scope: "openid profile" }),
          { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
        );
      });

      const result = await createIdpContentReaderScopeAdapter().exchangeContentReaderScope({
        subjectToken: "current-user-token",
        database: "platform_content",
        workspaceId: "ws_alpha",
        entitlementRevision: "7",
        leaseEndSeconds: 1780000900,
      });

      expect(result).toEqual({ accessToken: "reader-token", expiresIn: 120 });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("https://idp.example.test/t/ck/scope");
      expect(requests[0]?.headers.get("authorization")).toBe(`Basic ${btoa("web-client:server-secret")}`);
      expect(requests[0]?.body).toEqual({
        subject_token: "current-user-token",
        claims: {
          ac: "content_reader",
          db: "platform_content",
          workspace_id: "ws_alpha",
          entitlement_revision: "7",
          lease_end: 1780000900,
        },
      });
      expect(JSON.stringify(requests[0]?.body)).not.toContain("RL");
    } finally {
      overrideEnv(previousEnv);
      globalThis.fetch = previousFetch;
    }
  });

  test("content_reader scope 失败返回契约错误码而不是抛错", async () => {
    const previousEnv = { ...env };
    const previousFetch = globalThis.fetch;
    try {
      overrideEnv({
        IDP_SCOPE_API_URL: "https://idp.example.test/t/ck/scope",
        OIDC_CLIENT_ID: "web-client",
        OIDC_CLIENT_SECRET: "server-secret",
      });
      stubFetch(async () =>
        new Response(JSON.stringify({ error: "invalid_scope" }), { status: 400 }));
      const result = await createIdpContentReaderScopeAdapter().exchangeContentReaderScope({
        subjectToken: "t", database: "platform_content", workspaceId: "ws_a",
        entitlementRevision: "7", leaseEndSeconds: 1780000900,
      });
      expect(result).toEqual({ error: "invalid_scope" });
    } finally {
      overrideEnv(previousEnv);
      globalThis.fetch = previousFetch;
    }
  });

  test("admin scope 下发 OWNER roles claim", async () => {
    const previousEnv = { ...env };
    const previousFetch = globalThis.fetch;
    const requests: Array<{ body: unknown }> = [];

    try {
      overrideEnv({
        IDP_SCOPE_API_URL: "https://idp.example.test/t/ck/scope",
        OIDC_CLIENT_ID: "web-client",
        OIDC_CLIENT_SECRET: "server-secret",
      });
      stubFetch(async (_url, init) => {
        requests.push({ body: JSON.parse(String(init?.body)) });
        return new Response(
          JSON.stringify({ access_token: "scoped-access-token", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      await createIdpTokenScopeAdapter().updateUserScope({
        subjectToken: "current-user-token",
        scope: { db: "ws_alpha", ac: "admin" },
      });

      expect(requests[0]?.body).toEqual({
        subject_token: "current-user-token",
        claims: {
          db: "ws_alpha",
          ac: "admin",
          RL: ["Owner"],
        },
      });
    } finally {
      overrideEnv(previousEnv);
      globalThis.fetch = previousFetch;
    }
  });
});

describe("IdP 换票故障分类", () => {
  let previousEnv: ServerEnv;
  let previousFetch: typeof fetch;

  beforeEach(() => {
    previousEnv = { ...env };
    previousFetch = globalThis.fetch;
    overrideEnv({
      IDP_SCOPE_API_URL: "https://idp.example.test/t/ck/scope",
      OIDC_CLIENT_ID: "web-client",
      OIDC_CLIENT_SECRET: "fixture",
    });
  });

  afterEach(() => {
    overrideEnv(previousEnv);
    globalThis.fetch = previousFetch;
  });

  const exchangeWorkspace = () => createIdpTokenScopeAdapter().updateUserScope({
    subjectToken: "fixture",
    scope: { db: "ws_alpha", ac: "admin" },
  });
  const exchangeContentReader = () => createIdpContentReaderScopeAdapter().exchangeContentReaderScope({
    subjectToken: "fixture",
    database: "platform_content",
    workspaceId: "ws_alpha",
    entitlementRevision: "7",
    leaseEndSeconds: 1780000900,
  });

  test.each([
    ["缺失", undefined],
    ["NaN", Number.NaN],
    ["零", 0],
    ["负数", -1],
    ["非整数", 1.5],
    ["无穷大", Number.POSITIVE_INFINITY],
    ["超过定时器上限", Number.MAX_SAFE_INTEGER],
  ] as const)("超时配置为 %s 时两条换票路径使用默认值", async (_label, configured) => {
    overrideEnv({ OIDC_UPSTREAM_TIMEOUT_MS: configured });
    const timeout = spyOn(AbortSignal, "timeout");
    stubFetch(async () => Response.json({ access_token: "fixture" }));

    try {
      const exchanged = { accessToken: "fixture", expiresIn: null };
      await expect(Promise.all([exchangeWorkspace(), exchangeContentReader()])).resolves.toEqual([exchanged, exchanged]);
      expect(timeout.mock.calls).toEqual([[15_000], [15_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  for (const [label, exchange] of [
    ["工作区", exchangeWorkspace],
    ["内容读取", exchangeContentReader],
  ] as const) {
    describe(label, () => {
      test("响应头超时后结束请求", async () => {
        overrideEnv({ OIDC_UPSTREAM_TIMEOUT_MS: 25 });
        let requests = 0;
        stubFetch(async (_url, init) => {
          requests += 1;
          const signal = init?.signal;
          if (!signal) throw new Error("换票请求缺少超时信号");
          signal.throwIfAborted();
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        });

        await expectUpstreamError(exchange(), { reason: "timeout" });
        expect(requests).toBe(1);
      });

      test("同一个超时信号覆盖响应体读取", async () => {
        overrideEnv({ OIDC_UPSTREAM_TIMEOUT_MS: 25 });
        stubFetch(async (_url, init) => {
          const signal = init?.signal;
          if (!signal) throw new Error("换票请求缺少超时信号");
          return new Response(new ReadableStream({
            start(controller) {
              signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
            },
          }));
        });

        await expectUpstreamError(exchange(), { reason: "timeout" });
      });

      test("已知的响应体断流错误归为 network", async () => {
        stubFetch(async () => new Response(new ReadableStream({
          start(controller) {
            controller.error(new TypeError("fixture diagnostics", { cause: { code: "UND_ERR_SOCKET" } }));
          },
        })));

        await expectUpstreamError(exchange(), { reason: "network" });
      });

      test.each(["fixture invalid json", "null", '{"access_token":""}'])("无效换票响应归为 invalid_json（%s）", async (body) => {
        stubFetch(async () => new Response(body));

        await expectUpstreamError(exchange(), { reason: "invalid_json" });
      });

      test.each(["请求", "响应体读取"] as const)("%s中的普通 TypeError 保留通用失败", async (phase) => {
        const unexpected = new TypeError("fixture diagnostics", { cause: { code: "fixture-cause-code" } });
        stubFetch(async () => {
          if (phase === "请求") throw unexpected;
          return new Response(new ReadableStream({
            start(controller) {
              controller.error(unexpected);
            },
          }));
        });

        await expectUpstreamError(exchange());
      });
    });
  }

  test("工作区换票 5xx 跳过响应体并分类为 upstream_status", async () => {
    const response = new Response("fixture upstream response", { status: 503 });
    const readBody = spyOn(response, "text");
    stubFetch(async () => response);

    await expectUpstreamError(exchangeWorkspace(), { reason: "upstream_status", upstreamStatus: 503 });
    expect(readBody).not.toHaveBeenCalled();
  });

  test("内容换票 5xx 仅记录状态分类并返回固定契约错误", async () => {
    const response = Response.json({ error: "invalid_grant", detail: "fixture upstream response" }, { status: 503 });
    const readBody = spyOn(response, "text");
    stubFetch(async () => response);
    const log = spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(await exchangeContentReader()).toEqual({ error: "temporarily_unavailable" });
      expect(readBody).not.toHaveBeenCalled();
      expect(log.mock.calls).toEqual([[
        "[oidc] content reader scope upstream request failed",
        { reason: "upstream_status", upstreamStatus: 503 },
      ]]);
    } finally {
      log.mockRestore();
    }
  });

  test("内容换票 4xx 将未知错误字段归一为 temporarily_unavailable", async () => {
    stubFetch(async () => Response.json({ error: "fixture error code and private context" }, { status: 400 }));

    expect(await exchangeContentReader()).toEqual({ error: "temporarily_unavailable" });
  });
});
