<script lang="ts" generics="T">
  import type { Snippet } from "svelte";
  import { shellCatalog } from "../lib/i18n/shell";
  import { requestRefresh } from "../lib/deferred-startup";

  let { load, enabled = true, children }: {
    load: () => Promise<{ default: T }>;
    enabled?: boolean;
    children: Snippet<[T]>;
  } = $props();

  // 首次启用后保留实例。关闭抽屉不能中断流或清空已打开的对话。
  let request = $state.raw<Promise<{ default: T }>>();
  $effect(() => {
    if (enabled && !request) request = load();
  });

</script>

{#if request}
  {#await request}
    <div class="load-state" role="status">{$shellCatalog.messages.loadingPage}</div>
  {:then screen}
    {@render children(screen.default)}
  {:catch}
    <div class="load-state" role="alert">
      <p>{$shellCatalog.messages.pageLoadFailed}</p>
      <button type="button" onclick={requestRefresh}>{$shellCatalog.messages.reloadPage}</button>
    </div>
  {/await}
{/if}

<style>
  .load-state {
    margin: auto;
    padding: 2rem;
    text-align: center;
    font-family: var(--font-sans);
  }

  button {
    padding: .5rem 1rem;
    border: 1px solid currentColor;
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
</style>
