import { OidcClient, UserManager, WebStorageStateStore } from "oidc-client-ts";
import type { SigninRedirectArgs, SigninSilentArgs, SignoutRedirectArgs, User, UserManagerSettings } from "oidc-client-ts";
import { get } from "svelte/store";
import { silentRenewal, type SilentRenewalOutcome } from "./silent-renew";
import { locale, localeTag } from "./i18n/locale";

export type AuthSession = {
  accessToken: string;
  expiresAt: number;
};

type AuthClientOptions = {
  storage?: Storage;
  now?: () => Date;
  userManager?: AuthUserManager;
  oidcClient?: Pick<OidcClient, "createSigninRequest">;
  currentPath?: () => string;
  navigate?: (url: string) => void;
  /** 静默续期执行器（默认生产手写 iframe 实现；测试注入替身）。
   * 强制 iframe 一条路——不经 SDK refresh 分支。 */
  silentRenew?: (expectedSubject: string) => Promise<SilentRenewalOutcome>;
  /** 注入续期重签器（测试隔离用）；缺省回退模块级 configureRenewalRescoper 注册。 */
  renewalRescoper?: RenewalRescoper;
};

export type AuthClient = {
  getToken(): string | null;
  getSession(): AuthSession | null;
  getUserClaims(token: string): Promise<TokenUserClaims | null>;
  isAuthenticated(): boolean;
  handleCallback(currentUrl?: string): Promise<AuthCallbackResult>;
  refresh(): Promise<string | null>;
  storeAccessToken(accessToken: string, expiresIn?: number | null): string | null;
  logout(): Promise<void>;
  switchAccount(): Promise<void>;
  createAccountSwitchUrl(): Promise<string>;
  requireAuthenticatedRoute(path?: string): boolean;
  login(returnTo?: string, options?: { force?: boolean }): Promise<void>;
};

export type AuthCallbackResult =
  | { ok: true; returnTo: string }
  | { ok: false; error: string };

type AuthUser = {
  access_token?: string;
  id_token?: string;
  expires_in?: number;
  expires_at?: number;
  profile?: unknown;
  state?: unknown;
};

type AuthUserManager = {
  getUser?(): Promise<AuthUser | null>;
  removeUser?(): Promise<void>;
  signinRedirect?(args?: Pick<SigninRedirectArgs, "state" | "ui_locales">): Promise<void>;
  signinRedirectCallback?(url?: string): Promise<AuthUser>;
  signinSilent?(args?: Pick<SigninSilentArgs, "ui_locales">): Promise<AuthUser | null>;
  signoutRedirect?(args?: Pick<SignoutRedirectArgs, "id_token_hint">): Promise<void>;
};

const ACCESS_TOKEN_KEY = "oidc.access_token";
const EXP_KEY = "oidc.exp";
const LEGACY_ID_TOKEN_KEY = "oidc.id_token";
const LEGACY_CLAIMS_KEY = "oidc.claims";
const SIGNED_OUT_URL = "/auth/login?signedOut=1";
const SWITCH_ACCOUNT_URL = "/auth/login?switchAccount=1";
const REFRESH_SKEW_MS = 5 * 60 * 1000;

/** 生产默认静默续期执行器：手写 iframe 严格绑定实现（lib/silent-renew.ts）。 */
function createBrowserSilentRenew(): ((expectedSubject: string) => Promise<SilentRenewalOutcome>) | undefined {
  if (typeof window === "undefined") return undefined;
  const env = viteEnv();
  const issuer = env.VITE_OIDC_ISSUER?.replace(/\/+$/, "");
  const clientId = env.VITE_OIDC_CLIENT_ID;
  const audience = env.VITE_OIDC_AUDIENCE;
  if (!issuer || !clientId || !audience) return undefined;
  const origin = browserOrigin();
  const tokenEndpoint = `${apiBaseUrl(env, origin)}/api/auth/token`;
  return async (expectedSubject: string) => await silentRenewal({
    issuer,
    clientId,
    audience,
    redirectUri: `${origin}/silent-callback.html`,
    tokenEndpoint,
    expectedSubject,
    uiLocales: localeTag(get(locale)),
  });
}
const OIDC_REQUEST_TIMEOUT_SECONDS = 15;

