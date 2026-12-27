import { describe, expect, test } from "bun:test";
import { ErrorResponse, ErrorTimeout, OidcClient } from "oidc-client-ts";
import { hostedLogoutEndpoint, createAuthClient, createCkInteractiveRedirectSettings, invalidateRenewal, createOidcUserManagerSettings, isSignInTemporarilyUnavailable, parseUserFromToken } from "./auth";
import { selectLocale } from "./i18n/locale";
import { createBrowserTabSession } from "./browser-tab-session";

/** 测试用 JWT 整形（refresh 需从 access token 解 sub 锁原身份）。 */
const fakeJwt = (payload: Record<string, unknown>): string => {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${b64({ alg: "none" })}.${b64(payload)}.sig`;
};
const ACCESS_WITH_SUB = fakeJwt({ sub: "user-abc", exp: 1893456000 });

function memoryStorage(seed: Record<string, string> = {}): Storage {


  const values = new Map(Object.entries(seed));

  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(values.keys())[index] ?? null;
    },
    removeItem(key: string) {
      values.delete(key);
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
  };
}

function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.`;
}

describe("OIDC SPA auth client", () => {
  test("OIDC token endpoint points at the backend confidential proxy", () => {
    const settings = createOidcUserManagerSettings({
      env: {
        apiBaseUrl: "https://api.example.test",
        audience: "https://auth.example.test",
        clientId: "web-client",
        issuer: "https://idp.example.test",
        redirectUri: "https://app.example.test/auth/callback",
      },
      origin: "https://app.example.test",
      storage: memoryStorage(),
    });

    expect(settings?.metadata).toMatchObject({
      issuer: "https://idp.example.test",
      authorization_endpoint: "https://idp.example.test/authorize",
      token_endpoint: "https://api.example.test/api/auth/token",
      jwks_uri: "https://idp.example.test/jwks.json",
    });
    expect(settings?.metadataSeed).toBeUndefined();
    expect(settings?.requestTimeoutInSeconds).toBe(15);
    expect(settings?.loadUserInfo).toBe(false);
    expect(settings?.client_secret).toBeUndefined();
  });

  describe("published ck top-level sign-in", () => {
    const origin = "https://l.maplayer.top";
    const issuer = "https://o.maplayer.top/t/ck";
    const hosted = { appOrigin: origin, checkoutOrigin: "https://www.maplayer.top",
      interactiveOidc: { issuer, audience: "https://auth.maplayer.top", authorizeUrl: "https://auth.maplayer.top/api/t/ck/authorize" } };
    test("logout targets the cookie host and only the registered app", () => {
      expect(hostedLogoutEndpoint(hosted, origin)).toBe("https://auth.maplayer.top/api/t/ck/logout");
      expect(hostedLogoutEndpoint(hosted, "https://other.example")).toBeUndefined();
    });
    const env = {
      apiBaseUrl: "/",
      audience: "https://auth.maplayer.top",
      clientId: "fixture-public-client",
      issuer: issuer,
      redirectUri: origin + "/auth/callback",
    };

    test("only the authorization endpoint changes and the original SDK reads the same state and PKCE verifier", async () => {
      const input = { env, origin, storage: memoryStorage() };
      const regular = createOidcUserManagerSettings(input)!;
      const foreground = createCkInteractiveRedirectSettings({ ...input, topLevel: true, hosted })!;
      expect(foreground.metadata).toEqual({
        ...regular.metadata,
        authorization_endpoint: "https://auth.maplayer.top/api/t/ck/authorize",
      });
      expect(regular.metadata?.authorization_endpoint).toBe(issuer + "/authorize");
      expect(foreground.authority).toBe(regular.authority);
      expect(foreground.client_id).toBe(regular.client_id);
      expect(foreground.redirect_uri).toBe(regular.redirect_uri);
      expect(foreground.silent_redirect_uri).toBe(regular.silent_redirect_uri);
      expect(foreground.client_secret).toBeUndefined();

      const originalClient = new OidcClient(regular);
      const directClient = new OidcClient(foreground);
      const request = await directClient.createSigninRequest({
        request_type: "si:r", state: { returnTo: "/workspace" }, ui_locales: "zh-CN", nonce: "fixture-optional-nonce",
      });
      const actual = new URL(request.url);
      expect(actual.origin + actual.pathname).toBe("https://auth.maplayer.top/api/t/ck/authorize");
      expect(actual.searchParams.get("scope")).toBe(regular.scope);
      expect(actual.searchParams.get("code_challenge_method")).toBe("S256");
      expect(actual.searchParams.get("nonce")).toBe("fixture-optional-nonce");
      expect(actual.searchParams.get("ui_locales")).toBe("zh-CN");
      expect(actual.searchParams.get("audience")).toBe(env.audience);
      const callback = new URL(env.redirectUri);
      callback.searchParams.set("state", actual.searchParams.get("state")!);
      callback.searchParams.set("code", "fixture-only");
      const { state } = await originalClient.readSigninResponseState(callback.href, true);
      expect(state.authority).toBe(issuer);
      expect(state.data).toEqual({ returnTo: "/workspace" });
      expect(state.nonce).toBe("fixture-optional-nonce");
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state.code_verifier));
      expect(actual.searchParams.get("code_challenge")).toBe(Buffer.from(hash).toString("base64url"));
      await expect(originalClient.readSigninResponseState(callback.href, true)).rejects.toThrow();
    });

    test("embedding, other app origins, tenants, callbacks, audiences and external token proxies keep the old entry", () => {
      const input = { env, origin, storage: memoryStorage(), topLevel: true, hosted };
      const alternatives = [
        { ...input, topLevel: false },
        { ...input, hosted: undefined },
        { ...input, origin: "http://l.maplayer.top" },
        { ...input, origin: "https://self-hosted.example.test" },
        { ...input, env: { ...env, issuer: "https://o.maplayer.top/t/company" } },
        { ...input, env: { ...env, issuer: "https://idp.example.test" } },
        { ...input, env: { ...env, redirectUri: "https://l.maplayer.top/silent-callback.html" } },
        { ...input, env: { ...env, audience: "https://other.example.test" } },
        { ...input, env: { ...env, apiBaseUrl: "https://api.example.test" } },
        { ...input, env: { ...env, clientId: "" } },
      ];
      for (const alternativesInput of alternatives) {
        expect(createCkInteractiveRedirectSettings(alternativesInput)).toBeUndefined();
      }
    });

    test("ordinary login uses the selected manager; recovery and forced login retain the original one", async () => {
      const calls: string[] = [];
      const auth = createAuthClient({
        storage: memoryStorage(),
        userManager: { async signinRedirect(args) { calls.push("legacy:" + (args?.prompt ?? "normal")); } },
        interactiveRedirectManager: () => ({
          async signinRedirect(args) {
            expect(args?.state).toEqual({ returnTo: "/workspace" });
            calls.push("direct");
          },
        }),
      });
      await auth.login("/workspace", { preferCkInteractiveEndpoint: true });
      await auth.login("/workspace");
      await auth.login("/workspace", { preferCkInteractiveEndpoint: true, force: true });
      await auth.login("/workspace", { preferCkInteractiveEndpoint: true, bypassLocalSession: true });
      expect(calls).toEqual(["direct", "legacy:normal", "legacy:login", "legacy:normal"]);
    });

    test("a direct sign-in start error is not followed by a second automatic authorization request", async () => {
      let fallbackCalls = 0;
      const auth = createAuthClient({
        storage: memoryStorage(),
        userManager: { async signinRedirect() { fallbackCalls++; } },
        interactiveRedirectManager: () => ({
          async signinRedirect() { throw new Error("fixture start offline"); },
        }),
      });
      await expect(auth.login("/workspace", { preferCkInteractiveEndpoint: true })).rejects.toThrow("fixture start offline");
      expect(fallbackCalls).toBe(0);
    });
  });

  test("从 sessionStorage 恢复 access token 和过期时间", () => {
    const auth = createAuthClient({
      storage: memoryStorage({
        "oidc.access_token": "access-token",
        "oidc.id_token": "legacy-id-token",
        "oidc.exp": "1893456000",
        "oidc.claims": JSON.stringify({ email: "legacy@example.test" }),
      }),
      now: () => new Date("2026-05-28T00:00:00Z"),
    });

    expect(auth.getToken()).toBe("access-token");
    expect(auth.getSession()).toEqual({ accessToken: "access-token", expiresAt: 1893456000 });
    expect(auth.isAuthenticated()).toBe(true);
  });

  test("storeAccessToken 持久化后端 scope exchange 返回的新 access token", () => {
    const storage = memoryStorage({
      "oidc.access_token": "old-access-token",
      "oidc.exp": "1893456000",
      "oidc.id_token": "legacy-id-token",
      "oidc.claims": JSON.stringify({ email: "legacy@example.test" }),
    });
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
    });

    const token = unsignedJwt({
      exp: Date.parse("2026-05-28T01:00:00Z") / 1000,
      db: "ws_beta",
    });

    expect(auth.storeAccessToken(token, null)).toBe(token);
    expect(storage.getItem("oidc.access_token")).toBe(token);
    expect(storage.getItem("oidc.exp")).toBe(String(Date.parse("2026-05-28T01:00:00Z") / 1000));
    expect(storage.getItem("oidc.id_token")).toBeNull();
    expect(storage.getItem("oidc.claims")).toBeNull();
  });

  test("callback 成功后只持久化 access token 和过期时间", async () => {
    const storage = memoryStorage();
    const auth = createAuthClient({
      storage,
      userManager: {
        async signinRedirectCallback(url: string) {
          expect(url).toBe("https://app.example.test/auth/callback?code=abc&state=xyz");
          return {
            access_token: "new-access-token",
            id_token: "new-id-token",
            expires_at: 1893456000,
            profile: { sub: "user:ada" },
            state: { returnTo: "/workbooks" },
          };
        },
      },
    });

    const result = await auth.handleCallback(
      "https://app.example.test/auth/callback?code=abc&state=xyz",
    );

    expect(result).toEqual({ ok: true, returnTo: "/workbooks" });
    expect(storage.getItem("oidc.access_token")).toBe("new-access-token");
    expect(storage.getItem("oidc.exp")).toBe("1893456000");
    expect(storage.getItem("oidc.id_token")).toBeNull();
    expect(storage.getItem("oidc.claims")).toBeNull();
  });

  test("callback 不要求 email、SurrealDB db 或 SurrealDB access claim", async () => {
    const storage = memoryStorage();
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      userManager: {
        async signinRedirectCallback() {
          return {
            access_token: "opaque-access-token",
            expires_in: 3600,
            profile: { sub: "user:ada" },
            state: { returnTo: "/workbooks" },
          };
        },
      },
    });

    const result = await auth.handleCallback(
      "https://app.example.test/auth/callback?code=abc&state=xyz",
    );

    expect(result).toEqual({ ok: true, returnTo: "/workbooks" });
    expect(storage.getItem("oidc.access_token")).toBe("opaque-access-token");
    expect(storage.getItem("oidc.exp")).toBe(String(Date.parse("2026-05-28T01:00:00Z") / 1000));
  });

  test("callback 不从 id_token 补全或持久化浏览器 session", async () => {
    const storage = memoryStorage();
    const auth = createAuthClient({
      storage,
      userManager: {
        async signinRedirectCallback() {
          return {
            access_token: "opaque-access-token",
            id_token: unsignedJwt({
              email: "ada@example.test",
              db: "ws_wrong",
              ac: "admin",
            }),
            expires_at: 1893456000,
            profile: {},
            state: { returnTo: "/workbooks" },
          };
        },
      },
    });

    const result = await auth.handleCallback(
      "https://app.example.test/auth/callback?code=abc&state=xyz",
    );

    expect(result).toEqual({ ok: true, returnTo: "/workbooks" });
    expect(storage.getItem("oidc.access_token")).toBe("opaque-access-token");
    expect(storage.getItem("oidc.id_token")).toBeNull();
    expect(storage.getItem("oidc.claims")).toBeNull();
  });

  test("OAuth 暂停提示来自固定码，而不是地址参数里的错误描述；不交换授权码", async () => {
    let count = 0;
    const auth = createAuthClient({ storage: memoryStorage(), userManager: {
      async signinRedirectCallback() { count++; throw new Error("unexpected exchange"); },
    } });
    const path = "https://app.example.test/auth/callback?";
    expect(await auth.handleCallback(path + "error=temporarily_unavailable&error_description=private")).toEqual({
      ok: false, error: "private", temporarilyUnavailable: true,
    });
    expect(await auth.handleCallback(path + "error=access_denied&error_description=temporarily_unavailable")).toEqual({
      ok: false, error: "temporarily_unavailable",
    });
    expect(count).toBe(0);
  });

  test("授权码兑换可重试错误只提示重新登录，不自动重放一次性授权码", async () => {
    for (const error of [
      new ErrorResponse({ error: "server_error" }), new ErrorTimeout(),
      new Error("Service Unavailable (503): SYNTHETIC_PRIVATE_ERROR"),
    ]) {
      let count = 0;
      const auth = createAuthClient({ storage: memoryStorage(), userManager: {
        async signinRedirectCallback() { count++; throw error; },
      } });
      expect(await auth.handleCallback("https://app.example.test/auth/callback?code=abc&state=xyz")).toMatchObject({
        ok: false, temporarilyUnavailable: true,
      });
      expect(count).toBe(1);
    }
    expect(isSignInTemporarilyUnavailable(new ErrorResponse({ error: "invalid_grant" }))).toBe(false);
    expect(isSignInTemporarilyUnavailable(new Error("Bad Request (400): SYNTHETIC_PRIVATE_ERROR"))).toBe(false);
  });

  test("嵌套的本站换票 502 只按有界原因提示可重试，不把上游拒绝当作服务波动", () => {
    const exchange = (details: unknown, code = "oidc-token-exchange-failed") => {
      // Reproduce the SDK constructor's actual JSON input rather than relying on its declared string type.
      const response = JSON.parse(JSON.stringify({ error: { code, message: "SYNTHETIC_PRIVATE_ERROR", details } }));
      return isSignInTemporarilyUnavailable(new ErrorResponse(response));
    };
    for (const reason of ["timeout", "network", "invalid_json"]) expect(exchange({ reason })).toBe(true);
    for (const upstreamStatus of [429, 500, 502, 503, 599]) {
      expect(exchange({ reason: "upstream_status", upstreamStatus })).toBe(true);
    }
    for (const upstreamStatus of [400, 401, 403, 600, 500.5, "503", null]) {
      expect(exchange({ reason: "upstream_status", upstreamStatus })).toBe(false);
    }
    expect(exchange({ reason: "network" }, "unrelated")).toBe(false);
    expect(exchange({ reason: "unknown" })).toBe(false);
    expect(exchange(null)).toBe(false);
  });

  test("callback 缺少 code 或 state 时返回明确错误且不换 token", async () => {
    let exchangeCalled = false;
    const auth = createAuthClient({
      storage: memoryStorage(),
      userManager: {
        async signinRedirectCallback() {
          exchangeCalled = true;
          throw new Error("should not exchange token");
        },
      },
    });

    const result = await auth.handleCallback("https://app.example.test/auth/callback?code=abc");

    expect(result).toEqual({ ok: false, error: "OIDC callback is missing code or state" });
    expect(exchangeCalled).toBe(false);
  });

  test("callback session 缺少 access token 时返回具体缺失项", async () => {
    const auth = createAuthClient({
      storage: memoryStorage(),
      userManager: {
        async signinRedirectCallback() {
          return {
            expires_at: 1893456000,
            profile: { sub: "user:ada" },
            state: { returnTo: "/workbooks" },
          };
        },
      },
    });

    const result = await auth.handleCallback(
      "https://app.example.test/auth/callback?code=abc&state=xyz",
    );

    expect(result).toEqual({
      ok: false,
      error: "OIDC callback did not return a complete session: missing access_token",
    });
  });

  test("callback session 缺少过期时间时返回具体缺失项", async () => {
    const auth = createAuthClient({
      storage: memoryStorage(),
      userManager: {
        async signinRedirectCallback() {
          return {
            access_token: "access-token",
            profile: { sub: "user:ada" },
            state: { returnTo: "/workbooks" },
          };
        },
      },
    });

    const result = await auth.handleCallback(
      "https://app.example.test/auth/callback?code=abc&state=xyz",
    );

    expect(result).toEqual({
      ok: false,
      error: "OIDC callback did not return a complete session: missing expires_at/expires_in",
    });
  });

  test("验证后主动续票，未临期也经过工作区重签", async () => {
    const storage = memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": "1893456000" });
    const auth = createAuthClient({
      storage, now: () => new Date("2026-05-28T00:00:00Z"),
      renewalEnabled: async () => true,
      silentRenew: async () => ({ kind: "renewed", accessToken: "candidate", expiresIn: 3600, idToken: null }),
      renewalCapture: () => ({ current: () => true, rescope: async () => ({
        kind: "ok", accessToken: "scoped", expiresIn: 3500,
      }) }),
    });
    expect(await auth.refresh()).toBe(ACCESS_WITH_SUB);
    expect(await auth.refresh({ force: true })).toBe("scoped");
    expect(storage.getItem("oidc.access_token")).toBe("scoped");
  });

  test("token 距过期不足 5 分钟时 silent refresh——重签器 ok 后落重签票并原地更新 session", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.exp": String(Date.parse("2026-05-28T00:04:00Z") / 1000),
    });
    let silentCalled = false;
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      renewalEnabled: async () => true,
      silentRenew: async (expectedSubject) => {
        expect(expectedSubject).toBe("user-abc");
        silentCalled = true;
        return { kind: "renewed", accessToken: "raw-candidate", expiresIn: 3600, idToken: null };
      },
      renewalCapture: () => ({current: () => true, rescope: async (candidate) => {
        expect(candidate).toBe("raw-candidate");
        return { kind: "ok", accessToken: "rescoped-workspace-token", expiresIn: 3500 };
      }}),
    });

    await expect(auth.refresh()).resolves.toBe("rescoped-workspace-token");

    expect(silentCalled).toBe(true);
    expect(storage.getItem("oidc.access_token")).toBe("rescoped-workspace-token");
    expect(Number(storage.getItem("oidc.exp"))).toBeGreaterThan(Date.parse("2026-05-28T00:00:00Z") / 1000);
    expect(storage.getItem("oidc.id_token")).toBeNull();
    expect(storage.getItem("oidc.claims")).toBeNull();
  });

  test("候选票隔离：未注册重签器时原始续期票绝不落会话，旧票余期内继续用", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.exp": String(Date.parse("2026-05-28T00:04:00Z") / 1000),
    });
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      renewalEnabled: async () => true,
      silentRenew: async () => ({ kind: "renewed", accessToken: "raw-candidate", expiresIn: 3600, idToken: null }),
      // 显式 undefined——模块级注册器对此测试不可见即未注册路径
      renewalCapture: () => null,
    });

    await expect(auth.refresh()).resolves.toBe(ACCESS_WITH_SUB);
    expect(storage.getItem("oidc.access_token")).toBe(ACCESS_WITH_SUB);
  });

  test("重签 failed：新票不落盘不跳转，旧票余期内返回旧票", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.exp": String(Date.parse("2026-05-28T00:04:00Z") / 1000),
    });
    const navigations: string[] = [];
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      renewalEnabled: async () => true,
      silentRenew: async () => ({ kind: "renewed", accessToken: "raw-candidate", expiresIn: 3600, idToken: null }),
      renewalCapture: () => ({ current: () => true, rescope: async () => ({ kind: "failed" }) }),
      navigate: (url) => navigations.push(url),
    });

    await expect(auth.refresh()).resolves.toBe(ACCESS_WITH_SUB);
    expect(storage.getItem("oidc.access_token")).toBe(ACCESS_WITH_SUB);
    expect(navigations).toEqual([]);
  });

  test("重签抛异常等同 failed", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.exp": String(Date.parse("2026-05-28T00:04:00Z") / 1000),
    });
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      renewalEnabled: async () => true,
      silentRenew: async () => ({ kind: "renewed", accessToken: "raw-candidate", expiresIn: 3600, idToken: null }),
      renewalCapture: () => ({ current: () => true, rescope: async () => { throw new Error("network"); } }),
    });

    await expect(auth.refresh()).resolves.toBe(ACCESS_WITH_SUB);
    expect(storage.getItem("oidc.access_token")).toBe(ACCESS_WITH_SUB);
  });

  test("重签失败且旧票已耗尽：安全退场到登录", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.exp": String(Date.parse("2026-05-28T00:01:00Z") / 1000),
    });
    const navigations: string[] = [];
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:04:30Z"),
      renewalEnabled: async () => true,
      silentRenew: async () => ({ kind: "renewed", accessToken: "raw-candidate", expiresIn: 3600, idToken: null }),
      renewalCapture: () => ({ current: () => true, rescope: async () => ({ kind: "failed" }) }),
      navigate: (url) => navigations.push(url),
    });

    await auth.refresh().catch(() => null);
    expect(storage.getItem("oidc.access_token")).not.toBe("raw-candidate");
  });

  test("IdP 明确要求登录（login_required）时清空 session 并跳到 login", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.id_token": "stale-id-token",
      "oidc.exp": String(Date.parse("2026-05-28T00:04:00Z") / 1000),
      "oidc.claims": JSON.stringify({ email: "legacy@example.test" }),
    });
    const navigations: string[] = [];
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      currentPath: () => "/workbooks/alpha?tab=grid",
      navigate: (url) => navigations.push(url),
      renewalEnabled: async () => true,
      renewalCapture: () => ({ current: () => true, rescope: async () => ({ kind: "failed" }) }),
      silentRenew: async () => ({ kind: "login_required" }),
    });

    await expect(auth.refresh()).resolves.toBeNull();

    expect(storage.getItem("oidc.access_token")).toBeNull();
    expect(storage.getItem("oidc.id_token")).toBeNull();
    expect(storage.getItem("oidc.exp")).toBeNull();
    expect(storage.getItem("oidc.claims")).toBeNull();
    expect(navigations).toEqual(["/auth/login?returnTo=%2Fworkbooks%2Falpha%3Ftab%3Dgrid"]);
  });

  test("网络类失败（无 error 码）旧票余期内：不清会话不跳转，返回旧票留给下周期重试", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.exp": String(Date.parse("2026-05-28T00:04:00Z") / 1000),
    });
    const navigations: string[] = [];
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      currentPath: () => "/workbooks/alpha",
      navigate: (url) => navigations.push(url),
      renewalEnabled: async () => true,
      renewalCapture: () => ({ current: () => true, rescope: async () => ({ kind: "failed" }) }),
      silentRenew: async () => ({ kind: "transient", reason: "iframe_timeout" }),
    });

    // 旧票还有 4 分钟余期：返回旧票，会话保留，零跳转
    await expect(auth.refresh()).resolves.toBe(ACCESS_WITH_SUB);
    expect(storage.getItem("oidc.access_token")).toBe(ACCESS_WITH_SUB);
    expect(navigations).toEqual([]);
  });

  test("网络类失败且旧票已耗尽：才清会话跳转（跳转前先跑内容保全钩子）", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.exp": String(Date.parse("2026-05-28T00:01:00Z") / 1000),
    });
    const navigations: string[] = [];
    let preserved = 0;
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:02:00Z"), // 已过期 1 分钟
      currentPath: () => "/workbooks/alpha",
      navigate: (url) => navigations.push(url),
      renewalEnabled: async () => true,
      renewalCapture: () => ({ current: () => true, rescope: async () => ({ kind: "failed" }) }),
      silentRenew: async () => ({ kind: "transient", reason: "token_exchange_network" }),
    });
    const { registerSessionPreserver } = await import("./auth");
    registerSessionPreserver(() => { preserved += 1; });

    await expect(auth.refresh()).resolves.toBeNull();
    expect(storage.getItem("oidc.access_token")).toBeNull();
    expect(navigations).toEqual(["/auth/login?returnTo=%2Fworkbooks%2Falpha"]);
    expect(preserved).toBeGreaterThan(0);
  });

  test("silent refresh 返回空用户时也清空 session 并跳到 login", async () => {
    const storage = memoryStorage({
      "oidc.access_token": ACCESS_WITH_SUB,
      "oidc.id_token": "stale-id-token",
      "oidc.exp": String(Date.parse("2026-05-28T00:04:00Z") / 1000),
      "oidc.claims": JSON.stringify({ email: "legacy@example.test" }),
    });
    const navigations: string[] = [];
    const auth = createAuthClient({
      storage,
      now: () => new Date("2026-05-28T00:00:00Z"),
      currentPath: () => "/workbooks/alpha",
      navigate: (url) => navigations.push(url),
      renewalEnabled: async () => true,
      renewalCapture: () => ({ current: () => true, rescope: async () => ({ kind: "failed" }) }),
      silentRenew: async () => ({ kind: "login_required" }),
    });

    await expect(auth.refresh()).resolves.toBeNull();

    expect(storage.getItem("oidc.access_token")).toBeNull();
    expect(storage.getItem("oidc.id_token")).toBeNull();
    expect(storage.getItem("oidc.claims")).toBeNull();
    expect(navigations).toEqual(["/auth/login?returnTo=%2Fworkbooks%2Falpha"]);
  });

  test("JJI-021 logout 先清理本地与 OIDC 会话，再请求 IdP 退出", async () => {
    const storage = memoryStorage({
      "workspace.books.v1": "previous",
      "oidc.access_token": "access-token",
      "oidc.id_token": "legacy-id-token",
      "oidc.exp": "1893456000",
      "oidc.claims": JSON.stringify({ email: "legacy@example.test" }),
    });
    const calls: string[] = [];
    const auth = createAuthClient({
      storage,
      userManager: {
        async getUser() {
          return { id_token: "id-token" };
        },
        async removeUser() {
          expect(storage.getItem("oidc.access_token")).toBeNull();
          expect(storage.getItem("workspace.books.v1")).toBeNull();
          calls.push("local");
        },
        async signoutRedirect(args) {
          expect(args?.id_token_hint).toBe("id-token");
          calls.push("idp");
        },
      },
    });

    await auth.logout();

    expect(storage.getItem("oidc.access_token")).toBeNull();
    expect(storage.getItem("oidc.id_token")).toBeNull();
    expect(storage.getItem("oidc.exp")).toBeNull();
    expect(storage.getItem("oidc.claims")).toBeNull();
    expect(calls).toEqual(["local", "idp"]);
  });

  for (const action of ["logout", "switchAccount"] as const) {
    test(`explicit ${action} retires the initiating transport before asynchronous account cleanup`, async () => {
      const storage = memoryStorage({ "oidc.access_token": "fixture-session", "oidc.exp": "1893456000" });
      const shared = memoryStorage();
      const tab = createBrowserTabSession({ shared: () => shared, tab: () => storage, revision: () => "fixture-revision" });
      const calls: string[] = [];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      tab.subscribe(() => {
        calls.push("transport");
        expect(storage.getItem("oidc.access_token")).toBeNull();
      }, { beforeCleanup: true });
      tab.subscribe(() => { calls.push("remote-only"); });
      const auth = createAuthClient({
        storage, tabSession: tab,
        navigate: (url) => { calls.push(url); },
        userManager: {
          async getUser() {
            calls.push("getUser");
            entered.resolve();
            await release.promise;
            return null;
          },
          async removeUser() {
            calls.push("removeUser");
          },
          async signoutRedirect() { calls.push("idp-signout"); },
        },
      });

      const ending = auth[action]();
      try {
        await entered.promise;
        expect(calls).toEqual(["transport", "getUser"]);
        expect(auth.getToken()).toBeNull();
        expect(tab.check()).toBe(false);
        expect(shared.getItem("ck.session.revision.v1")).toBe("retired:fixture-revision");
      } finally {
        release.resolve();
        await ending;
      }
      expect(calls).toEqual(["transport", "getUser", "removeUser", "idp-signout"]);
    });
  }

  test("explicit account change completes the standard sign-out flow before another sign-in", async () => {
    const storage = memoryStorage({ "oidc.access_token": "fixture-session", "oidc.exp": "1893456000" });
    const events: string[] = [];
    const client = createAuthClient({ storage, navigate: () => { events.push("navigation"); },
      userManager: {
        async removeUser() { expect(storage.getItem("oidc.access_token")).toBeNull(); events.push("local-end"); },
        async signoutRedirect() { events.push("provider-end"); },
        async signinRedirect() { events.push("sign-in"); },
      },
    });
    await client.switchAccount();
    expect(client.getSession()).toBeNull();
    expect(events).toEqual(["local-end", "provider-end"]);
  });

  test("JJI-021 ma_hono 缺少 end_session_endpoint 时留在已退出的登录页", async () => {
    const storage = memoryStorage({ "oidc.access_token": "access-token", "oidc.exp": "1893456000" });
    const navigations: string[] = [];
    const auth = createAuthClient({
      storage,
      navigate: (url) => navigations.push(url),
      userManager: {
        async signoutRedirect() {
          throw new Error("No end session endpoint");
        },
      },
    });

    await expect(auth.logout()).resolves.toBeUndefined();
    expect(auth.getToken()).toBeNull();
    expect(navigations).toEqual(["/auth/login?signedOut=1"]);
  });

  test("account change uses a fresh top-level sign-in and the default workspace after sign-out", async () => {
    const storage = memoryStorage({ "oidc.access_token": "fixture-session", "oidc.exp": "1893456000" });
    const shared = memoryStorage();
    const tab = createBrowserTabSession({ shared: () => shared, tab: () => storage, revision: () => crypto.randomUUID() });
    const events: string[] = [];
    let state: unknown;
    const renewed = fakeJwt({ sub: "new-fixture", exp: 1893456000, name: "Renewed fixture" });
    const auth = createAuthClient({ storage, tabSession: tab,
      renewalEnabled: async () => true,
      silentRenew: async subject => {
        expect(subject).toBe("new-fixture");
        return { kind: "renewed", accessToken: renewed, expiresIn: 3600, idToken: null };
      },
      renewalCapture: (_token, subject) => {
        expect(subject).toBe("new-fixture");
        return { current: () => true, rescope: async () => ({ kind: "ok", accessToken: renewed, expiresIn: 3600 }) };
      },
      currentPath: () => "/w/example/settings", navigate: url => events.push(url),
      userManager: {
        async removeUser() { events.push("local-end"); },
        async signoutRedirect() { events.push("provider-end"); },
        async signinRedirect(args) { expect(args?.prompt).toBe("login"); expect(args?.state).toEqual({ returnTo: "/" }); state = args?.state; events.push("sign-in"); },
        async signinRedirectCallback() { return { state, access_token: fakeJwt({ sub: "new-fixture" }), expires_at: 1893456000 }; },
      },
    });
    await auth.switchAccount();
    expect(auth.getSession()).toBeNull();
    expect(events).toEqual(["local-end", "provider-end"]);
    expect(tab.requiresExplicitLogin()).toBe(true);
    await auth.login("/", { explicitAfterRemoteEnd: true });
    expect(events).toEqual(["local-end", "provider-end", "sign-in"]);
    expect(await auth.handleCallback("https://app.example.test/auth/callback?code=fixture&state=fixture")).toEqual({ ok: true, returnTo: "/" });
    expect(parseUserFromToken(auth.getToken())?.subject).toBe("new-fixture");
    expect(tab.requiresExplicitLogin()).toBe(false);
    expect(await auth.refresh({ force: true })).toBe(renewed);
    expect(parseUserFromToken(auth.getToken())?.subject).toBe("new-fixture");
    const reloaded = createBrowserTabSession({ shared: () => shared, tab: () => storage, revision: () => crypto.randomUUID() });
    expect(reloaded.check()).toBe(false);
    expect(reloaded.requiresExplicitLogin()).toBe(false);
  });

  test("an incomplete explicit change requires a deliberate sign-in on newly opened or reloaded pages", async () => {
    const shared = memoryStorage();
    const previous = memoryStorage();
    const previousTab = createBrowserTabSession({ shared: () => shared, tab: () => previous, revision: () => crypto.randomUUID() });
    const previousAuth = createAuthClient({ storage: previous, tabSession: previousTab,
      navigate: () => {}, userManager: { async signoutRedirect() {} },
    });
    await previousAuth.switchAccount();
    const newStorage = memoryStorage();
    const createNewTab = () => createBrowserTabSession({ shared: () => shared, tab: () => newStorage, revision: () => crypto.randomUUID() });
    let redirects = 0;
    const createNewAuth = (tabSession: ReturnType<typeof createNewTab>) => createAuthClient({ storage: newStorage, tabSession,
      userManager: { async signinRedirect(args) { expect(args?.prompt).toBe("login"); redirects++; } },
    });
    const newTab = createNewTab();
    expect(newTab.requiresExplicitLogin()).toBe(true);
    await expect(createNewAuth(newTab).login("/")).rejects.toThrow("explicit_signin_required");
    expect(redirects).toBe(0);
    // Returning to the application without finishing the interactive login
    // still requires a deliberate action, including a full document reload.
    const reload = createNewAuth(createNewTab());
    await expect(reload.login("/")).rejects.toThrow("explicit_signin_required");
    expect(redirects).toBe(0);
    await reload.login("/", { explicitAfterRemoteEnd: true });
    expect(redirects).toBe(1);
  });

  test("JJI-021 切换账号时已在途的静默刷新不会恢复旧令牌", async () => {
    const storage = memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": "1800" });
    const reply = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let removals = 0;
    const auth = createAuthClient({
      storage, now: () => new Date(1700 * 1000), renewalEnabled: async () => true,
      renewalCapture: () => ({ current: () => true, rescope: async () => ({kind: "failed"}) }),
      silentRenew: async () => { entered.resolve(); await reply.promise; return {kind:"login_required"}; },
      userManager: { async removeUser() { removals++; } },
    });
    const refresh = auth.refresh();
    await entered.promise; await auth.switchAccount(); reply.resolve();
    await expect(refresh).resolves.toBeNull();
    expect(auth.getToken()).toBeNull();
    expect(removals).toBe(1);
  });

  test("未登录访问业务路由时跳到 login 并保留 returnTo", () => {
    const navigations: string[] = [];
    const auth = createAuthClient({
      storage: memoryStorage(),
      currentPath: () => "/workbooks/alpha?tab=grid",
      navigate: (url) => navigations.push(url),
    });

    expect(auth.requireAuthenticatedRoute()).toBe(false);

    expect(navigations).toEqual(["/auth/login?returnTo=%2Fworkbooks%2Falpha%3Ftab%3Dgrid"]);
  });

  test("login 通过 OIDC client 发起 redirect 并携带 returnTo state", async () => {
    let redirectArgs: unknown;
    const auth = createAuthClient({
      storage: memoryStorage(),
      currentPath: () => "/workbooks/alpha",
      userManager: {
        async signinRedirect(args: unknown) {
          redirectArgs = args;
        },
      },
    });

    selectLocale("en");
    try {
      await auth.login();

      expect(redirectArgs).toEqual({ state: { returnTo: "/workbooks/alpha" }, ui_locales: "en-US" });
    } finally {
      selectLocale("zh");
    }
  });

  test("已登录访问 login 时不再发起 OIDC redirect，直接回 returnTo", async () => {
    const navigations: string[] = [];
    let signinCalled = false;
    const auth = createAuthClient({
      storage: memoryStorage({
        "oidc.access_token": "access-token",
        "oidc.exp": "1893456000",
      }),
      now: () => new Date("2026-05-28T00:00:00Z"),
      currentPath: () => "/auth/login?returnTo=%2Fworkbooks",
      navigate: (url) => navigations.push(url),
      userManager: {
        async signinRedirect() {
          signinCalled = true;
        },
      },
    });

    await auth.login("/workbooks");

    expect(signinCalled).toBe(false);
    expect(navigations).toEqual(["/workbooks"]);
  });

  test("login 的 returnTo 若仍是 auth 路由则回首页", async () => {
    const redirectArgs: { state?: { returnTo?: string } }[] = [];
    const auth = createAuthClient({
      storage: memoryStorage(),
      currentPath: () => "/auth/login?returnTo=%2F",
      userManager: {
        async signinRedirect(args) {
          redirectArgs.push(args ?? {});
        },
      },
    });

    await auth.login("/auth/login?returnTo=%2F");

    expect(redirectArgs).toEqual([{ state: { returnTo: "/" }, ui_locales: "zh-CN" }]);
  });
});

