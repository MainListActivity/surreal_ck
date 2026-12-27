import { getWebRuntimeConfig } from "../runtime-config";
import type { WebHostedProfile } from "@surreal-ck/shared/web-runtime-config";
import { runLoginAttempt } from "./login-loop";
import { sanitizeReturnTo } from "./auth-embed-protocol";
import { ErrorResponse, ErrorTimeout, OidcClient, UserManager, WebStorageStateStore } from "oidc-client-ts";
import type { SigninRedirectArgs, SigninSilentArgs, SignoutRedirectArgs, User, UserManagerSettings } from "oidc-client-ts";
import { get } from "svelte/store";
import { silentRenewal, type SilentRenewalOutcome } from "./silent-renew";
import { requestSignal, retryDelay } from "./renewal-http";
import { locale, localeTag } from "./i18n/locale";
import { browserTabSession, type BrowserTabSession } from "./browser-tab-session";

export type AuthSession = {
  accessToken: string;
  expiresAt: number;
};

type AuthLoginOptions = {
  activation?: string;
  force?: boolean;
  bypassLocalSession?: boolean;
  preferCkInteractiveEndpoint?: boolean;
  /** Only an explicit click on the other-tab signed-out screen may continue. */
  explicitAfterRemoteEnd?: boolean;
};

type AuthClientOptions = {
  storage?: Storage;
  tabSession?: BrowserTabSession;
  now?: () => Date;
  userManager?: AuthUserManager;
  interactiveRedirectManager?: () => Pick<AuthUserManager, "signinRedirect"> | undefined;
  oidcClient?: Pick<OidcClient, "createSigninRequest">;
  currentPath?: () => string;
  navigate?: (url: string) => void;
  /** 静默续期执行器（默认生产手写 iframe 实现；测试注入替身）。
   * 强制 iframe 一条路——不经 SDK refresh 分支。 */
  silentRenew?: (expectedSubject: string, signal?: AbortSignal) => Promise<SilentRenewalOutcome>;
  /** 注入续期重签器（测试隔离）；缺省回退模块级 configureRenewalRescoper 注册。 */
  renewalCapture?: RenewalCapture;
  renewalEnabled?: (signal?: AbortSignal) => Promise<boolean>;
};

/** 续期原子重签器：ok 才准落会话；failed 旧票不变。 */
export type RenewalRescopeResult =
  | { kind: "ok"; accessToken: string; expiresIn: number | null }
  | { kind: "failed" | "timeout" | "upstream" }
  | { kind: "rejected" }
  | { kind: "throttled"; retryMs: number };
export type RenewalPin = {
  current(): boolean;
  finish?(commit: boolean): void;
  rescope(candidate: string, valid: () => boolean, signal: AbortSignal): Promise<RenewalRescopeResult>;
};
type RenewalCapture = (token: string, subject: string) => RenewalPin | null;
let captureWorkspace: RenewalCapture | undefined;
let renewalEpoch = 0;
const activeRenewals = new Set<AbortController>();
export function invalidateRenewal(): void {
  renewalEpoch++;
  for (const controller of activeRenewals) controller.abort();
  activeRenewals.clear();
}
export function configureRenewalCapture(capture: RenewalCapture): void { captureWorkspace = capture; }

async function runtimeRenewalEnabled(signal?: AbortSignal): Promise<boolean> {
  const base = apiBaseUrl(runtimeOidcInput(), browserOrigin());
  const r = await fetch(base + "/api/session/renewal-config", {
    cache: "no-store", credentials: "omit", redirect: "error", signal: requestSignal(signal, 4000),
  });
  return r.ok && (await r.json())?.enabled === true;
}

export type AuthClient = {
  getToken(): string | null;
  getSession(): AuthSession | null;
  getUserClaims(token: string): Promise<TokenUserClaims | null>;
  isAuthenticated(): boolean;
  handleCallback(currentUrl?: string): Promise<AuthCallbackResult>;
  refresh(options?: { force?: boolean }): Promise<string | null>;
  storeAccessToken(accessToken: string, expiresIn?: number | null): string | null;
  logout(): Promise<void>;
  switchAccount(): Promise<void>;
  prepareAccountSwitch(): Promise<void>;
  createAccountSwitchUrl(): Promise<string>;
  requireAuthenticatedRoute(path?: string): boolean;
  login(returnTo?: string, options?: AuthLoginOptions): Promise<void>;
};

