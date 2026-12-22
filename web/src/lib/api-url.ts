import { getWebRuntimeConfig } from "../runtime-config";
export function viteBaseUrl(): string {
  return getWebRuntimeConfig()?.apiBaseUrl ?? "";
}

export function apiUrl(path: `/api/${string}`, baseUrl = viteBaseUrl()): string {
  const base = baseUrl.trim().replace(/\/+$/u, "");
  return `${base.endsWith("/api") ? base.slice(0, -4) : base}${path}`;
}