describe("parseUserFromToken", () => {
  test("JJI-022 从 token 解析 sub / email / name / display_name 身份 claim", () => {
    const token = unsignedJwt({ sub: "user:ada", email: "ada@example.test", name: "Ada", display_name: "艾达" });

    expect(parseUserFromToken(token)).toEqual({
      subject: "user:ada",
      email: "ada@example.test",
      name: "Ada",
      oidcDisplayName: "艾达",
    });
  });

  test("缺失的 claim 不写入（保持 undefined）", () => {
    const token = unsignedJwt({ sub: "user:ada", email: "ada@example.test" });

    expect(parseUserFromToken(token)).toEqual({
      subject: "user:ada",
      email: "ada@example.test",
    });
  });

  test("无法解析时返回 null（不抛）", () => {
    expect(parseUserFromToken(null)).toBeNull();
    expect(parseUserFromToken("not-a-jwt")).toBeNull();
  });

  test("JJI-022 从同一账号的 OIDC profile 补齐名称，忽略旧账号的 profile", async () => {
    const auth = createAuthClient({
      storage: memoryStorage(),
      userManager: {
        async getUser() {
          return { profile: { sub: "ada", display_name: "艾达", name: "Ada" } };
        },
      },
    });

    await expect(auth.getUserClaims(unsignedJwt({ sub: "ada", email: "ada@example.test" }))).resolves.toEqual({
      subject: "ada",
      email: "ada@example.test",
      name: "Ada",
      oidcDisplayName: "艾达",
    });
    await expect(auth.getUserClaims(unsignedJwt({ sub: "bea" }))).resolves.toEqual({ subject: "bea" });
  });
});

