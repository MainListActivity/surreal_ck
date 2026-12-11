import { requestSignal, retryAfterMs, timedOut } from "./renewal-http";
/**
 * iframe 静默续期（P0，2026-12-11 dot 复核三项硬要求的手写实现）：
 *
 * 1. 父页绑定三重同时成立：message event 的 origin 精确同源、event.source 就是
 *    本次创建的 iframe 的 contentWindow、URL 内一次性 state 与本轮随机值相等——
 *    oidc-client-ts 3.5 对窗口与 state 是「其一匹配」，不满足要求，故手写。
 * 2. 换票后写会话前核身份：id_token 的 iss 必须等于配置 issuer、sub 必须等于
 *    原身份 sub、nonce 必须等于本轮发出值；缺失或换人 → identity_changed，
 *    调用方走交互登录（绝不把换人的票写进会话、不拿去重认证 WSS）。
 * 3. 强制 iframe：不使用 SDK 的 refresh_token 分支——本应用浏览器从不持有
 *    refresh token，静默通道只有 IdP 会话 + prompt=none 一条路。
 *
 * 防泄漏：拿到 postMessage 后立刻撤掉 iframe（about:blank + remove），
 * 授权码不留在 iframe 文档/历史之外的任何处；回调页本身零脚本依赖。
 */

export type SilentRenewalOutcome =
  | { kind: "renewed"; accessToken: string; expiresIn: number; idToken: string | null }
  /** IdP 明确要交互（login_required 等）或身份已换人——调用方走交互登录。 */
  | { kind: "login_required" }
  | { kind: "throttled"; retryMs: number }
  | { kind: "timeout" }
  | { kind: "upstream" }
  /** 网络抖动/超时/上游 5xx——旧票余期内可重试。 */
  | { kind: "transient"; reason: string };

export interface SilentRenewalDeps {
  issuer: string;
  clientId: string;
  audience: string;
  redirectUri: string;
  /** 服务端令牌代理（/api/auth/token）——code 换票经它，refresh_token 不存在的 world。 */
  tokenEndpoint: string;
  /** 原身份 sub——换人/缺失不得写会话。 */
  expectedSubject: string;
  uiLocales?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const randomToken = (byteLength = 32): string => {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
};

const sha256 = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return base64url(new Uint8Array(digest));
};

const decodeJwtPayload = (jwt: string): Record<string, unknown> | null => {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  } catch {
    return null;
  }
};

const LOGIN_REQUIRED_ERRORS = new Set([
  "login_required",
  "interaction_required",
  "consent_required",
  "account_selection_required",
]);