export type AuthCallbackResult =
  | { ok: true; returnTo: string }
  | { ok: false; error: string; activationRetry?: string; temporarilyUnavailable?: true };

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
  signinRedirect?(args?: Pick<SigninRedirectArgs, "state" | "ui_locales" | "prompt">): Promise<void>;
  signinRedirectCallback?(url?: string): Promise<AuthUser>;
  signinSilent?(args?: Pick<SigninSilentArgs, "ui_locales">): Promise<AuthUser | null>;
  signoutRedirect?(args?: Pick<SignoutRedirectArgs, "id_token_hint">): Promise<void>;
};

export const snapshotKey = "workspace.books.v1";

export function clearBooks(storage?: Storage) {
  try { (storage ?? sessionStorage).removeItem(snapshotKey); } catch { /* unavailable */ }
}

export function hasBooks(): boolean {
  try { return !!sessionStorage.getItem(snapshotKey); } catch { return false; }
}

const ACCESS_TOKEN_KEY = "oidc.access_token";
const EXP_KEY = "oidc.exp";
const LEGACY_ID_TOKEN_KEY = "oidc.id_token";
const LEGACY_CLAIMS_KEY = "oidc.claims";
const SIGNED_OUT_URL = "/auth/login?signedOut=1";
const SWITCH_ACCOUNT_URL = "/auth/login?switchAccount=1";
const REFRESH_SKEW_MS = 5 * 60 * 1000;