describe("whole-chain renewal coordination", () => {
  const storageFor = () => memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": String(Date.now() / 1000 + 240) });
  test("off and config failure never enter the iframe", async () => {
    for (const enabled of [async () => false, async (): Promise<boolean> => { throw Error("offline"); }]) {
      let iframes = 0;
      const client = createAuthClient({ storage: storageFor(), renewalEnabled: enabled,
        renewalCapture: () => ({ current: () => true, rescope: async () => ({kind:"failed"}) }),
        silentRenew: async () => { iframes++; return {kind:"login_required"}; },
      });
      expect(await client.refresh()).toBe(ACCESS_WITH_SUB); expect(iframes).toBe(0);
    }
  });
  test("two callers share iframe; a workspace change during iframe invalidates both before exchange", async () => {
    let release!: () => void, entered!: () => void, iframes=0, exchanges=0;
    const started = new Promise<void>(resolve => { entered=resolve; });
    const gate = new Promise<void>(resolve => { release=resolve; });
    const storage = storageFor();
    const client = createAuthClient({ storage, renewalEnabled: async () => true,
      renewalCapture: () => ({current:()=>true, rescope:async()=>{exchanges++;return {kind:"failed"};}}),
      silentRenew: async () => { iframes++; entered(); await gate; return {kind:"renewed",accessToken:"candidate",expiresIn:300,idToken:null}; }
    });
    const first=client.refresh(), second=client.refresh();
    await started; invalidateRenewal(); release();
    expect(await Promise.all([first, second])).toEqual([null,null]);
    expect([iframes,exchanges]).toEqual([1,0]); expect(storage.getItem("oidc.access_token")).toBe(ACCESS_WITH_SUB);
  });
  test("logout while authentication is pending cannot repopulate session", async () => {
    let release!: () => void, entered!: () => void;
    const started=new Promise<void>(r=>{entered=r;}); const gate=new Promise<void>(r=>{release=r;});
    const storage=storageFor();
    const client=createAuthClient({ storage, navigate:()=>{}, renewalEnabled:async()=>true,
      silentRenew:async()=>({kind:"renewed",accessToken:"candidate",expiresIn:300,idToken:null}),
      renewalCapture:()=>({current:()=>true,rescope:async()=>{entered();await gate;return {kind:"ok",accessToken:"late",expiresIn:300};}})
    });
    const pending=client.refresh(); await started; await client.logout(); release();
    expect(await pending).toBeNull(); expect(storage.getItem("oidc.access_token")).toBeNull();
  });
  test("scope rejection suppresses future iframe attempts across 60s polls", async () => {
    let now=Date.now(), iframes=0;
    const client=createAuthClient({ storage:storageFor(), now:()=>new Date(now), renewalEnabled:async()=>true,
      silentRenew:async()=>{iframes++;return {kind:"renewed",accessToken:"candidate",expiresIn:300,idToken:null};},
      renewalCapture:()=>({current:()=>true,rescope:async()=>({kind:"rejected"})})
    });
    await client.refresh(); now+=60000; await client.refresh(); expect(iframes).toBe(1);
  });
});

