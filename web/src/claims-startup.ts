import "./zod-jitless";
import { flushSync, mount } from "svelte";
import { monitorApi } from "./lib/api-outage";
import { apiUrl } from "./lib/api-url";
import ClaimsPortalEntry from "./screens/ClaimsPortalEntry.svelte";
import "./claims-surface.css";
import { getWebRuntimeConfig, showWebConfigurationError } from "./runtime-config";

export async function startClaimsPortal(shell: HTMLElement): Promise<void> {
  if (!getWebRuntimeConfig()) {
    showWebConfigurationError(shell);
    return;
  }
  const app = document.getElementById("app");
  const parts = /^\/claims\/([^/]+)\/([^/]+)\/?$/u.exec(location.pathname);
  if (!app || !parts?.[1] || !parts[2]) return;
  const slug = decodeURIComponent(parts[1]);
  const token = decodeURIComponent(parts[2]);

  const composing = shell.querySelector("input[data-composing]");
  if (composing) await new Promise<void>(resolve => {
    const controller = new AbortController();
    const commit = () => {
      controller.abort();
      // 让浏览器先提交最终 input 事件和 value。
      setTimeout(resolve, 0);
    };
    composing.addEventListener("compositionend", commit, { signal: controller.signal });
    composing.addEventListener("blur", commit, { signal: controller.signal });
  });

  const active = document.activeElement;
  const focused = active instanceof HTMLInputElement && shell.contains(active) ? active : null;
  const field = focused?.dataset.claimIdentity;
  const start = focused?.selectionStart;
  const end = focused?.selectionEnd;
  const direction = focused?.selectionDirection;
  const read = (key: "name" | "code") => shell.querySelector<HTMLInputElement>(`input[data-claim-identity="${key}"]`)?.value ?? "";

  // 仍走原 JWT-free 申报状态与 Turnstile 路径；静态页的值从不写入浏览器存储。
  window.fetch = monitorApi(window.fetch.bind(window), new URL(apiUrl("/api/health"), location.origin));
  mount(ClaimsPortalEntry, { target: app, props: { slug, token, initialIdentity: { name: read("name"), code: read("code") } } });
  flushSync();
  shell.remove();
  document.documentElement.dataset.buildSha = import.meta.env.SCK_RELEASE_SHA ?? "";
  if (field === "name" || field === "code") {
    const input = app.querySelector<HTMLInputElement>(`input[data-claim-identity="${field}"]`);
    if (input && !input.disabled) {
      input.focus({ preventScroll: true });
      if (start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined);
    }
  }
}