type ViteEnv = Partial<{
  VITE_API_BASE_URL: string;
  VITE_OIDC_ISSUER: string;
  VITE_OIDC_CLIENT_ID: string;
  VITE_OIDC_REDIRECT_URI: string;
  VITE_OIDC_AUDIENCE: string;
}>;

let browserManager: UserManager | undefined;

function browserStorage(): Storage | undefined {
  return typeof window === "undefined" ? undefined : window.sessionStorage;
}

function currentHref(): string {
  if (typeof window === "undefined") return "";
  return window.location.href;
}

function browserPath(): string {
  if (typeof window === "undefined") return "/";
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function browserNavigate(url: string): void {
  if (typeof window !== "undefined") window.location.assign(url);
}

function viteEnv(): ViteEnv {
  return ((import.meta as ImportMeta & { env?: ViteEnv }).env ?? {}) as ViteEnv;
}

function browserOrigin(): string {
  if (typeof window === "undefined") return "";
  return window.location.origin;
}

function apiBaseUrl(env: ViteEnv, origin: string): string {
  const base = env.VITE_API_BASE_URL?.trim();
  return base && base !== "/" ? base.replace(/\/+$/, "") : origin;
}

export function createOidcUserManagerSettings({
  env,
  origin,
  storage,
}: {
  env: ViteEnv;
  origin: string;
  storage: Storage;
}): UserManagerSettings | undefined {
  const authority = env.VITE_OIDC_ISSUER;
  const clientId = env.VITE_OIDC_CLIENT_ID;
  const redirectUri = env.VITE_OIDC_REDIRECT_URI;
  const audience = env.VITE_OIDC_AUDIENCE;

  if (!authority || !clientId || !redirectUri || !audience) return undefined;

  const issuer = authority.replace(/\/+$/, "");
  const tokenEndpoint = `${apiBaseUrl(env, origin)}/api/auth/token`;

  return {
    authority: issuer,
    client_id: clientId,
    redirect_uri: redirectUri,
    // iframe 静默续期回调（P0，2026-12-11）：独立极小静态页，不加载应用。
    // 没有它 signinSilent 会让 iframe 加载完整应用的 /auth/callback、被当普通
    // 登录回调处理，父页永远等不到 postMessage——生产续期链断在这里。
    silent_redirect_uri: `${origin}/silent-callback.html`,
    response_type: "code",
    // 浏览器从不使用 refresh_token（后端代理有意剥离，该决定保留）——
    // 不申请 offline_access，续期走 IdP 会话 + prompt=none。
    scope: "openid profile email",
    post_logout_redirect_uri: `${origin}${SIGNED_OUT_URL}`,
    automaticSilentRenew: false,
    includeIdTokenInSilentRenew: false,
    loadUserInfo: false,
    monitorSession: false,
    requestTimeoutInSeconds: OIDC_REQUEST_TIMEOUT_SECONDS,
    // Skip discovery so login can assign the IdP URL immediately. The token
    // endpoint stays on this app's confidential proxy, not the IdP.
    metadata: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: tokenEndpoint,
      jwks_uri: `${issuer}/jwks.json`,
    },
    extraQueryParams: { audience },
    userStore: new WebStorageStateStore({ store: storage }),
    stateStore: new WebStorageStateStore({ store: storage }),
  };
}

function createBrowserUserManager(): UserManager | undefined {
  if (typeof window === "undefined") return undefined;
  if (browserManager) return browserManager;

  const env = viteEnv();
  const settings = createOidcUserManagerSettings({
    env,
    origin: browserOrigin(),
    storage: window.sessionStorage,
  });
  if (!settings) return undefined;

  browserManager = new UserManager(settings);

  return browserManager;
}