test("到期重新登录保留完整编辑器地址，回调拒绝外站和协议相对地址", async () => {
  const path = "/w/beta/wb/book?record=a%2Fb&view=grid#row-3";
  const storage = memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": "1" });
  let loginUrl = "";
  const expired = createAuthClient({
    storage, currentPath: () => path, navigate: url => { loginUrl = url; },
    renewalEnabled: async () => false,
  });
  await expired.refresh();
  const url = new URL(loginUrl, "https://app.example.test");
  expect(url.pathname).toBe("/auth/login");
  let state: unknown;
  const auth = createAuthClient({
    storage, now: () => new Date("2026-12-11"),
    userManager: {
      async signinRedirect(args) { state = args?.state; },
      async signinRedirectCallback() {
        return { access_token: ACCESS_WITH_SUB, expires_at: 1893456000, state };
      },
    },
  });
  await auth.login(url.searchParams.get("returnTo") ?? "/");
  const callback = () => auth.handleCallback("https://app.example.test/auth/callback?code=x&state=y");
  expect(await callback()).toEqual({ ok: true, returnTo: path });
  for (const returnTo of ["https://outside.invalid/x", "//outside.invalid/x", undefined]) {
    state = { returnTo };
    expect(await callback()).toEqual({ ok: true, returnTo: "/" });
  }
});

