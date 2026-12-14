<script lang="ts">
  import { untrack } from "svelte";
  import { templateCheckRulesCatalog } from "../lib/i18n/template-check-rules";
  import { displayNameFor, localeTag } from "../lib/i18n/locale";
  import { X } from "@lucide/svelte";
  import type { WorkbookTemplate } from "@surreal-ck/shared/dto";
  import { workbookTemplatesStore } from "../lib/workbook-templates.svelte";

  const ruleCopy = $derived($templateCheckRulesCatalog.messages);
  const language = $derived($templateCheckRulesCatalog.language);

  let { template, onclose }: { template: WorkbookTemplate; onclose: () => void } = $props();
  // 仅在打开时取快照，后续模板刷新不能覆盖正在编辑的 JSON。
  const initialRules = untrack(() => template.checkRules);
  let source = $state(JSON.stringify(initialRules ?? { version: "v1", rules: [] }, null, 2));
  let saving = $state(false);
  let error = $state("");

  async function save(): Promise<void> {
    if (saving) return;
    saving = true;
    error = "";
    try {
      await workbookTemplatesStore.saveCheckRules(template.id, JSON.parse(source));
      onclose();
    } catch (cause) {
      error = language === "en" ? (cause instanceof SyntaxError ? ruleCopy.invalidJson : ruleCopy.saveFailed)
        : cause instanceof Error ? cause.message : String(cause);
    } finally {
      saving = false;
    }
  }
</script>

<div class="overlay" role="presentation">
  <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="template-rules-title" lang={localeTag(language)}>
    <header>
      <div><h2 id="template-rules-title">{displayNameFor(language, template.label, template.labelEn)} {ruleCopy.title}</h2><p>{ruleCopy.versionHint}</p></div>
      <button class="icon" aria-label="{ruleCopy.close}" onclick={onclose}><X size={18} /></button>
    </header>
    <div class="body">
      <div class="rule-types" aria-label="{ruleCopy.types}">
        <article><strong>{ruleCopy.duplicate}</strong><span>{ruleCopy.duplicateHint}</span></article>
        <article><strong>{ruleCopy.reference}</strong><span>{ruleCopy.referenceHint}</span></article>
        <article><strong>{ruleCopy.consistency}</strong><span>{ruleCopy.consistencyHint}</span></article>
      </div>
      <label for="template-rules-json">{ruleCopy.json}</label>
      <textarea id="template-rules-json" bind:value={source} spellcheck="false"></textarea>
      <p class="hint">{ruleCopy.rulesHint}</p>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
    </div>
    <footer><button onclick={onclose}>{ruleCopy.cancel}</button><button class="primary" disabled={saving} onclick={() => void save()}>{saving ? ruleCopy.saving : ruleCopy.save}</button></footer>
  </div>
</div>

<style>
  .overlay { position: fixed; z-index: 100; inset: 0; display: grid; place-items: center; padding: 24px; background: rgb(20 28 24 / 48%); }
  .dialog { display: flex; width: min(820px, 100%); max-height: calc(100vh - 48px); flex-direction: column; overflow: hidden; border: 1px solid var(--border); border-radius: 16px; background: var(--surface); }
  header, footer { display: flex; align-items: center; justify-content: space-between; padding: 18px 22px; border-bottom: 1px solid var(--border); }
  footer { justify-content: flex-end; gap: 8px; border-top: 1px solid var(--border); border-bottom: 0; }
  h2, p { margin: 0; } header p { margin-top: 4px; color: var(--text-3); font-size: 12px; }
  .body { display: grid; gap: 12px; overflow: auto; padding: 20px 22px; }
  .rule-types { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  article { display: grid; gap: 4px; padding: 10px; border-radius: 8px; background: var(--surface-2); }
  article strong, label { color: var(--text-1); font-size: 12px; } article span, .hint { color: var(--text-3); font-size: 11px; line-height: 1.5; }
  textarea { min-height: 300px; resize: vertical; padding: 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text-1); font: 12px/1.55 ui-monospace, monospace; }
  button { padding: 8px 12px; border: 1px solid var(--border); border-radius: 8px; background: transparent; } .icon { border: 0; } .primary { color: white; border-color: var(--primary); background: var(--primary); }
  .error { color: var(--error); font-size: 12px; }
  @media (max-width: 700px) { .rule-types { grid-template-columns: 1fr; } }
</style>