function loginUrl(returnTo: string): string {
  return `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
}

function isAuthRoute(path: string): boolean {
  return path.startsWith("/auth/login") || path.startsWith("/auth/callback");
}

function clearStoredSession(storage: Storage | undefined): void {
  storage?.removeItem(ACCESS_TOKEN_KEY);
  storage?.removeItem(EXP_KEY);
  storage?.removeItem(LEGACY_ID_TOKEN_KEY);
  storage?.removeItem(LEGACY_CLAIMS_KEY);
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  return value as Record<string, unknown>;
}

function decodeBase64UrlJson(value: string): unknown {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = globalThis.atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  const payload = token?.split(".")[1];
  if (!payload) return null;

  try {
    return objectRecord(decodeBase64UrlJson(payload));
  } catch {
    return null;
  }
}

function resolveExpiresAt(user: AuthUser, now: () => Date): number | null {
  if (typeof user.expires_at === "number" && Number.isFinite(user.expires_at)) return user.expires_at;
  if (typeof user.expires_in === "number" && Number.isFinite(user.expires_in)) {
    return Math.floor(now().getTime() / 1000) + user.expires_in;
  }

  const tokenExp = decodeJwtPayload(user.access_token)?.exp;
  return typeof tokenExp === "number" && Number.isFinite(tokenExp) ? tokenExp : null;
}

function sessionProblem(user: AuthUser, now: () => Date): string | null {
  const missing: string[] = [];
  if (!user.access_token) missing.push("access_token");
  if (resolveExpiresAt(user, now) === null) missing.push("expires_at/expires_in");

  return missing.length === 0 ? null : `missing ${missing.join(", ")}`;
}

function readStoredSession(storage: Storage | undefined): AuthSession | null {
  const accessToken = storage?.getItem(ACCESS_TOKEN_KEY);
  const expiresAt = Number(storage?.getItem(EXP_KEY));
  if (!accessToken || !Number.isFinite(expiresAt)) return null;

  return { accessToken, expiresAt };
}

/** 会话即将整页跳转登录前的内容保全钩子（P0，2026-12-11）：
 * 跳转丢内存态——各功能模块注册同步快照器（写 sessionStorage 等），
 * 回签后自行恢复。同步执行、异常隔离：一个钩子失败不挡其他钩子与跳转本身。 */
type SessionPreserver = () => void;
const sessionPreservers: SessionPreserver[] = [];

/**
 * 续期重签工作区 scope（P0 修复 2026-12-11，生产实证：静默续期换回的票
 * 只带 IdP default-scope hook 的默认工作区 db/ac——当前工作区 ≠ 默认时
 * 会议/WSS 立刻 403，直连写入有进错库的风险）。
 *
 * 注册方（workspace-store）拿到续期原始票后对当前工作区重做 switch-workspace，
 * 只有 db 与当前工作区一致、ac 合法的票才允许落会话。
 */
export type RenewalRescopeResult =
  | { kind: "ok"; accessToken: string; expiresIn: number | null }
  /** 当前没有工作区上下文（启动早期）——落原始票无妨，bootstrap 会自行修正 scope。 */
  | { kind: "not-needed" }
  /** 换票失败或票不对——绝不落盘，旧票余期内继续用并重试。 */
  | { kind: "failed" };

export type RenewalRescoper = (rawAccessToken: string) => Promise<RenewalRescopeResult>;

let renewalRescoper: RenewalRescoper | null = null;

export function configureRenewalRescoper(rescoper: RenewalRescoper): void {
  renewalRescoper = rescoper;
}

export function registerSessionPreserver(preserver: SessionPreserver): void {
  sessionPreservers.push(preserver);
}

function runSessionPreservers(): void {
  for (const preserver of sessionPreservers) {
    try {
      preserver();
    } catch {
      // 隔离：保全失败不比丢内容更糟，但绝不能阻断登出跳转。
    }
  }
}

function returnToFromState(state: unknown): string {
  if (!state || typeof state !== "object") return "/";
  const returnTo = (state as { returnTo?: unknown }).returnTo;
  return typeof returnTo === "string" && returnTo.startsWith("/") ? returnTo : "/";
}

function callbackErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function persistUser(storage: Storage | undefined, user: AuthUser, now: () => Date): string | null {
  if (!user.access_token) {
    clearStoredSession(storage);
    return null;
  }

  const expiresAt = resolveExpiresAt(user, now);
  if (!expiresAt) {
    clearStoredSession(storage);
    return null;
  }

  storage?.setItem(ACCESS_TOKEN_KEY, user.access_token);
  storage?.setItem(EXP_KEY, String(expiresAt));
  storage?.removeItem(LEGACY_ID_TOKEN_KEY);
  storage?.removeItem(LEGACY_CLAIMS_KEY);

  return user.access_token;
}

function persistAccessToken(
  storage: Storage | undefined,
  accessToken: string,
  now: () => Date,
  expiresIn?: number | null,
): string | null {
  const tokenExp = decodeJwtPayload(accessToken)?.exp;
  const expiresAt =
    typeof expiresIn === "number" && Number.isFinite(expiresIn)
      ? Math.floor(now().getTime() / 1000) + expiresIn
      : typeof tokenExp === "number" && Number.isFinite(tokenExp)
        ? tokenExp
        : null;

  if (!expiresAt) {
    clearStoredSession(storage);
    return null;
  }

  storage?.setItem(ACCESS_TOKEN_KEY, accessToken);
  storage?.setItem(EXP_KEY, String(expiresAt));
  storage?.removeItem(LEGACY_ID_TOKEN_KEY);
  storage?.removeItem(LEGACY_CLAIMS_KEY);

  return accessToken;
}

export function createAuthClient(options: AuthClientOptions = {}): AuthClient {
  const resolveRescoper = (): RenewalRescoper | null => options.renewalRescoper ?? renewalRescoper;
  const storage = options.storage ?? browserStorage();
  const now = options.now ?? (() => new Date());
  const userManager = options.userManager ?? createBrowserUserManager();
  const currentPath = options.currentPath ?? browserPath;
  const navigate = options.navigate ?? browserNavigate;
  let sessionEnding = false;

  function endLocalSession(): void {
    sessionEnding = true;
    clearStoredSession(storage);
  }

  async function removeOidcUser(): Promise<void> {
    await userManager?.removeUser?.().catch(() => {});
  }

  function redirectToLogin(): void {
    navigate(loginUrl(currentPath()));
  }

  function isCurrentAuthenticated(): boolean {
    const session = readStoredSession(storage);
    return Boolean(session && session.expiresAt * 1000 > now().getTime());
  }

  return {
    getToken() {
      return storage?.getItem(ACCESS_TOKEN_KEY) ?? null;
    },
    getSession() {
      return readStoredSession(storage);
    },
    async getUserClaims(token) {
      const claims = parseUserFromToken(token);
      if (!claims?.subject) return claims;

      const user = await userManager?.getUser?.().catch(() => null);
      const profile = objectRecord(user?.profile);
      if (profile?.sub !== claims.subject) return claims;

      return { ...readUserClaims(profile), ...claims };
    },
    isAuthenticated() {
      return isCurrentAuthenticated();
    },
    async handleCallback(currentUrl = currentHref()) {
      let url: URL;
      try {
        url = new URL(currentUrl);
      } catch {
        return { ok: false, error: "OIDC callback URL is invalid" };
      }

      const callbackError = url.searchParams.get("error");
      if (callbackError) {
        return {
          ok: false,
          error: url.searchParams.get("error_description") ?? callbackError,
        };
      }

      if (!url.searchParams.has("code") || !url.searchParams.has("state")) {
        return { ok: false, error: "OIDC callback is missing code or state" };
      }

      if (!userManager?.signinRedirectCallback) {
        return { ok: false, error: "OIDC client is not configured" };
      }

      try {
        const user = (await userManager.signinRedirectCallback(currentUrl)) as User;
        const accessToken = persistUser(storage, user, now);
        if (!accessToken) {
          const problem = sessionProblem(user, now);
          return {
            ok: false,
            error: `OIDC callback did not return a complete session${problem ? `: ${problem}` : ""}`,
          };
        }

        return { ok: true, returnTo: returnToFromState(user.state) };
      } catch (error) {
        clearStoredSession(storage);
        return { ok: false, error: callbackErrorMessage(error) };
      }
    },
    async refresh() {
      const token = storage?.getItem(ACCESS_TOKEN_KEY) ?? null;
      const exp = Number(storage?.getItem(EXP_KEY));
      if (!token || !Number.isFinite(exp)) return null;

      const expiresAt = exp * 1000;
      if (expiresAt - now().getTime() > REFRESH_SKEW_MS) return token;

      const abandonToLogin = async (): Promise<null> => {
        // 整页跳转丢内存态——先给各功能模块同步快照的机会（P0 老板要求）。
        runSessionPreservers();
        clearStoredSession(storage);
        await removeOidcUser();
        redirectToLogin();
        return null;
      };

      // 强制 iframe 手写链路（dot 复核）：不经 SDK signinSilent——SDK 3.5 对窗口
      // 与 state 是「其一匹配」，且可能被旧 refresh 分支接管。原身份 sub 取自当前
      // access token 本身（应用里有旧 access token 即可锁定原身份，无需 OIDC User）。
      const renew = options.silentRenew ?? createBrowserSilentRenew();
      if (!renew) {
        return await abandonToLogin();
      }
      const expectedSubject = decodeJwtPayload(token)?.sub;
      if (typeof expectedSubject !== "string" || expectedSubject.length === 0) {
        return await abandonToLogin();
      }

      let outcome: SilentRenewalOutcome;
      try {
        outcome = await renew(expectedSubject);
      } catch {
        outcome = { kind: "transient", reason: "silent_renew_exception" };
      }
      if (sessionEnding) {
        await removeOidcUser();
        return null;
      }

      if (outcome.kind === "renewed") {
        // iss+sub+nonce 核验已在 silent-renew 模块内完成。
        // 但原始票只带默认工作区 scope（IdP default-scope hook）——当前工作区
        // 不同就是错票：先对当前工作区重签，不对绝不落盘（P0 生产事故修复）。
        const activeRescoper = resolveRescoper();
        if (activeRescoper) {
          let rescope: RenewalRescopeResult;
          try {
            rescope = await activeRescoper(outcome.accessToken);
          } catch {
            rescope = { kind: "failed" };
          }
          if (rescope.kind === "ok") {
            return persistAccessToken(storage, rescope.accessToken, now, rescope.expiresIn);
          }
          if (rescope.kind === "not-needed") {
            return persistAccessToken(storage, outcome.accessToken, now, outcome.expiresIn);
          }
          // failed：与网络类失败同策——旧票余期内继续用，下周期重试；耗尽才退场。
          if (expiresAt - now().getTime() > 0) {
            return token;
          }
          return await abandonToLogin();
        }
        return persistAccessToken(storage, outcome.accessToken, now, outcome.expiresIn);
      }
      if (outcome.kind === "login_required") {
        // IdP 明确要求交互，或身份换人/缺失——交互登录（先保内容）。
        return await abandonToLogin();
      }
      // 网络类失败（超时/断连/5xx）：旧票余期内继续有效——返回旧票，
      // 下一分钟 refreshTimer 周期自然重试；只有旧票已耗尽才退场。
      if (expiresAt - now().getTime() > 0) {
        return token;
      }
      return await abandonToLogin();
    },
    storeAccessToken(accessToken, expiresIn) {
      if (sessionEnding) return null;
      return persistAccessToken(storage, accessToken, now, expiresIn);
    },
    async logout() {
      endLocalSession();
      const user = await userManager?.getUser?.().catch(() => null);
      await removeOidcUser();
      try {
        if (userManager?.signoutRedirect) {
          await userManager.signoutRedirect(user?.id_token ? { id_token_hint: user.id_token } : undefined);
          return;
        }
      } catch {
        // ma_hono 未发布 end_session_endpoint，本地会话已清理。
      }
      navigate(SIGNED_OUT_URL);
    },
    async switchAccount() {
      endLocalSession();
      await removeOidcUser();
      navigate(SWITCH_ACCOUNT_URL);
    },
    async createAccountSwitchUrl() {
      const oidcClient = options.oidcClient ?? (userManager instanceof UserManager
        ? new OidcClient(userManager.settings, userManager.metadataService)
        : undefined);
      if (!oidcClient) throw new Error("OIDC client is not configured");
      // ma_hono 会复用 IdP cookie。账号切换页把授权请求放进隔离的登录窗口。
      const request = await oidcClient.createSigninRequest({
        request_type: "si:r",
        prompt: "login",
        ui_locales: localeTag(get(locale)),
        state: { returnTo: "/" },
      });
      return request.url;
    },
    requireAuthenticatedRoute(path = currentPath()) {
      if (isAuthRoute(path) || isCurrentAuthenticated()) return true;
      navigate(loginUrl(path));
      return false;
    },
    async login(returnTo = currentPath(), { force } = {}) {
      const dest = returnTo.startsWith("/") && !isAuthRoute(returnTo) ? returnTo : "/";
      if (!force && isCurrentAuthenticated()) {
        navigate(dest);
        return;
      }
      if (!userManager?.signinRedirect) throw new Error("OIDC client is not configured");
      await userManager.signinRedirect({ state: { returnTo: dest }, ui_locales: localeTag(get(locale)), ...(force && { prompt: "login" }) });
    },
  };
}

const defaultAuth = createAuthClient();

export function getToken(): string | null {
  return defaultAuth.getToken();
}

export function getUserClaims(token: string): Promise<TokenUserClaims | null> {
  return defaultAuth.getUserClaims(token);
}

export function isAuthenticated(): boolean {
  return defaultAuth.isAuthenticated();
}

export function handleCallback(currentUrl?: string): Promise<AuthCallbackResult> {
  return defaultAuth.handleCallback(currentUrl);
}

export function refresh(): Promise<string | null> {
  return defaultAuth.refresh();
}

export function storeAccessToken(accessToken: string, expiresIn?: number | null): string | null {
  return defaultAuth.storeAccessToken(accessToken, expiresIn);
}

export function logout(): Promise<void> {
  return defaultAuth.logout();
}

export function switchAccount(): Promise<void> {
  return defaultAuth.switchAccount();
}

export function createAccountSwitchUrl(): Promise<string> {
  return defaultAuth.createAccountSwitchUrl();
}

export function requireAuthenticatedRoute(path?: string): boolean {
  return defaultAuth.requireAuthenticatedRoute(path);
}

export function login(returnTo?: string, options?: { force?: boolean }): Promise<void> {
  return defaultAuth.login(returnTo, options);
}

/** OIDC token 里的身份 claim。 */
export type TokenUserClaims = {
  subject?: string;
  email?: string;
  name?: string;
  oidcDisplayName?: string;
};

function readUserClaims(payload: Record<string, unknown>): TokenUserClaims {
  const user: TokenUserClaims = {};
  if (typeof payload.sub === "string") user.subject = payload.sub;
  if (typeof payload.email === "string") user.email = payload.email;
  if (typeof payload.name === "string") user.name = payload.name;
  if (typeof payload.display_name === "string") user.oidcDisplayName = payload.display_name;
  return user;
}

/** 从 access token 解析身份 claim，供进入工作区时初始化当前用户。 */
export function parseUserFromToken(token: string | null | undefined): TokenUserClaims | null {
  const payload = decodeJwtPayload(token ?? undefined);
  return payload ? readUserClaims(payload) : null;
}