test("结账验证使用交互登录，即使本地会话有效也重新取票并返回设置页", async () => {
  const path = "/w/example/admin?tab=billing#checkout";
  let redirect: unknown;
  const auth = createAuthClient({
    storage: memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": "1893456000" }),
    now: () => new Date("2026-12-13"),
    currentPath: () => path,
    userManager: {
      async signinRedirect(args) { redirect = args; },
    },
  });
  await auth.login(undefined, { force: true });
  expect(redirect).toMatchObject({ prompt: "login", state: { returnTo: path } });
});

test("activation replaces the previous identity and rejects a different account before startup", async () => {
  const storage = memoryStorage({ "oidc.access_token": "old", "oidc.exp": "1893456000" });
  const nonce = crypto.randomUUID();
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nonce + ":new"));
  const activation = nonce + "." + btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  let state: unknown;
  let sub = "old";
  const auth = createAuthClient({ storage, userManager: {
    async signinRedirect(args) { expect(args?.prompt).toBe("login"); state = args?.state; },
    async signinRedirectCallback() { return { state, access_token: fakeJwt({ sub }), expires_at: 1893456000 }; },
  } });
  await auth.login("/", { activation });
  expect(storage.getItem("oidc.access_token")).toBeNull();
  const callback = "https://app.example.test/auth/callback?code=abc&state=xyz";
  expect(await auth.handleCallback(callback)).toEqual({ ok: false, error: "activation_account_mismatch", activationRetry: activation });
  expect(storage.getItem("oidc.access_token")).toBeNull();
  sub = "new";
  expect(await auth.handleCallback(callback)).toEqual({ ok: true, returnTo: "/" });
  expect(auth.getToken()).toBe(fakeJwt({ sub }));
});


