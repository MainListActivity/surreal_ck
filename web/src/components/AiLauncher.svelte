<script lang="ts">
  import JijiAssistant from "./JijiAssistant.svelte";
  import { shellCatalog } from "../lib/i18n/shell";
  import { localeTag } from "../lib/i18n/locale";
  let { onclick }: { onclick: () => void } = $props();
</script>

<button type="button" class="ai-launcher" lang={localeTag($shellCatalog.language)} aria-label={$shellCatalog.messages.askJiji} {onclick}>
  <JijiAssistant state="idle" size={34} />
  <span>{$shellCatalog.messages.askJiji}</span>
</button>

<style>
  .ai-launcher {
    position: fixed;
    right: 22px;
    bottom: 22px;
    z-index: 25;
    display: inline-flex;
    height: 48px;
    align-items: center;
    justify-content: center;
    gap: 7px;
    padding: 0 16px 0 8px;
    border: 1px solid color-mix(in srgb, var(--gold) 22%, transparent);
    border-radius: var(--radius-pill);
    background: var(--ink);
    color: var(--ink-foreground);
    box-shadow: 0 12px 28px rgba(22, 21, 19, .24);
    cursor: pointer;
    font-size: 13px;
    font-weight: 650;
  }

  .ai-launcher:hover {
    background: var(--ink-2);
  }

  @media (max-width: 960px) {
    .ai-launcher {
      position: static;
      flex: none;
      align-self: flex-end;
      height: 40px;
      margin: 4px 12px max(4px, env(safe-area-inset-bottom));
    }
  }
</style>