/** 生产默认静默续期执行器：手写 iframe 严格绑定实现（lib/silent-renew.ts）。 */
function createBrowserSilentRenew(): ((expectedSubject: string, signal?: AbortSignal) => Promise<SilentRenewalOutcome>) | undefined {
  if (typeof window === "undefined") return undefined;
  const env = runtimeOidcInput();
  const issuer = env.issuer?.replace(/\/+$/, "");
  const clientId = env.clientId;
  const audience = env.audience;
  if (!issuer || !clientId || !audience) return undefined;
  const origin = browserOrigin();
  const tokenEndpoint = `${apiBaseUrl(env, origin)}/api/auth/token`;
  return async (expectedSubject: string, signal?: AbortSignal) => await silentRenewal({
    signal,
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

type OidcInput = Partial<{
  apiBaseUrl: string;
  issuer: string;
  clientId: string;
  redirectUri: string;
  audience: string;
}>;

let browserManager: UserManager | undefined;
let browserInteractiveManager: UserManager | undefined;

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

function runtimeOidcInput(): OidcInput {
  const config = getWebRuntimeConfig();
  return config ? { apiBaseUrl: config.apiBaseUrl, ...config.oidc } : {};
}

function browserOrigin(): string {
  if (typeof window === "undefined") return "";
  return window.location.origin;
}

function apiBaseUrl(env: OidcInput, origin: string): string {
  const base = env.apiBaseUrl?.trim();
  return base && base !== "/" ? base.replace(/\/+$/, "") : origin;
}

export function createOidcUserManagerSettings({
  env,
  origin,
  storage,
}: {
  env: OidcInput;
  origin: string;
  storage: Storage;
}): UserManagerSettings | undefined {
  const authority = env.issuer;
  const clientId = env.clientId;
  const redirectUri = env.redirectUri;
  const audience = env.audience;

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
    stateStore: new WebStorageStateStore({ prefix: "mp.oidc-state.", store: storage }),
  };
}

/**
 * Only the published ck app's ordinary top-level sign-in may use the existing
 * browser endpoint directly. All OAuth parameters and stored state are still
 * created by the SDK, and the regular manager still processes the callback.
 */
export function createCkInteractiveRedirectSettings(args: {
  env: OidcInput;
  origin: string;
  storage: Storage;
  topLevel: boolean;
  hosted?: WebHostedProfile;
}): UserManagerSettings | undefined {
  const hosted = args.hosted;
  if (!hosted || !args.topLevel || args.origin !== hosted.appOrigin) return undefined;
  const settings = createOidcUserManagerSettings(args);
  if (
    !settings?.metadata ||
    settings.authority !== hosted.interactiveOidc.issuer ||
    settings.redirect_uri !== hosted.appOrigin + "/auth/callback" ||
    settings.metadata.token_endpoint !== hosted.appOrigin + "/api/auth/token" ||
    args.env.audience !== hosted.interactiveOidc.audience
  ) return undefined;

  return {
    ...settings,
    metadata: {
      ...settings.metadata,
      authorization_endpoint: hosted.interactiveOidc.authorizeUrl,
    },
  };
}

function createBrowserInteractiveRedirectManager(): UserManager | undefined {
  if (typeof window === "undefined" || window.self !== window.top) return undefined;
  if (browserInteractiveManager) return browserInteractiveManager;
  const settings = createCkInteractiveRedirectSettings({
    env: runtimeOidcInput(),
    origin: browserOrigin(),
    storage: window.sessionStorage,
    topLevel: true,
    hosted: getWebRuntimeConfig()?.hosted,
  });
  if (!settings) return undefined;
  browserInteractiveManager = new UserManager(settings);
  return browserInteractiveManager;
}

function createBrowserUserManager(): UserManager | undefined {
  if (typeof window === "undefined") return undefined;
  if (browserManager) return browserManager;

  const env = runtimeOidcInput();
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
  if (storage) clearBooks(storage);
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

export function registerSessionPreserver(preserver: SessionPreserver): () => void {
  sessionPreservers.push(preserver);
  // 卸载必须注销——否则组件销毁后 preserver 仍引用旧 DOM/旧工作区上下文，
  // 跳转前 flush 会把陈旧内容写进（可能已切换的）命名空间。
  return () => {
    const index = sessionPreservers.indexOf(preserver);
    if (index >= 0) sessionPreservers.splice(index, 1);
  };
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

export function hostedLogoutEndpoint(hosted: WebHostedProfile | undefined, origin: string): string | undefined {
  if (!hosted || hosted.appOrigin !== origin) return undefined;
  const url = new URL(hosted.interactiveOidc.authorizeUrl);
  if (url.protocol !== "https:" || !/^\/api\/t\/[^/]+\/authorize$/.test(url.pathname)) return undefined;
  return new URL("logout", url).href;
}

function endHostedSession(): boolean {
  if (typeof window === "undefined") return false;
  const endpoint = hostedLogoutEndpoint(getWebRuntimeConfig()?.hosted, browserOrigin());
  if (!endpoint) return false;
  // Top-level same-site POST carries the IdP's host-only cookie. No tokens in URLs.
  const form = document.createElement("form");
  form.method = "post";
  form.action = endpoint;
  document.body.append(form);
  form.submit();
  return true;
}

async function matchesActivation(user: AuthUser): Promise<boolean> {
  if (!user.state || typeof user.state !== "object" || !("activation" in user.state)) return true;
  const check = user.state.activation;
  const subject = parseUserFromToken(user.access_token)?.subject;
  if (!subject || typeof check !== "string" || !/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(check)) return false;
  const input = new TextEncoder().encode(check.slice(0, 36) + ":" + subject);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return check.slice(37) === btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function returnToFromState(state: unknown): string {
  if (!state || typeof state !== "object") return "/";
  const returnTo = (state as { returnTo?: unknown }).returnTo;
  return sanitizeReturnTo(typeof returnTo === "string" ? returnTo : null);
}

/** Classifies only known OAuth/service failures; callers show fixed localized copy, not error descriptions. */
export function isSignInTemporarilyUnavailable(value: unknown): boolean {
  if (value instanceof ErrorTimeout) return true;
  const code: unknown = value instanceof ErrorResponse ? value.error : typeof value === "string" ? value : null;
  // oidc-client-ts passes the API's nested 502 error object through at runtime,
  // even though its declared OAuth error is a string. Never use the upstream message.
  if (typeof code === "object" && code !== null && "code" in code && code.code === "oidc-token-exchange-failed") {
    const details = "details" in code ? code.details : null;
    if (!details || typeof details !== "object" || !("reason" in details)) return false;
    if (details.reason === "timeout" || details.reason === "network" || details.reason === "invalid_json") return true;
    const status = "upstreamStatus" in details ? details.upstreamStatus : null;
    return details.reason === "upstream_status" && typeof status === "number" && Number.isInteger(status)
      && (status === 429 || (status >= 500 && status <= 599));
  }
  if (code === "server_error" || code === "temporarily_unavailable") return true;
  // oidc-client-ts 3.x wraps non-OAuth JSON HTTP responses as "Status Text (503): <body>".
  // Match only the status syntax, never surface the message/body.
  return value instanceof Error && /^[^()\r\n]*\(5[0-9]{2}\)(?::|$)/.test(value.message);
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
  let pending: { epoch: number; token: string; promise: Promise<string | null> } | undefined;
  let cooldown: { epoch: number; token: string; until: number } | undefined;
  const storage = options.storage ?? browserStorage();
  const now = options.now ?? (() => new Date());
  const userManager = options.userManager ?? createBrowserUserManager();
  const interactiveRedirectManager = options.interactiveRedirectManager ??
    (options.userManager === undefined ? createBrowserInteractiveRedirectManager : undefined);
  const currentPath = options.currentPath ?? browserPath;
  const navigate = options.navigate ?? browserNavigate;
  let sessionEnding = false;

  function endLocalSession(): void {
    invalidateRenewal();
    sessionEnding = true;
    clearStoredSession(storage);
  }

  async function removeOidcUser(): Promise<void> {
    await userManager?.removeUser?.().catch(() => {});
  }

  function explicitSessionEnd(): void {
    const alreadyRemote = options.tabSession?.check();
    endLocalSession();
    if (!alreadyRemote) options.tabSession?.endHere();
  }

  options.tabSession?.subscribe(() => {
    runSessionPreservers();
    endLocalSession();
    void removeOidcUser();
  });

  async function prepareAccountSwitch(): Promise<void> {
    explicitSessionEnd();
    await removeOidcUser();
  }

  function redirectToLogin(): void {
    navigate(loginUrl(currentPath()));
  }

  function isCurrentAuthenticated(): boolean {
    if (options.tabSession?.check()) return false;
    const session = readStoredSession(storage);
    return Boolean(session && session.expiresAt * 1000 > now().getTime());
  }

  async function refreshOnce(token: string, expiresAt: number, epoch: number, signal: AbortSignal): Promise<string | null> {
    const same = () => !options.tabSession?.check() && !signal.aborted && !sessionEnding && epoch === renewalEpoch && storage?.getItem(ACCESS_TOKEN_KEY) === token;
    const keep = async () => {
      if (!same()) return null;
      if (expiresAt > now().getTime()) return token;
      runSessionPreservers();
      endLocalSession();
      await removeOidcUser();
      redirectToLogin();
      return null;
    };
    if (cooldown?.epoch === epoch && cooldown.token === token && cooldown.until > now().getTime()) return keep();
    const delay = (ms: number) => {
      if (same()) cooldown = { epoch, token, until: now().getTime() + ms };
      return keep();
    };
    const subject = decodeJwtPayload(token)?.sub;
    if (typeof subject !== "string") return keep();
    // All identifiers are captured synchronously, before the first config/IdP request.
    const pin = (options.renewalCapture ?? captureWorkspace)?.(token, subject);
    if (!pin) return keep();
    const valid = () => same() && pin.current();
    let enabled: boolean;
    try { enabled = await (options.renewalEnabled ?? runtimeRenewalEnabled)(signal); }
    catch { enabled = false; }
    if (!valid()) return same() ? keep() : null;
    if (!enabled) return delay(30_000);
    const renew = options.silentRenew ?? createBrowserSilentRenew();
    if (!renew) return keep();
    let outcome: SilentRenewalOutcome;
    try { outcome = await renew(subject, signal); }
    catch { return valid() ? delay(30_000) : null; }
    if (!valid()) return null;
    if (outcome.kind === "login_required") {
      runSessionPreservers(); endLocalSession(); await removeOidcUser(); redirectToLogin(); return null;
    }
    if (outcome.kind === "timeout" || outcome.kind === "upstream") return delay(retryDelay(outcome.kind));
    if (outcome.kind === "throttled") return delay(outcome.retryMs);
    if (outcome.kind === "transient") {
      if (outcome.reason === "iframe_timeout") return delay(retryDelay("timeout"));
      const denied = /^authorize_error:|^token_exchange_status:40[013]/.test(outcome.reason);
      return delay(retryDelay(denied ? "rejected" : "failed"));
    }
    let result: RenewalRescopeResult;
    try { result = await pin.rescope(outcome.accessToken, valid, signal); }
    catch { result = { kind: "failed" }; }
    if (!valid()) { pin.finish?.(false); return null; }
    if (result.kind === "throttled") return delay(result.retryMs);
    if (result.kind !== "ok") return delay(retryDelay(result.kind));
    // No await between final validation, session persistence and reconnect snapshot commit.
    try {
      const stored = persistAccessToken(storage, result.accessToken, now, result.expiresIn);
      pin.finish?.(stored !== null);
      return stored;
    } catch (error) {
      pin.finish?.(false);
      throw error;
    }
  }
  return {
    getToken() {
      if (options.tabSession?.check()) return null;
      return storage?.getItem(ACCESS_TOKEN_KEY) ?? null;
    },
    getSession() {
      if (options.tabSession?.check()) return null;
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
          ...(isSignInTemporarilyUnavailable(callbackError) ? { temporarilyUnavailable: true as const } : {}),
        };
      }

      if (!url.searchParams.has("code") || !url.searchParams.has("state")) {
        return { ok: false, error: "OIDC callback is missing code or state" };
      }

      if (!userManager?.signinRedirectCallback) {
        return { ok: false, error: "OIDC client is not configured" };
      }

      const endedElsewhere = () => ({ ok: false as const, error: "session_ended_elsewhere" });
      const callbackRevision = options.tabSession?.captureCallback();
      if (callbackRevision === null) return endedElsewhere();
      const currentCallback = () => callbackRevision === undefined || options.tabSession?.callbackCurrent(callbackRevision) === true;
      async function discardedCallback() {
        // A genuinely retired tab may have received an SDK user late. Never
        // clear a newer login on the same tab because an older task returned.
        if (options.tabSession?.check()) await removeOidcUser();
        return endedElsewhere();
      }
      try {
        const user = (await userManager.signinRedirectCallback(currentUrl)) as User;
        if (!currentCallback()) return discardedCallback();
        const activationMatches = await matchesActivation(user);
        if (!currentCallback()) return discardedCallback();
        if (!activationMatches) {
          endLocalSession();
          await removeOidcUser();
          const activationRetry = user.state && typeof user.state === "object" && "activation" in user.state
            && typeof user.state.activation === "string" ? user.state.activation : undefined;
          return { ok: false, error: "activation_account_mismatch", activationRetry };
        }
        if (callbackRevision !== undefined && !options.tabSession?.commitLogin(callbackRevision)) return discardedCallback();
        const accessToken = persistUser(storage, user, now);
        if (!accessToken) {
          const problem = sessionProblem(user, now);
          return {
            ok: false,
            error: `OIDC callback did not return a complete session${problem ? `: ${problem}` : ""}`,
          };
        }

        if (callbackRevision !== undefined && !options.tabSession?.finishLogin(callbackRevision)) return discardedCallback();
        if (options.tabSession?.check()) return discardedCallback();
        sessionEnding = false;
        return { ok: true, returnTo: returnToFromState(user.state) };
      } catch (error) {
        if (!currentCallback()) return discardedCallback();
        clearStoredSession(storage);
        return {
          ok: false,
          error: callbackErrorMessage(error),
          ...(isSignInTemporarilyUnavailable(error) ? { temporarilyUnavailable: true as const } : {}),
        };
      }
    },
    async refresh({ force = false } = {}) {
      if (options.tabSession?.check()) return null;
      const token = storage?.getItem(ACCESS_TOKEN_KEY) ?? null;
      const exp = Number(storage?.getItem(EXP_KEY));
      if (!token || !Number.isFinite(exp)) return null;

      const expiresAt = exp * 1000;
      if (!force && expiresAt - now().getTime() > REFRESH_SKEW_MS) return token;

      const epoch = renewalEpoch;
      if (pending?.epoch === epoch && pending.token === token) return pending.promise;
      const controller = new AbortController();
      activeRenewals.add(controller);
      const promise = refreshOnce(token, expiresAt, epoch, controller.signal);
      pending = { epoch, token, promise };
      try { return await promise; }
      finally { activeRenewals.delete(controller); if (pending?.promise === promise) pending = undefined; }
    },
    storeAccessToken(accessToken, expiresIn) {
      if (sessionEnding || options.tabSession?.check()) return null;
      invalidateRenewal();
      return persistAccessToken(storage, accessToken, now, expiresIn);
    },
    async logout() {
      explicitSessionEnd();
      const user = await userManager?.getUser?.().catch(() => null);
      await removeOidcUser();
      try {
        if (!options.userManager && endHostedSession()) return;
        if (userManager?.signoutRedirect) {
          await userManager.signoutRedirect(user?.id_token ? { id_token_hint: user.id_token } : undefined);
          return;
        }
      } catch {
        // 未配置远程退出时，本地会话已清理。
      }
      navigate(SIGNED_OUT_URL);
    },
    prepareAccountSwitch,
    async switchAccount() {
      await prepareAccountSwitch();
      navigate(SWITCH_ACCOUNT_URL);
    },
    async createAccountSwitchUrl() {
      const oidcClient = options.oidcClient ?? (userManager instanceof UserManager
        ? new OidcClient(userManager.settings, userManager.metadataService)
        : undefined);
      if (!oidcClient) throw new Error("OIDC client is not configured");
      if (options.tabSession && !options.tabSession.beginLogin()) throw new Error("session_ended_elsewhere");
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
      if (options.tabSession?.check()) return false;
      if (isAuthRoute(path) || isCurrentAuthenticated()) return true;
      navigate(loginUrl(path));
      return false;
    },
    async login(returnTo = currentPath(), { force, bypassLocalSession, preferCkInteractiveEndpoint, activation, explicitAfterRemoteEnd } = {}) {
      if (options.tabSession?.check() && !explicitAfterRemoteEnd) throw new Error("session_ended_elsewhere");
      if (activation !== undefined) {
        await prepareAccountSwitch();
        force = true;
      }
      const dest = sanitizeReturnTo(returnTo);
      if (!force && !bypassLocalSession && isCurrentAuthenticated()) {
        navigate(dest);
        return;
      }
      const redirectManager = preferCkInteractiveEndpoint && !force && !bypassLocalSession
        ? (interactiveRedirectManager?.() ?? userManager)
        : userManager;
      if (!redirectManager?.signinRedirect) throw new Error("OIDC client is not configured");
      if (options.tabSession && !options.tabSession.beginLogin(explicitAfterRemoteEnd)) throw new Error("session_ended_elsewhere");
      await redirectManager.signinRedirect({ state: { returnTo: dest, ...(activation !== undefined && { activation }) }, ui_locales: localeTag(get(locale)), ...(force && { prompt: "login" }) });
    },
  };
}

const defaultAuth = createAuthClient({ tabSession: browserTabSession });

export function getToken(): string | null {
  return defaultAuth.getToken();
}

/** 临近续期时把启动交给已注册工作区续签器的正常路径。 */
export function freshSessionToken(): string | null {
  const session = defaultAuth.getSession();
  return session && session.expiresAt * 1000 - Date.now() > REFRESH_SKEW_MS ? session.accessToken : null;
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

export function refresh(options?: { force?: boolean }): Promise<string | null> {
  return defaultAuth.refresh(options);
}

export function storeAccessToken(accessToken: string, expiresIn?: number | null): string | null {
  return defaultAuth.storeAccessToken(accessToken, expiresIn);
}

export function logout(): Promise<void> {
  return defaultAuth.logout();
}

export function prepareAccountSwitch(): Promise<void> {
  return defaultAuth.prepareAccountSwitch();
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

export function login(returnTo?: string, options?: AuthLoginOptions): Promise<void> {
  return defaultAuth.login(returnTo, options);
}

/** OIDC token 里的身份 claim。 */
export type TokenUserClaims = {
  subject?: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  oidcDisplayName?: string;
};

function readUserClaims(payload: Record<string, unknown>): TokenUserClaims {
  const user: TokenUserClaims = {};
  if (typeof payload.sub === "string") user.subject = payload.sub;
  if (typeof payload.email === "string") user.email = payload.email;
  if (typeof payload.email_verified === "boolean") user.emailVerified = payload.email_verified;
  if (typeof payload.name === "string") user.name = payload.name;
  if (typeof payload.display_name === "string") user.oidcDisplayName = payload.display_name;
  return user;
}

/** 从 access token 解析身份 claim，供进入工作区时初始化当前用户。 */
export function parseUserFromToken(token: string | null | undefined): TokenUserClaims | null {
  const payload = decodeJwtPayload(token ?? undefined);
  return payload ? readUserClaims(payload) : null;
}

// 普通首页首访无需等登录界面渲染。仍与登录页共用同一自动跳转次数限制。
export function beginHomeLogin() {
  return runLoginAttempt(true, () => login("/", { preferCkInteractiveEndpoint: true }));
}