test("browser retirement cancels pending renewal without another remote logout", async () => {
  const shared = memoryStorage();
  const storage = memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": String(Date.now() / 1000 + 240) });
  const tabSession = createBrowserTabSession({ shared: () => shared, tab: () => storage, revision: () => "receiver" });
  const sender = createBrowserTabSession({ shared: () => shared, tab: () => memoryStorage(), revision: () => "sender" });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let remoteLogout = 0;
  const client = createAuthClient({ storage, tabSession, navigate: () => {},
    userManager: { async signoutRedirect() { remoteLogout++; } }, renewalEnabled: async () => true,
    silentRenew: async () => ({ kind: "renewed", accessToken: "fixture", expiresIn: 300, idToken: null }),
    renewalCapture: () => ({ current: () => true, rescope: async () => { entered.resolve(); await release.promise; return { kind: "ok", accessToken: "late-fixture", expiresIn: 300 }; } }),
  });
  const pending = client.refresh();
  await entered.promise;
  sender.endHere();
  expect(tabSession.check()).toBe(true);
  release.resolve();
  expect(await pending).toBeNull();
  expect(client.getToken()).toBeNull();
  expect(remoteLogout).toBe(0);
  expect(shared.length).toBe(1);
});

test("a retired sign-in callback is discarded, including when a new local login already finished", async () => {
  const shared = memoryStorage(), storage = memoryStorage();
  const tabSession = createBrowserTabSession({ shared: () => shared, tab: () => storage, revision: () => "receiver" });
  const sender = createBrowserTabSession({ shared: () => shared, tab: () => memoryStorage(), revision: () => "sender" });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let callbacks = 0;
  const fresh = fakeJwt({ sub: "new-fixture" });
  const client = createAuthClient({ storage, tabSession, userManager: {
    async signinRedirect() {},
    async signinRedirectCallback() {
      if (++callbacks === 1) { started.resolve(); await release.promise; return { access_token: ACCESS_WITH_SUB, expires_in: 3600 }; }
      return { access_token: fresh, expires_in: 3600 };
    },
  } });
  await client.login("/");
  const pending = client.handleCallback("https://app.example.test/auth/callback?code=old-fixture&state=old-fixture");
  await started.promise;
  sender.endHere();
  expect(tabSession.check()).toBe(true);
  await client.login("/", { force: true, explicitAfterRemoteEnd: true });
  expect(await client.handleCallback("https://app.example.test/auth/callback?code=new-fixture&state=new-fixture")).toEqual({ ok: true, returnTo: "/" });
  release.resolve();
  expect(await pending).toEqual({ ok: false, error: "session_ended_elsewhere" });
  expect(client.getToken()).toBe(fresh);
  expect(shared.length).toBe(2);
  expect(shared.getItem("ck.session.revision.v1")).toBe("retired:receiver");
  expect(shared.getItem("ck.session.confirmed-login.v1")).toBe("retired:receiver");
});


test("ordinary expiry and recovery remain local to the current browser tab", async () => {
  const shared = memoryStorage(), storage = memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": "1" });
  const peerStorage = memoryStorage({ "oidc.access_token": ACCESS_WITH_SUB, "oidc.exp": "1893456000" });
  const tabSession = createBrowserTabSession({ shared: () => shared, tab: () => storage, revision: () => "current" });
  const peer = createBrowserTabSession({ shared: () => shared, tab: () => peerStorage, revision: () => "peer" });
  const client = createAuthClient({ storage, tabSession, navigate: () => {}, renewalEnabled: async () => false });
  expect(await client.refresh()).toBeNull();
  expect(shared.length).toBe(0);
  expect(peer.check()).toBe(false);
  expect(peerStorage.getItem("oidc.access_token")).toBe(ACCESS_WITH_SUB);
});
