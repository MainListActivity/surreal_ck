<script lang="ts">
  import { locale, selectLocale } from "../lib/i18n/locale";
  import { workspaceCatalog } from "../lib/i18n/workspace";
</script>

<select
  aria-label={$workspaceCatalog.messages.picker}
  value={$locale}
  onchange={(event) => selectLocale(event.currentTarget.value === "en" ? "en" : "zh")}
>
  <option value="zh" lang="zh-CN">{$workspaceCatalog.messages.chinese}</option>
  <option value="en" lang="en-US">{$workspaceCatalog.messages.english}</option>
</select>

<style>
  select {
    color: var(--text-2);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 2px 4px;
    font: inherit;
  }
</style>
