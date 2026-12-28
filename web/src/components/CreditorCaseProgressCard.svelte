<script lang="ts">
  import { meetingCatalog } from "../lib/i18n/meeting";
  import { isFutureMeeting } from "../lib/meeting/roster-display";
  import { onMount } from "svelte";
  import { localeTag } from "../lib/i18n/locale";
  import { ClipboardList, Gavel, Megaphone, Users } from "@lucide/svelte";
  import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
  import { formatClaimPortalTime } from "@surreal-ck/shared/claims-portal";

  let { progress, loading, error }: {
    progress: CreditorCaseProgress | null;
    loading: boolean;
    error: string;
  } = $props();
  const copy = $derived($meetingCatalog.messages.creditorProgress);
  let displayNow = $state(Date.now());
  onMount(() => {
    const clock = setInterval(() => { displayNow = Date.now(); }, 1_000);
    return () => clearInterval(clock);
  });
</script>

<section class="overview" lang={localeTag($meetingCatalog.language)} aria-label={copy.title} aria-busy={loading}>
  <h3>{copy.title}</h3>
  {#if error}<p class="message" role="alert">{error}</p>{/if}
  {#if progress}
    <div class="stages">
      <section class="stage">
        <h4><Megaphone size={16} aria-hidden="true" /> {copy.announcements}</h4>
        <dl>
          <div><dt>{copy.published}</dt><dd>{copy.count(progress.publishedAnnouncements, "documents")}</dd></div>
          <div><dt>{copy.deadline}</dt><dd>{progress.latestFilingDeadline ?? copy.toBeAnnounced}</dd></div>
        </dl>
      </section>
      <section class="stage">
        <h4><ClipboardList size={16} aria-hidden="true" /> {copy.filing}</h4>
        <dl>
          <div><dt>{copy.roster}</dt><dd>{copy.count(progress.rosterSize, "people")}</dd></div>
          <div><dt>{copy.external}</dt><dd>{copy.count(progress.externalSubmitted, "filings")}</dd></div>
          <div><dt>{copy.needInfo}</dt><dd>{copy.count(progress.needsInfo, "entries")}</dd></div>
        </dl>
      </section>
      <section class="stage">
        <h4><Gavel size={16} aria-hidden="true" /> {copy.review}</h4>
        <dl>
          <div><dt>{copy.pending}</dt><dd>{copy.count(progress.pendingDecision, "entries")}</dd></div>
          <div><dt>{copy.decisions}</dt><dd>{copy.count(progress.publishedDecisions, "entries")}</dd></div>
        </dl>
      </section>
      <section class="stage">
        <h4><Users size={16} aria-hidden="true" /> {copy.meetings}</h4>
        <dl>
          <div><dt>{copy.rosterMeetings}</dt><dd>{copy.count(progress.rosterMeetingCount, "meetings")}</dd></div>
        </dl>
        {#if progress.latestOpenMeeting}
          <div class="meeting">
            <p class="message">{isFutureMeeting(progress.latestOpenMeeting.scheduledAt, displayNow) ? copy.upcomingMeeting : copy.latestMeeting}</p>
            <strong>{progress.latestOpenMeeting.title}</strong>
            <time datetime={progress.latestOpenMeeting.scheduledAt}>{formatClaimPortalTime(progress.latestOpenMeeting.scheduledAt)} · {$meetingCatalog.messages.announcements.beijingTime}</time>
          </div>
        {:else}
          <p class="message">{copy.noOpenMeeting}</p>
        {/if}
      </section>
    </div>
  {:else if loading}
    <p class="message" role="status">{copy.loading}</p>
  {/if}
</section>

<style>
  .overview { display: grid; gap: 10px; }
  h3 { font-size: 0.95rem; font-weight: 680; }
  .stages {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 9px;
  }
  .stage { min-width: 0; background: var(--muted); border-radius: 10px; padding: 10px 12px; }
  h4 { display: flex; align-items: center; gap: 6px; margin: 0 0 8px; font-size: 0.88rem; font-weight: 650; }
  h4 :global(svg) { color: #31638f; flex: none; }
  dl { display: grid; gap: 4px; }
  dl div { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 2px 7px; }
  dt, .message, time { color: var(--muted-foreground); font-size: 0.8rem; }
  dd { font-size: 0.83rem; font-weight: 650; font-variant-numeric: tabular-nums; }
  .meeting { overflow-wrap: anywhere; margin-top: 5px; }
  .meeting strong, time { display: block; }
  .meeting strong { font-size: 0.82rem; }
  .stage .message { margin-top: 5px; }
  @media (max-width: 700px) { .stages { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
