<script lang="ts">
  import { onMount } from "svelte";
  import { quotaNotice } from "../../lib/i18n/quota-notice";
  import { workspacePath } from "../../lib/route";
  import { locale } from "../../lib/i18n/locale";
  import { listenQuota, quotaPresentation, type QuotaNotice } from "../../lib/quota/rejection";

  let { database, slug, admin = false }: { database?: string; slug?: string; admin?: boolean } = $props();
  let notice = $state<QuotaNotice | null>(null);
  let box = $state<HTMLDivElement>();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  let expanded = $state(false);
  const copy = $derived(quotaNotice[$locale].rejection);

  function restartTimer() {
    clearTimeout(timeout);
    if (!expanded) timeout = setTimeout(dismiss, 15000);
  }

  function dismiss() {
    clearTimeout(timeout);
    notice = null;
  }

  onMount(() => {
    const stop = listenQuota({
      viewer: db => db && db !== database ? null : db && admin ? "workspace_admin" : "participant",
      show(next) {
        notice = next;
        expanded = false;
        restartTimer();
      },
    });
    return () => { stop(); clearTimeout(timeout); };
  });

  // 字段设置和导入弹窗可能位于浏览器顶层，提示不能被遮挡或抢走编辑焦点。
  $effect(() => {
    if (notice && box?.showPopover) box.showPopover();
  });
</script>

{#if notice}
  {@const message = quotaPresentation(notice, $locale)}
  <div bind:this={box} class="quota-toast" popover="manual" role="alert">
    <div>
      <span>{message.summary}</span>
      {#if slug && admin && notice.reason === "capacity"}
        <a href={workspacePath(slug, "admin")} target="_blank" rel="noopener noreferrer">{copy.checkPlan}</a>
      {/if}
      <button class="details" type="button" aria-expanded={expanded} onclick={() => {
        expanded = !expanded;
        restartTimer();
      }}>{expanded ? copy.collapse : copy.details}</button>
      {#if expanded}
        {#each message.details as detail}
          <p>{detail}</p>
        {/each}
      {/if}
    </div>
    <button type="button" aria-label={copy.dismiss} onclick={dismiss}>×</button>
  </div>
{/if}

<style>
  .quota-toast a {
    color: inherit;
    text-decoration: underline;
    margin-inline-start: .5rem;
  }
  .quota-toast {
    position: fixed;
    inset: 4rem 0 auto;
    z-index: 10000;
    margin: 0 auto;
    box-sizing: border-box;
    width: fit-content;
    max-height: 70dvh;
    overflow: auto;
    max-width: min(42rem, 94vw);
    padding: .9rem 1rem;
    border: 1px solid #efbd99;
    border-radius: .75rem;
    background: #fff7ed;
    color: #842d12;
    box-shadow: 0 6px 20px #25140826;
    font: 500 15px/1.55 system-ui, sans-serif;
    overflow-wrap: anywhere;
    pointer-events: auto;
  }
  .quota-toast:popover-open { display: flex; align-items: center; gap: 1rem; }
  button { color: inherit; background: transparent; font-size: 1.3rem; padding: .25rem; border: none; cursor: pointer; }
  .details { font: inherit; text-decoration: underline; text-underline-offset: .2em; margin-inline-start: .4rem; }
  p { font-weight: 400; margin: .5rem 0 0; }
</style>
