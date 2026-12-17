export function viteBaseUrl(): string {
  const env = (import.meta as ImportMeta & { env?: { VITE_API_BASE_URL?: string } }).env;
  return env?.VITE_API_BASE_URL ?? "";
}

export function apiUrl(path: `/api/${string}`, baseUrl = viteBaseUrl()): string {
  const base = baseUrl.trim().replace(/\/+$/u, "");
  return `${base.endsWith("/api") ? base.slice(0, -4) : base}${path}`;
}
