<script lang="ts">
  import { locale, selectLocale, type Locale } from "../lib/i18n/locale";
  import { languagePickerZh } from "../lib/i18n/language-picker.zh";
  import { languagePickerEn } from "../lib/i18n/language-picker.en";

  let { selected, label, onselect = selectLocale }: {
    selected?: Locale; label?: string; onselect?: (language: Locale) => void;
  } = $props();

  // Public meeting pages must not wait for the workspace catalog to announce the selector.
  const language = $derived(selected ?? $locale);
  const copy = $derived(language === "en" ? languagePickerEn : languagePickerZh);
</script>

<select
  aria-label={label ?? copy.picker}
  value={language}
  onchange={(event) => onselect(event.currentTarget.value === "en" ? "en" : "zh")}
>
  <option value="zh" lang="zh-CN">{copy.chinese}</option>
  <option value="en" lang="en-US">{copy.english}</option>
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
