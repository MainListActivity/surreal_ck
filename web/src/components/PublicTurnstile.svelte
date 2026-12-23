<script lang="ts">
  import { getWebRuntimeConfig } from "../runtime-config";
  import { publicTurnstileCatalog } from "../lib/i18n/public-turnstile";
  import type { Locale } from "../lib/i18n/locale";
  import { mountTurnstile, type TurnstileHandle } from "@surreal-ck/shared/turnstile-widget";

  const turnstileCopy = $derived($publicTurnstileCatalog.messages);

  let {
    action,
    copy,
    language,
    siteKey,
    token = $bindable(""),
    reset = $bindable<() => void>(() => {}),
  }: {
    action: string;
    copy?: { error?: string; retry: string; unavailable: string };
    language?: Locale;
    /** undefined: hosted-default; null: explicitly unavailable. */
    siteKey?: string | null;
    token?: string;
    reset?: () => void;
  } = $props();
  const defaultSiteKey = getWebRuntimeConfig()?.turnstileSiteKey?.trim();
  const sitekey = $derived(siteKey === undefined ? defaultSiteKey : siteKey);
  let container = $state<HTMLDivElement>();
  let error = $state("");
  let handle: TurnstileHandle | undefined;

  $effect(() => {
    if (!sitekey || !container) return;
    error = "";
    const widget = mountTurnstile(container, sitekey, action, value => { token = value; }, value => { error = value; }, language);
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

<div bind:this={container}></div>
{#if copy}
  {#if error}
    <p role="alert">{copy.error ?? error}</p>
    <button type="button" class="secondary" onclick={() => handle?.retry()}>{copy.retry}</button>
  {/if}
{:else}
  {#if error}
    <p role="alert">{error}</p>
    <button type="button" class="secondary" onclick={() => handle?.retry()}>{turnstileCopy.retry}</button>
  {/if}
{/if}
{#if import.meta.env.PROD && !sitekey}<p role="alert">{copy?.unavailable ?? turnstileCopy.unconfigured}</p>{/if}

<style>
  [role="alert"] { margin: 0; color: var(--error); font-size: var(--fs-sm); }
  .secondary {
    display: inline-flex; width: fit-content; min-height: 32px; align-items: center; padding: 0 12px;
    border: 1px solid var(--border-dark); border-radius: var(--radius-control);
    background: var(--surface-2); color: var(--text-1); font-size: var(--fs-sm); font-weight: 600;
  }
  .secondary:hover { background: var(--surface); }
</style>
