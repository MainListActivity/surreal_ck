<script lang="ts">
  import type { TranscriptionUsage } from "../../lib/transcription-usage";
  import { quotaMessages } from "../../lib/i18n/quota";

  let { usage, languageTag }: { usage: TranscriptionUsage | null; languageTag: string } = $props();
  const copy = $derived(quotaMessages[languageTag.startsWith("zh") ? "zh" : "en"]);
  const hours = $derived(new Intl.NumberFormat(languageTag, { maximumFractionDigits: 2 }));
</script>

{#if usage}
  <div>
    <span>{copy.transcriptionQuota}</span>
    <strong>{copy.transcriptionHours(usage.usedHours > 0 && usage.usedHours < 0.01 ? `<${hours.format(0.01)}` : hours.format(usage.usedHours), hours.format(usage.totalHours))}</strong>
    {#if usage.unentitled}<p role="status">{copy.transcriptionUnentitled}</p>{:else if usage.exhausted}<p role="status">{copy.transcriptionExhausted}</p>{/if}
  </div>
{/if}

<style>
  strong { display: block; margin: 4px 0; }
  p { margin: 4px 0 0; }
</style>
