import { writable } from "svelte/store";
import type { Locale } from "./i18n/locale";

const pending = writable(0);
export const listRetries = { subscribe: pending.subscribe };
export function trackListRetry() {
  pending.update(n => n + 1);
  return () => pending.update(n => n - 1);
}

export function slowListMessage(language: Locale, expired = false) {
  return language === "en"
    ? expired ? "The workspace list took too long to load. Check your connection and try again."
      : "The connection is slow. Retrying the workspace list automatically…"
    : expired ? "工作区列表加载超时，请检查网络后重试。"
      : "网络较慢，正在自动重新获取工作区列表…";
}
