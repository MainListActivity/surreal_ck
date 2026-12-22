/** Browser-readable settings shared by the hosted HTML renderer and the self-host installer. */
export const WEB_RUNTIME_CONFIG_ID = "sck-runtime-config";
export const WEB_RUNTIME_CONFIG_TAG = `<script id="${WEB_RUNTIME_CONFIG_ID}" type="application/json">`;
export const WEB_RUNTIME_CONFIG_PLACEHOLDER = WEB_RUNTIME_CONFIG_TAG + "null</script>";

export type WebOidcConfig = Readonly<{
  issuer: string;
  clientId: string;
  redirectUri: string;
  audience: string;
}>;

export type WebHostedProfile = Readonly<{
  appOrigin: string;
  checkoutOrigin: string;
  interactiveOidc: Readonly<{ issuer: string; audience: string; authorizeUrl: string }>;
}>;

export type WebRuntimeConfig = Readonly<{
  schemaVersion: 1;
  mode: "hosted" | "self-hosted";
  apiBaseUrl: string;
  surrealUrl: string;
  oidc: WebOidcConfig;
  meetingStreamOrigin?: string;
  turnstileSiteKey?: string;
  hosted?: WebHostedProfile;
}>;

function fail(): never {
  // Values can contain installation identifiers. Do not echo them on any error path.
  throw new TypeError("Invalid public Web runtime configuration");
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) fail();
  return value as Record<string, unknown>;
}

function string(value: unknown, empty = false): string {
  if (typeof value !== "string" || value.length > 4096 || (!empty && !value.trim())) fail();
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) fail();
  }
  return value;
}

const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/u;
function parseURL(value: string): URL {
  try { return new URL(value); } catch { fail(); }
}
function url(value: string, protocols: readonly string[], allowLocal: boolean): URL {
  if (value.trim() !== value || value.includes("\\")) fail();
  const parsed = parseURL(value);
  if (parsed.username || parsed.password || parsed.search || parsed.hash
    || (!protocols.includes(parsed.protocol) && !(allowLocal && loopback.test(parsed.hostname)
      && (parsed.protocol === "http:" || (protocols.includes("wss:") && parsed.protocol === "ws:"))))) fail();
  return parsed;
}

function origin(value: unknown, allowLocal: boolean, protocols = ["https:"]): string {
  const raw = string(value);
  if (url(raw, protocols, allowLocal).origin !== raw.replace(/\/$/u, "")) fail();
  return raw;
}

function apiBase(value: unknown, allowLocal: boolean): string {
  // Preserve the existing URLs verbatim. Both empty and a relative prefix were previously supported.
  const raw = string(value, true);
  if (!raw || /^\/(?!\/)[^?#\\]*$/u.test(raw)) return raw;
  url(raw, ["https:"], allowLocal);
  return raw;
}

export function validateWebRuntimeConfig(input: unknown, opts: { pageOrigin?: string; allowLocal?: boolean } = {}): WebRuntimeConfig {
  const config = object(input, ["schemaVersion", "mode", "apiBaseUrl", "surrealUrl", "oidc",
    "meetingStreamOrigin", "turnstileSiteKey", "hosted"]);
  const { mode } = config;
  if (config.schemaVersion !== 1 || (mode !== "hosted" && mode !== "self-hosted")) fail();
  const page = opts.pageOrigin ? parseURL(opts.pageOrigin) : undefined;
  const allowLocal = opts.allowLocal === true || (page?.protocol === "http:" && loopback.test(page.hostname));
  const base = apiBase(config.apiBaseUrl, allowLocal);
  url(string(config.surrealUrl), ["wss:", "https:"], allowLocal);
  const oidc = object(config.oidc, ["issuer", "clientId", "redirectUri", "audience"]);
  url(string(oidc.issuer), ["https:"], allowLocal);
  const callback = url(string(oidc.redirectUri), ["https:"], allowLocal);
  if (callback.pathname !== "/auth/callback" || (page && callback.origin !== page.origin)) fail();
  if (mode === "self-hosted" && page && base && new URL(base, page).origin !== page.origin) fail();
  string(oidc.clientId);
  string(oidc.audience);
  if (config.meetingStreamOrigin !== undefined) origin(config.meetingStreamOrigin, allowLocal, ["https:", "wss:"]);
  if (config.turnstileSiteKey !== undefined) string(config.turnstileSiteKey);
  if (config.hosted !== undefined) {
    if (mode !== "hosted") fail();
    const hosted = object(config.hosted, ["appOrigin", "checkoutOrigin", "interactiveOidc"]);
    const interactive = object(hosted.interactiveOidc, ["issuer", "audience", "authorizeUrl"]);
    origin(hosted.appOrigin, false);
    origin(hosted.checkoutOrigin, false);
    url(string(interactive.issuer), ["https:"], false);
    url(string(interactive.authorizeUrl), ["https:"], false);
    string(interactive.audience);
    Object.freeze(interactive);
    Object.freeze(hosted);
  }
  // Object checks above established an exact allowlist; the caller receives the same values
  // rather than silently applying fallbacks or dropping unexpected fields.
  Object.freeze(oidc);
  return Object.freeze(input as WebRuntimeConfig);
}

export function injectWebRuntimeConfig(html: string, input: unknown, opts?: Parameters<typeof validateWebRuntimeConfig>[1]): string {
  const index = html.indexOf(WEB_RUNTIME_CONFIG_PLACEHOLDER);
  if (index < 0 || html.indexOf(WEB_RUNTIME_CONFIG_PLACEHOLDER, index + 1) !== -1) fail();
  const json = JSON.stringify(validateWebRuntimeConfig(input, opts))
    .replace(/[<>&\u2028\u2029]/gu, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
  return html.slice(0, index) + WEB_RUNTIME_CONFIG_TAG + json + "</script>" + html.slice(index + WEB_RUNTIME_CONFIG_PLACEHOLDER.length);
}
