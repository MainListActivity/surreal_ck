import { WEB_RUNTIME_CONFIG_ID, type WebRuntimeConfig } from "@surreal-ck/shared/web-runtime-config";

let cached: WebRuntimeConfig | undefined;

const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/u;

function readBrowserConfig(config: WebRuntimeConfig, pageOrigin: string): WebRuntimeConfig | undefined {
  // Builds and private installs run the complete schema. The browser only checks what it
  // needs to start safely and never substitutes an address from another deployment.
  if (config?.schemaVersion !== 1 || (config.mode !== "hosted" && config.mode !== "self-hosted")) return;
  const { apiBaseUrl, oidc, hosted, mode, surrealUrl } = config;
  if (typeof apiBaseUrl !== "string" || !oidc
    || ![oidc.clientId, oidc.audience].every(v => typeof v === "string" && v)) return;
  const page = new URL(pageOrigin);
  const local = page.protocol === "http:" && loopback.test(page.hostname);
  function url(raw: string, socket = false): URL | undefined {
    if (typeof raw !== "string") return;
    const value = new URL(raw);
    const { protocol } = value;
    if (!value.username && !value.password && (protocol === "https:" || (socket && protocol === "wss:")
      || (local && loopback.test(value.hostname) && (protocol === "http:" || (socket && protocol === "ws:"))))) return value;
  }
  const relative = !apiBaseUrl || apiBaseUrl.startsWith("/");
  const api = relative ? new URL(apiBaseUrl, page) : url(apiBaseUrl);
  const callback = url(oidc.redirectUri);
  if (!api || ((relative || mode === "self-hosted") && api.origin !== page.origin)
    || !url(surrealUrl, true) || !url(oidc.issuer)
    || callback?.origin !== page.origin || callback.pathname !== "/auth/callback") return;
  if (hosted && (mode !== "hosted" || ![hosted.appOrigin, hosted.checkoutOrigin,
    hosted.interactiveOidc?.issuer, hosted.interactiveOidc?.authorizeUrl].every(v => url(v)))) return;
  return config;
}

/** Useful for an entry point: missing or invalid configuration must fail closed before any app startup. */
export function readWebRuntimeConfig(doc: Pick<Document, "querySelectorAll">, pageOrigin: string): WebRuntimeConfig | undefined {
  try {
    const nodes = doc.querySelectorAll<HTMLScriptElement>(`[id="${WEB_RUNTIME_CONFIG_ID}"]`);
    const el = nodes[0];
    if (nodes.length !== 1 || !el || el.tagName !== "SCRIPT" || el.type !== "application/json" || el.hasAttribute("src")) return undefined;
    const text = el.textContent;
    if (!text || text.length > 32768) return undefined;
    return readBrowserConfig(JSON.parse(text), pageOrigin);
  } catch {
    return undefined;
  }
}

/** Startup is synchronously validated before any consumer can send a request. */
export function getWebRuntimeConfig(): WebRuntimeConfig | undefined {
  if (typeof document === "undefined" || typeof location === "undefined") return undefined;
  return cached ??= readWebRuntimeConfig(document, location.origin);
}

export function showWebConfigurationError(target: HTMLElement): void {
  target.setAttribute("role", "alert");
  target.classList.add("sck-runtime-config-error");
  target.textContent = document.documentElement.lang.startsWith("en")
    ? "Invalid web configuration. Contact your administrator."
    : "网页配置无效，请联系管理员。";
  document.documentElement.dataset.runtimeConfig = "invalid";
  window.dispatchEvent(new Event("ck:mounted"));
}
