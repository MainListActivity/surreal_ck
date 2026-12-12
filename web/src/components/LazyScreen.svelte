<script lang="ts" generics="T">
  import type { Snippet } from "svelte";
  import { shellCatalog } from "../lib/i18n/shell";
  import { browserChunkRecoveryEnv, recoverFromStaleChunks } from "../lib/chunk-recovery";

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

  // Vite 的 preloadError 默认会继续拒绝 import()（包括 CSS 预加载）。
  // 只在失败的分支仍挂载时触发恢复，不拦截其他页面或语言包的预加载。
  function recover(_node: HTMLElement, error: unknown) {
    try {
      void recoverFromStaleChunks(error, browserChunkRecoveryEnv()).catch(() => {});
    } catch {
      // 禁止访问 sessionStorage 时仍提供手动重载。
    }
  }
</script>

{#if request}
  {#await request}
    <div class="load-state" role="status">{$shellCatalog.messages.loadingPage}</div>
  {:then screen}
    {@render children(screen.default)}
  {:catch error}
    <div class="load-state" role="alert" use:recover={error}>
      <p>{$shellCatalog.messages.pageLoadFailed}</p>
      <button type="button" onclick={() => window.location.reload()}>{$shellCatalog.messages.reloadPage}</button>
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
