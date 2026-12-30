<script lang="ts">
  import { trialFormat } from "../../lib/i18n/workspace";
  import { quotaMessages } from "../../lib/i18n/quota";
  import { trialText } from "../../lib/i18n/trial-text";
  import type { Locale } from "../../lib/i18n/locale";
  import type { TrialStatus } from "../../lib/quota/trial";
  import { formatQuotaCount } from "../../lib/quota/presentation";

  let { trial, language, admin, details = false }: {
    trial: TrialStatus;
    language: Locale;
    admin: boolean;
    details?: boolean;
  } = $props();
  const copy = $derived(quotaMessages[language]);
  const deadline = $derived(trialFormat(language).datetime(trial.endsAt));
  const ended = $derived(trial.state === "ended" || (trial.state === "active" && trial.remainingSeconds === 0));
  const minutes = $derived(trial.remainingSeconds < 3600);
  const active = $derived(trial.state === "active" && trial.remainingSeconds > 0);
</script>

{#if ended}
  <aside role="status" class="trial-notice ended">
    <strong>{copy.trialEnded}</strong>
    {#if details}<span>{copy.trialDeadline(deadline)}</span>{/if}
    <span>{copy.trialImpact}</span>
    <span>{admin ? copy.trialAdmin : copy.trialMember}</span>
  </aside>
{:else if active && (details || trial.reminder)}
  <aside aria-label={copy.trialAria} class="trial-notice">
    {#if details}
      <strong>{copy.trialActive}</strong>
      {#if trial.fixture}<span>{copy.trialFixture}</span>{/if}
      <span>{copy.trialTime(deadline, formatQuotaCount(Math.ceil(trial.remainingSeconds / (minutes ? 60 : 3600)), language), formatQuotaCount(trial.allowance, language), minutes)}</span>
      <span>{copy.trialContent(trial.collections.map(c => trialText(c.label, language)).join(copy.listSeparator))}</span>
    {/if}
    {#if trial.reminder}<span role="status">{copy.trialReminder}</span>{/if}
    {#if details}<span>{trialText(trial.retention, language)}</span>{/if}
  </aside>
{:else if details && (trial.state === "provisioning" || trial.state === "converted")}
  <aside aria-label={copy.trialAria} class="trial-notice">
    <strong>{trial.state === "provisioning" ? copy.trialProvisioning : copy.trialConverted}</strong>
  </aside>
{/if}

<style>
  .trial-notice {
    display: grid;
    gap: 4px;
    padding: 14px 16px;
    border: 1px solid var(--border);
    border-radius: 12px;
    line-height: 1.55;
    font-size: 14px;
    overflow-wrap: anywhere;
    color: var(--text);
    background: var(--surface);
  }
  .ended {
    color: #784208;
    background: #fffbeb;
    border-color: #f1d290;
  }
</style>
