<script lang="ts">
  import { onMount } from "svelte";
  import { locale, localeTag } from "../../lib/i18n/locale";
  import { quotaNotice } from "../../lib/i18n/quota-notice";
  import { workspacePath } from "../../lib/route";
  import { canUpgradeWorkspace, loadTrialReminder } from "../../lib/quota/trial";
  import { dismissTrialReminder, nextTrialCheck, trialReminderBand, trialReminderDismissed,
    trialReminderKey, type TrialReminderBand } from "../../lib/quota/trial-reminder";

  let { slug, subject, database, admin }: { slug: string; subject: string; database: string; admin: boolean } = $props();
  let snapshot = $state<{ endsAt: string; band: TrialReminderBand } | null>(null);
  let eligible = $state(false);
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const key = $derived(trialReminderKey(subject, database));
  const copy = $derived(quotaNotice[$locale].trialExpiry);

  function storage() {
    try { return window.localStorage; } catch { return undefined; }
  }

  function cancel() {
    clearTimeout(timer);
    controller?.abort();
  }

  async function refresh() {
    if (document.visibilityState !== "visible") return;
    cancel();
    controller = new AbortController();
    const { signal } = controller;
    eligible = false;
    try {
      const data = await loadTrialReminder(slug, signal);
      if (signal.aborted) return;
      if (!data || !Number.isFinite(Date.parse(data.endsAt)) || !Number.isFinite(data.remainingMs) || data.remainingMs <= 0) {
        snapshot = null;
        return;
      }
      timer = setTimeout(() => void refresh(), nextTrialCheck(data.remainingMs));
      const band = trialReminderBand(data.remainingMs);
      snapshot = band && !trialReminderDismissed(storage(), key, data.endsAt, band) ? { endsAt: data.endsAt, band } : null;
      if (snapshot && admin) {
        const available = await canUpgradeWorkspace(slug, signal).catch(() => false);
        if (!signal.aborted) eligible = available;
      }
    } catch {
      if (!signal.aborted) snapshot = null;
    }
  }

  function hide() {
    if (!snapshot) return;
    dismissTrialReminder(storage(), key, snapshot.endsAt, snapshot.band);
    snapshot = null;
  }

  onMount(() => {
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    const onDismissedElsewhere = (event: StorageEvent) => {
      if (event.key === key && snapshot && trialReminderDismissed(storage(), key, snapshot.endsAt, snapshot.band)) snapshot = null;
    };
    void refresh();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("storage", onDismissedElsewhere);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("storage", onDismissedElsewhere);
    };
  });

  const date = $derived(snapshot ? new Intl.DateTimeFormat(localeTag($locale), { dateStyle: "medium", timeStyle: "short" })
    .format(new Date(snapshot.endsAt)) : "");
</script>

{#if snapshot}
  <aside class="trial-expiry-reminder" aria-label={copy.title} data-reminder-band={snapshot.band} lang={localeTag($locale)}>
    <p role="status"><strong>{copy.headline(snapshot.band)}</strong>
      <span>{copy.date(date)}</span>
      <span>{copy.noCharge}</span>
      {#if !admin}<span>{copy.contactAdmin}</span>{:else if !eligible}<span>{copy.contactBilling}</span>{/if}
    </p>
    {#if admin && eligible}
      <a href={workspacePath(slug, "admin")} target="_blank" rel="noopener noreferrer">{copy.upgrade}</a>
    {/if}
    <button type="button" onclick={hide} aria-label={copy.dismiss}>{copy.hide}</button>
  </aside>
{/if}

<style>
  .trial-expiry-reminder {
    display: flex;
    align-items: center;
    gap: .25rem .75rem;
    flex: none;
    flex-wrap: wrap;
    border-bottom: 1px solid var(--border);
    background: var(--warning-bg);
    color: var(--text-1);
    padding: .5rem .75rem;
    font-size: var(--fs-sm);
  }
  p { display: flex; flex: 1 1 18rem; align-items: baseline; flex-wrap: wrap; gap: .1rem .5rem; margin: 0; }
  a, button { color: inherit; text-decoration: underline; text-underline-offset: .18em; }
  button { background: transparent; border: 0; padding: .25rem .4rem; cursor: pointer; }
</style>
