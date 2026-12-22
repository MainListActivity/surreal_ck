import { WEB_RUNTIME_CONFIG_ID, validateWebRuntimeConfig, type WebRuntimeConfig } from "@surreal-ck/shared/web-runtime-config";

let cached: WebRuntimeConfig | undefined;

/** Useful for an entry point: missing or invalid configuration must fail closed before any app startup. */
export function readWebRuntimeConfig(doc: Pick<Document, "querySelectorAll">, pageOrigin: string): WebRuntimeConfig | undefined {
  try {
    const nodes = doc.querySelectorAll<HTMLScriptElement>(`[id="${WEB_RUNTIME_CONFIG_ID}"]`);
    const el = nodes[0];
    if (nodes.length !== 1 || !el || el.tagName !== "SCRIPT" || el.type !== "application/json" || el.hasAttribute("src")) return undefined;
    const text = el.textContent;
    if (!text || text.length > 32768) return undefined;
    return validateWebRuntimeConfig(JSON.parse(text), { pageOrigin });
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
  const box = document.createElement("p");
  box.setAttribute("role", "alert");
  box.className = "sck-runtime-config-error";
  box.textContent = document.documentElement.lang.startsWith("en")
    ? "This installation’s web configuration is missing or invalid. Please contact your administrator."
    : "此安装的网页配置缺失或无效，请联系管理员。";
  target.replaceChildren(box);
  document.documentElement.dataset.runtimeConfig = "invalid";
  window.dispatchEvent(new Event("ck:mounted"));
}
