import { startupTiming } from "../middleware/startup-timing";
import { Hono } from "hono";
import { HttpError, TokenExchangeBodyError } from "../http-error";
import type { AppBindings } from "../hono-types";
import { env } from "../env";
import { resolveOidcUpstreamTimeoutMs } from "../oidc/upstream-fetch";

export type OidcTokenAuthMethod = "client_secret_basic" | "client_secret_post";

export type OidcTokenExchangeOptions = {
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  tokenAuthMethod?: OidcTokenAuthMethod;
  /** 上游 IdP 请求超时（毫秒）；缺省走 OIDC_UPSTREAM_TIMEOUT_MS（默认 15000）。 */
  upstreamTimeoutMs?: number;
  fetch?: typeof fetch;
};

export type OidcOpsBrowserProxyOptions = {
  tokenEndpoint: string;
  jwksUrl: string;
  /** RFC 7009 撤销端点；登出时代理 ops SPA 的 access/refresh token 撤销。 */
  revokeEndpoint?: string;
  /** 可选硬绑定；未配置时仍由上游 IdP 校验 public client、redirect URI 与 PKCE。 */
  clientId?: string;
  /** 上游 IdP 请求超时（毫秒）；缺省走 OIDC_UPSTREAM_TIMEOUT_MS（默认 15000）。 */
  upstreamTimeoutMs?: number;
  fetch?: typeof fetch;
};

/** 上游失败脱敏分类：只暴露枚举与状态码，不回显凭据、code 或上游响应体。 */
export type OidcUpstreamFailureReason = "timeout" | "network" | "invalid_json" | "upstream_status";

// AbortSignal.timeout 触发时 fetch 以 TimeoutError 拒绝；测试桩可能直接抛
// TimeoutError/AbortError 而不消费 signal，两者都归为 timeout，其余网络层异常归 network。
function classifyUpstreamError(err: unknown, signal: AbortSignal): "timeout" | "network" {
  if (signal.aborted) return "timeout";
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return "network";
}

function isValidJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// 响应头已到但读取 body 时断流/超时：SyntaxError 才归 invalid_json，
// abort 与传输错误按 classifyUpstreamError 归 timeout / network，不误报为 JSON 错误。
function classifyBodyReadError(err: unknown, signal: AbortSignal): OidcUpstreamFailureReason {
  if (err instanceof SyntaxError) return "invalid_json";
  return classifyUpstreamError(err, signal);
}

export function createOidcTokenExchangeFromEnv(): OidcTokenExchangeOptions | undefined {
  if (!env.OIDC_CLIENT_ID || !env.OIDC_CLIENT_SECRET || !env.OIDC_TOKEN_ENDPOINT) return undefined;

  return {
    clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET,
    tokenEndpoint: env.OIDC_TOKEN_ENDPOINT,
    tokenAuthMethod: env.OIDC_TOKEN_AUTH_METHOD,
    upstreamTimeoutMs: env.OIDC_UPSTREAM_TIMEOUT_MS,
  };
}

export function createOidcOpsBrowserProxyFromEnv(): OidcOpsBrowserProxyOptions | undefined {
  if (!env.OIDC_TOKEN_ENDPOINT || !env.OIDC_JWKS_URL) return undefined;
  return {
    tokenEndpoint: env.OIDC_TOKEN_ENDPOINT,
    jwksUrl: env.OIDC_JWKS_URL,
    revokeEndpoint: env.OIDC_REVOKE_ENDPOINT ?? `${env.OIDC_ISSUER}/revoke`,
    upstreamTimeoutMs: env.OIDC_UPSTREAM_TIMEOUT_MS,
    ...(env.OIDC_OPS_CLIENT_ID ? { clientId: env.OIDC_OPS_CLIENT_ID } : {}),
  };
}