export async function silentRenewal(deps: SilentRenewalDeps): Promise<SilentRenewalOutcome> {
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const fetchFn = deps.fetchFn ?? fetch;
  const state = randomToken(24);
  const nonce = randomToken(24);
  const verifier = randomToken(48);
  const challenge = await sha256(verifier);

  const authorizeUrl = new URL(`${deps.issuer.replace(/\/+$/, "")}/authorize`);
  authorizeUrl.searchParams.set("client_id", deps.clientId);
  authorizeUrl.searchParams.set("redirect_uri", deps.redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("nonce", nonce);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("prompt", "none");
  // 与网页交互登录完全相同的参数语义（dot 复核）：extraQueryParams.audience——
  // 不是 resource。ma_hono 的 resource 只给已登记的 MCP 资源且与 profile/email
  // 互斥，用 resource 会让生产静默换码直接失败。
  authorizeUrl.searchParams.set("audience", deps.audience);
  if (deps.uiLocales) authorizeUrl.searchParams.set("ui_locales", deps.uiLocales);

  const callbackUrl = await listenForIframeCallback(authorizeUrl.toString(), state, timeoutMs, deps.signal);
  if (callbackUrl.kind === "transient") return callbackUrl;

  const params = new URL(callbackUrl.url).searchParams;
  const error = params.get("error");
  if (error !== null) {
    return LOGIN_REQUIRED_ERRORS.has(error) ? { kind: "login_required" } : { kind: "transient", reason: `authorize_error:${error}` };
  }
  const code = params.get("code");
  if (!code) return { kind: "transient", reason: "callback_missing_code" };

  // 换票（一次性 code，代理不自动重试；失败按网络类处理——下周期重来）。
  let tokenResponse: Record<string, unknown>;
  try {
    const response = await fetchFn(deps.tokenEndpoint, {
      method: "POST",
      signal: requestSignal(deps.signal, timeoutMs),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: deps.redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    if (response.status === 429) return { kind: "throttled", retryMs: retryAfterMs(response.headers.get("Retry-After")) };
    if (response.status >= 500) return {kind:"upstream"};
    if (!response.ok) return { kind: "transient", reason: `token_exchange_status:${response.status}` };
    tokenResponse = (await response.json()) as Record<string, unknown>;
  } catch (error) {
    if (timedOut(error)) return {kind:"timeout"};
    return { kind: "transient", reason: "token_exchange_network" };
  }

  const accessToken = typeof tokenResponse.access_token === "string" ? tokenResponse.access_token : null;
  const expiresIn = typeof tokenResponse.expires_in === "number" ? tokenResponse.expires_in : null;
  const idToken = typeof tokenResponse.id_token === "string" ? tokenResponse.id_token : null;
  if (!accessToken || !expiresIn) return { kind: "transient", reason: "token_response_incomplete" };

  // 身份核验（dot 硬要求，两轮）：缺一或换人 → 交互登录，绝不写会话。
  // 第一道 id_token：iss/sub/nonce/aud/exp 全核——aud 必须是本客户端，
  // exp 过期即拒（换票响应里的 id_token 居然已过期说明上游或时钟有问题）。
  if (!idToken) return { kind: "login_required" };
  const claims = decodeJwtPayload(idToken);
  if (claims === null) return { kind: "login_required" };
  const issuer = deps.issuer.replace(/\/+$/, "");
  if (claims.iss !== issuer) return { kind: "login_required" };
  if (claims.sub !== deps.expectedSubject) return { kind: "login_required" };
  if (claims.nonce !== nonce) return { kind: "login_required" };
  const aud = claims.aud;
  const audMatch = typeof aud === "string" ? aud === deps.clientId
    : Array.isArray(aud) && aud.includes(deps.clientId);
  if (!audMatch) return { kind: "login_required" };
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) return { kind: "login_required" };

  // 第二道 access token（dot 二轮）：真正写进应用并用于 WSS 重认证的是它——
  // 必须与 id_token 同一主体同一签发者，否则「id_token 正常、access token 被换
  // 主体」的注入会静默换人。任一不符：零写入、零重认证，走交互登录。
  const accessClaims = decodeJwtPayload(accessToken);
  if (accessClaims === null) return { kind: "login_required" };
  if (accessClaims.iss !== issuer) return { kind: "login_required" };
  if (accessClaims.sub !== deps.expectedSubject) return { kind: "login_required" };

  return { kind: "renewed", accessToken, expiresIn, idToken };
}

/** 创建隐藏 iframe 并等待静默回调的 postMessage——三重绑定全部在此。 */
async function listenForIframeCallback(
  authorizeUrl: string,
  expectedState: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ kind: "callback"; url: string } | { kind: "transient"; reason: string }> {
  return await new Promise((resolve) => {
    if (signal?.aborted) { resolve({kind: "transient", reason: "cancelled"}); return; }
    const iframe = document.createElement("iframe");
    iframe.style.display = "none";
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("title", "silent-renew");

    const cleanup = () => {
      signal?.removeEventListener("abort", cancel);
      window.removeEventListener("message", listener);
      clearTimeout(timer);
      // 授权码尽快离场：先导航到 about:blank 再移除，iframe 文档不滞留码。
      try {
        iframe.src = "about:blank";
      } catch {
        // 已脱离文档时忽略。
      }
      iframe.remove();
    };

    const timer = setTimeout(() => {
      cleanup();
      resolve({ kind: "transient", reason: "iframe_timeout" });
    }, timeoutMs);

    const listener = (event: MessageEvent) => {
      // 三重同时成立（dot 复核）：同源 + 本就是本轮 iframe + 一次性 state 匹配。
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as { source?: unknown; url?: unknown } | null;
      if (data === null || typeof data !== "object" || data.source !== "oidc-client" || typeof data.url !== "string") return;
      let callbackState: string | null = null;
      try {
        callbackState = new URL(data.url).searchParams.get("state");
      } catch {
        callbackState = null;
      }
      if (callbackState !== expectedState) return;

      cleanup();
      resolve({ kind: "callback", url: data.url });
    };

    const cancel = () => { cleanup(); resolve({kind: "transient", reason: "cancelled"}); };
    signal?.addEventListener("abort", cancel, { once: true });
    window.addEventListener("message", listener);
    iframe.src = authorizeUrl;
    document.body.appendChild(iframe);
  });
}
