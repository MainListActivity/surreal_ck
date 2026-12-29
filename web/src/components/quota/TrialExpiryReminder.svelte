<script module lang="ts">
  // Per-document, per existing reminder key: a bounded retry budget and
  // last *displayed* reminder. This presentation-only snapshot is never used
  // to determine expiry/entitlements, persisted, or shared across scopes.
  type FailureRound = { attempts: number; due?: number };
  type DisplayedReminder = { endsAt: string; band: 1 | 3 | 7 };
  const failedRounds = new Map<string, FailureRound>();
  const lastDisplayed = new Map<string, DisplayedReminder>();
  function rememberBounded<T>(map: Map<string, T>, key: string, value: T) {
    if (map.size >= 64 && !map.has(key)) map.delete(map.keys().next().value!);
    map.set(key, value);
  }
  function rememberRound(key: string, round: FailureRound) { rememberBounded(failedRounds, key, round); }
</script>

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
  let readUnconfirmed = $state(false);
  let reading = $state(false);
  // Initial read plus at most three failed-read retries per round. Normal
  // successful reminder-boundary checks retain their own existing schedule.
  const failureDelays = [15_000, 30_000, 60_000] as const;
  let failedAttempts = 0;
  let retryDue: number | undefined;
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

  function armFailureTimer() {
    if (retryDue === undefined) return;
    const wait = Math.max(0, Math.ceil(retryDue - performance.now()));
    timer = setTimeout(() => {
      if (retryDue !== undefined && performance.now() < retryDue) armFailureTimer();
      else void refresh();
    }, wait);
  }

  function rememberFailureRound(schedule: boolean) {
    const delay = failureDelays[failedAttempts - 1];
    retryDue = delay === undefined ? undefined : performance.now() + delay;
    rememberRound(key, { attempts: failedAttempts, due: retryDue });
    if (schedule) armFailureTimer();
  }

  async function refresh(manual = false) {
    if (document.visibilityState !== "visible" || reading) return;
    // Visibility events cannot restart a failed round, increase its budget or
    // trigger fresh requests before its due time. An explicit click may.
    const automatic = !manual && readUnconfirmed;
    if (manual) {
      failedAttempts = 0;
      retryDue = undefined;
      failedRounds.delete(key);
    } else if (automatic) {
      if (retryDue === undefined || performance.now() < retryDue) return;
      // Reserve the attempt when it starts. Navigating away during a failed
      // round cancels the query, but does not grant another immediate retry.
      failedAttempts += 1;
      rememberFailureRound(false);
    }
    cancel();
    controller = new AbortController();
    const { signal } = controller;
    reading = true;
    eligible = false;
    try {
      const data = await loadTrialReminder(slug, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
      if (signal.aborted) return;
      if (data && (!Number.isFinite(Date.parse(data.endsAt)) || !Number.isFinite(data.remainingMs))) {
        throw new Error("trial-status-unconfirmed");
      }
      readUnconfirmed = false;
      failedAttempts = 0;
      retryDue = undefined;
      failedRounds.delete(key);
      if (!data || data.remainingMs <= 0) {
        snapshot = null;
        lastDisplayed.delete(key);
        return;
      }
      timer = setTimeout(() => void refresh(), nextTrialCheck(data.remainingMs));
      const band = trialReminderBand(data.remainingMs);
      snapshot = band && !trialReminderDismissed(storage(), key, data.endsAt, band) ? { endsAt: data.endsAt, band } : null;
      if (snapshot) rememberBounded(lastDisplayed, key, { ...snapshot });
      else lastDisplayed.delete(key);
      // Eligibility is an independent, optional normal read. Its failure must
      // not hide the verified trial status or spend the status retry budget.
      if (snapshot && admin) {
        void canUpgradeWorkspace(slug, AbortSignal.any([signal, AbortSignal.timeout(20_000)])).then((available) => {
          if (!signal.aborted) eligible = available;
        }, () => { /* keep the ordinary contact-billing instruction */ });
      }
    } catch {
      if (!signal.aborted) {
        readUnconfirmed = true;
        if (!automatic) failedAttempts += 1;
        rememberFailureRound(true);
      }
    } finally {
      if (!signal.aborted) reading = false;
    }
  }

  function hide() {
    if (!snapshot) return;
    dismissTrialReminder(storage(), key, snapshot.endsAt, snapshot.band);
    lastDisplayed.delete(key);
    snapshot = null;
  }

  onMount(() => {
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    const onDismissedElsewhere = (event: StorageEvent) => {
      if (event.key === key && snapshot && trialReminderDismissed(storage(), key, snapshot.endsAt, snapshot.band)) {
        snapshot = null;
        lastDisplayed.delete(key);
      }
    };
    const previous = lastDisplayed.get(key);
    if (previous && !trialReminderDismissed(storage(), key, previous.endsAt, previous.band)) snapshot = { ...previous };
    else lastDisplayed.delete(key);
    const remembered = failedRounds.get(key);
    if (remembered) {
      readUnconfirmed = true;
      failedAttempts = remembered.attempts;
      retryDue = remembered.due;
      if (retryDue !== undefined) {
        if (retryDue <= performance.now()) void refresh();
        else armFailureTimer();
      }
    } else void refresh();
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

{#if readUnconfirmed}
  <aside class="trial-expiry-reminder" aria-label={copy.title} lang={localeTag($locale)}>
    <p role="alert">{copy.unconfirmed}
      {#if snapshot}
        <strong>{copy.lastConfirmedHeadline(copy.headline(snapshot.band))}</strong>
        <span>{copy.lastConfirmedDate(date)}</span>
        <span>{copy.noCharge}</span>
        {#if !admin}<span>{copy.contactAdmin}</span>{:else}<span>{copy.contactBilling}</span>{/if}
      {/if}
      {#if reading}<span>{copy.reading}</span>{/if}
    </p>
    <button type="button" disabled={reading} onclick={() => void refresh(true)}>{copy.retry}</button>
  </aside>
{:else if snapshot}
  <aside class="trial-expiry-reminder" aria-label={copy.title} data-reminder-band={snapshot.band} lang={localeTag($locale)}>
    <p role="status"><strong>{copy.headline(snapshot.band)}</strong>
      <span>{copy.date(date)}</span>
      <span>{copy.noCharge}</span>
      {#if reading}<span>{copy.reading}</span>{/if}
      {#if !admin}<span>{copy.contactAdmin}</span>{:else if !eligible}<span>{copy.contactBilling}</span>{/if}
    </p>
    {#if admin && eligible}
      <a href={workspacePath(slug, "admin")} target="_blank" rel="noopener noreferrer">{copy.upgrade}</a>
    {/if}
    <button type="button" onclick={hide} aria-label={copy.dismiss}>{copy.hide}</button>
  </aside>
{:else if reading}
  <aside class="trial-expiry-reminder" aria-label={copy.title} lang={localeTag($locale)}>
    <p role="status">{copy.reading}</p>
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
