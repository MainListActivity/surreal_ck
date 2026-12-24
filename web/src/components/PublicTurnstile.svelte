<script lang="ts">
  import { untrack } from "svelte";
  import { getWebRuntimeConfig } from "../runtime-config";
  import { publicTurnstileCatalog } from "../lib/i18n/public-turnstile";
  import { publicTurnstileZh } from "../lib/i18n/public-turnstile.zh";
  import { publicTurnstileEn } from "../lib/i18n/public-turnstile.en";
  import type { Locale } from "../lib/i18n/locale";
  import { mountTurnstile, type TurnstileHandle, type TurnstileState } from "@surreal-ck/shared/turnstile-widget";

  let {
    action,
    copy,
    language,
    siteKey,
    onRetryUnavailable,
    onRefreshPage,
    refreshNotice,
    refreshBlocked = false,
    token = $bindable(""),
    reset = $bindable<() => void>(() => {}),
  }: {
    action: string;
    copy?: { error?: string; retry: string; unavailable: string };
    language?: Locale;
    /** undefined: hosted-default; null: explicitly unavailable. */
    siteKey?: string | null;
    onRetryUnavailable?: () => Promise<void>;
    onRefreshPage?: () => Promise<void>;
    refreshNotice?: string;
    refreshBlocked?: boolean;
    token?: string;
    reset?: () => void;
  } = $props();
  const turnstileCopy = $derived(language === "zh" ? publicTurnstileZh : language === "en" ? publicTurnstileEn : $publicTurnstileCatalog.messages);
  const defaultSiteKey = getWebRuntimeConfig()?.turnstileSiteKey?.trim();
  const sitekey = $derived(siteKey === undefined ? defaultSiteKey : siteKey);
  const unconfigured = $derived(import.meta.env.PROD && !sitekey);
  let container = $state<HTMLDivElement>();
  let phase = $state<TurnstileState>("loading");
  let failureCount = $state(0);
  let retryingConfiguration = $state(false);
  let refreshing = $state(false);
  let handle: TurnstileHandle | undefined;
  const failure = $derived(phase === "loading" || phase === "ready" || phase === "verified" ? null : phase);
  const waiting = $derived(retryingConfiguration || (!!sitekey && phase === "loading"));

  function reportState(next: TurnstileState) {
    phase = next;
    if (next === "verified") failureCount = 0;
    else if (next !== "loading" && next !== "ready") untrack(() => { failureCount++; });
  }

  async function retry() {
    if (waiting) return;
    if (sitekey) { handle?.retry(); return; }
    if (!onRetryUnavailable) return;
    retryingConfiguration = true;
    try {
      await onRetryUnavailable();
      if (!sitekey) failureCount++;
    } finally { retryingConfiguration = false; }
  }

  async function refreshPage() {
    if (refreshBlocked || refreshing || !onRefreshPage) return;
    refreshing = true;
    try { await onRefreshPage(); } finally { refreshing = false; }
  }

  $effect(() => {
    if (!sitekey || !container) return;
    const widget = mountTurnstile(container, sitekey, action, value => { token = value; }, () => {}, language, reportState);
    handle = widget;
    reset = widget.reset;
    return () => {
      widget.remove();
      if (handle === widget) handle = undefined;
      reset = () => {};
      token = "";
    };
  });
</script>

<div bind:this={container} aria-busy={waiting}></div>
{#if unconfigured || sitekey}
  <div class="verification-status">
    <p role="status" aria-live="polite" aria-atomic="true">
      {#if waiting}{turnstileCopy.loading}{:else if sitekey && phase === "ready"}{turnstileCopy.ready}{/if}
    </p>
    {#if !waiting && unconfigured}
      <p role="alert">{copy?.unavailable ?? turnstileCopy.unconfigured}</p>
    {:else if failure}
      <p role="alert">{failure === "verificationFailed" ? copy?.error ?? turnstileCopy[failure] : turnstileCopy[failure]}</p>
    {/if}
    {#if (sitekey && phase !== "verified") || (unconfigured && onRetryUnavailable)}
      <button type="button" class="secondary" aria-disabled={waiting} onclick={() => void retry()}>{copy?.retry ?? turnstileCopy.retry}</button>
    {/if}
    {#if unconfigured || failure === "configurationError" || failureCount >= 2}
      <p class="help">{turnstileCopy.help}</p>
    {/if}
    {#if failureCount >= 2 && onRefreshPage && phase !== "verified"}
      <p class="help">{turnstileCopy.refreshAdvice} {refreshNotice}</p>
      {#if refreshBlocked}<p role="status">{turnstileCopy.refreshBusy}</p>{/if}
      <button type="button" class="secondary" aria-disabled={refreshBlocked || refreshing} onclick={() => void refreshPage()}>{turnstileCopy.refreshPage}</button>
    {/if}
  </div>
{/if}

<style>
  .verification-status { display: grid; gap: 8px; max-width: 100%; overflow-wrap: anywhere; }
  [role="status"], .help { margin: 0; font-size: var(--fs-sm); }
  [role="alert"] { margin: 0; color: var(--error); font-size: var(--fs-sm); }
  .secondary {
    display: inline-flex; width: fit-content; min-height: 44px; align-items: center; padding: 0 12px;
    border: 1px solid var(--border-dark); border-radius: var(--radius-control);
    background: var(--surface-2); color: var(--text-1); font-size: var(--fs-sm); font-weight: 600;
  }
  .secondary:hover { background: var(--surface); }
  .secondary[aria-disabled="true"] { opacity: .6; cursor: wait; }
</style>