export function createAuthRoutes(
  options?: OidcTokenExchangeOptions,
  opsBrowser?: OidcOpsBrowserProxyOptions,
): Hono<AppBindings> {
  const routes = new Hono<AppBindings>();

  routes.post("/api/auth/token", startupTiming, async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!options) {
      throw new HttpError(501, "oidc-token-exchange-not-configured", "OIDC token exchange is not configured");
    }

    const params = new URLSearchParams(await c.req.text());
    if (!params.get("code")?.trim()) {
      throw new HttpError(400, "oidc-token-code-required", "Authorization code is required");
    }

    params.delete("client_id");
    params.delete("client_secret");

    const tokenAuthMethod = options.tokenAuthMethod ?? "client_secret_basic";
    const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
    if (tokenAuthMethod === "client_secret_post") {
      params.set("client_id", options.clientId);
      params.set("client_secret", options.clientSecret);
    } else {
      headers.set("authorization", `Basic ${btoa(`${options.clientId}:${options.clientSecret}`)}`);
    }

    // 一次性 authorization code：超时或网络失败只抛 502，绝不自动重试。
    const signal = AbortSignal.timeout(resolveOidcUpstreamTimeoutMs(env.OIDC_UPSTREAM_TIMEOUT_MS, options.upstreamTimeoutMs));
    let upstream: Response;
    try {
      upstream = await (options.fetch ?? fetch)(options.tokenEndpoint, {
        method: "POST",
        headers,
        body: params.toString(),
        signal,
      });
    } catch (err) {
      throw new HttpError(502, "oidc-token-exchange-failed", "OIDC token exchange failed", {
        reason: classifyUpstreamError(err, signal),
      });
    }

    if (!upstream.ok) {
      throw new HttpError(502, "oidc-token-exchange-failed", "OIDC token exchange failed", {
        reason: "upstream_status",
        upstreamStatus: upstream.status,
      });
    }
    let body: unknown;
    try {
      body = await upstream.json();
    } catch (err) {
      throw new TokenExchangeBodyError(classifyBodyReadError(err, signal), upstream.status);
    }
    if (body === null) {
      throw new TokenExchangeBodyError("invalid_json", upstream.status);
    }

    if (typeof body === "object" && !Array.isArray(body)) {
      const { refresh_token: _refreshToken, ...browserTokenResponse } = body as Record<string, unknown>;
      return c.json(browserTokenResponse, upstream.status as never);
    }

    return c.json(body, upstream.status as never);
  });

  routes.get("/api/auth/ops/jwks", async (c) => {
    if (!opsBrowser) {
      throw new HttpError(501, "oidc-ops-proxy-not-configured", "Operations OIDC proxy is not configured");
    }
    const signal = AbortSignal.timeout(resolveOidcUpstreamTimeoutMs(env.OIDC_UPSTREAM_TIMEOUT_MS, opsBrowser.upstreamTimeoutMs));
    let upstream: Response;
    try {
      upstream = await (opsBrowser.fetch ?? fetch)(opsBrowser.jwksUrl, {
        headers: { accept: "application/json" },
        signal,
      });
    } catch (err) {
      throw new HttpError(502, "oidc-ops-jwks-failed", "Operations OIDC JWKS request failed", {
        reason: classifyUpstreamError(err, signal),
      });
    }
    if (!upstream.ok) {
      throw new HttpError(502, "oidc-ops-jwks-failed", "Operations OIDC JWKS request failed", {
        reason: "upstream_status",
        upstreamStatus: upstream.status,
      });
    }
    let body: string;
    try {
      body = await upstream.text();
    } catch (err) {
      throw new HttpError(502, "oidc-ops-jwks-failed", "Operations OIDC JWKS request failed", {
        reason: classifyUpstreamError(err, signal),
      });
    }
    if (!isValidJson(body)) {
      throw new HttpError(502, "oidc-ops-jwks-failed", "Operations OIDC JWKS request failed", {
        reason: "invalid_json",
      });
    }
    c.header("content-type", "application/json");
    c.header("cache-control", "public, max-age=300");
    return c.body(body);
  });

  routes.post("/api/auth/ops/token", async (c) => {
    if (!opsBrowser) {
      throw new HttpError(501, "oidc-ops-proxy-not-configured", "Operations OIDC proxy is not configured");
    }
    const params = new URLSearchParams(await c.req.text());
    if (!params.get("code")?.trim() || !params.get("code_verifier")?.trim()) {
      throw new HttpError(400, "oidc-ops-pkce-required", "Authorization code and PKCE verifier are required");
    }
    const clientId = opsBrowser.clientId ?? params.get("client_id")?.trim();
    if (!clientId) {
      throw new HttpError(400, "oidc-ops-client-required", "Operations OIDC client id is required");
    }
    params.delete("client_secret");
    params.set("client_id", clientId);
    // 一次性 authorization code：超时或网络失败只抛 502，绝不自动重试。
    const signal = AbortSignal.timeout(resolveOidcUpstreamTimeoutMs(env.OIDC_UPSTREAM_TIMEOUT_MS, opsBrowser.upstreamTimeoutMs));
    let upstream: Response;
    try {
      upstream = await (opsBrowser.fetch ?? fetch)(opsBrowser.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal,
      });
    } catch (err) {
      throw new HttpError(502, "oidc-ops-token-exchange-failed", "Operations OIDC token exchange failed", {
        reason: classifyUpstreamError(err, signal),
      });
    }
    if (!upstream.ok) {
      throw new HttpError(502, "oidc-ops-token-exchange-failed", "Operations OIDC token exchange failed", {
        reason: "upstream_status",
        upstreamStatus: upstream.status,
      });
    }
    let body: unknown;
    try {
      body = await upstream.json();
    } catch (err) {
      throw new HttpError(502, "oidc-ops-token-exchange-failed", "Operations OIDC token exchange failed", {
        reason: classifyBodyReadError(err, signal),
      });
    }
    if (body === null) {
      throw new HttpError(502, "oidc-ops-token-exchange-failed", "Operations OIDC token exchange failed", {
        reason: "invalid_json",
      });
    }
    if (typeof body === "object" && !Array.isArray(body)) {
      const { refresh_token: _refreshToken, ...browserTokenResponse } = body as Record<string, unknown>;
      return c.json(browserTokenResponse, upstream.status as never);
    }
    return c.json(body, upstream.status as never);
  });

  // RFC 7009 窄代理：ops SPA 登出撤销自己的 access/refresh token。
  // 转发令牌本体、client_id 只取服务端钉死的 OIDC_OPS_CLIENT_ID、
  // 剥离 client_secret；浏览器无法借道撤销其他 client 的令牌。
  routes.post("/api/auth/ops/revoke", async (c) => {
    if (!opsBrowser?.revokeEndpoint || !opsBrowser.clientId) {
      throw new HttpError(501, "oidc-ops-revoke-not-configured", "Operations OIDC revoke is not configured");
    }
    const params = new URLSearchParams(await c.req.text());
    if (!params.get("token")?.trim()) {
      throw new HttpError(400, "oidc-ops-token-required", "Token is required");
    }
    params.delete("client_secret");
    params.set("client_id", opsBrowser.clientId);
    const signal = AbortSignal.timeout(resolveOidcUpstreamTimeoutMs(env.OIDC_UPSTREAM_TIMEOUT_MS, opsBrowser.upstreamTimeoutMs));
    let upstream: Response;
    try {
      upstream = await (opsBrowser.fetch ?? fetch)(opsBrowser.revokeEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal,
      });
    } catch (err) {
      throw new HttpError(502, "oidc-ops-revoke-failed", "Operations OIDC revoke failed", {
        reason: classifyUpstreamError(err, signal),
      });
    }
    if (!upstream.ok) {
      throw new HttpError(502, "oidc-ops-revoke-failed", "Operations OIDC revoke failed", {
        reason: "upstream_status",
        upstreamStatus: upstream.status,
      });
    }
    // RFC 7009 成功响应为空体 200；不向上游透传任何载荷。
    return c.body(null, 200);
  });

  return routes;
}
