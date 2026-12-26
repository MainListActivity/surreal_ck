<script lang="ts">
  import { withBeijingZone } from "../../lib/beijing-time-display";
  import { meetingCatalog, rosterIssueText, voterStandingText } from "../../lib/i18n/meeting";
  import { onMount } from "svelte";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import { archivedBallotText, ballotExclusion } from "@surreal-ck/shared/roster-meeting-voting";
  import type { MeetingVoterStanding } from "../../lib/meeting/roster";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import type { createPublicRosterApi } from "../../lib/meeting/roster";
  import { canCastRosterBallot, downloadMeetingFile, isPollClosed, type RosterBallot, type RosterPoll } from "../../lib/meeting/roster-polls";

  const copy = $derived($meetingCatalog.messages.rosterMeetingPolls);
  const feedbackCopy = $derived($meetingCatalog.messages.feedback);

  let { api, attendeeName, ended, voterStanding, polls: providedPolls, onrefresh, onvote }: {
    api: ReturnType<typeof createPublicRosterApi>; attendeeName: string; ended: boolean; polls?: RosterPoll[]; voterStanding?: MeetingVoterStanding;
    onrefresh?: () => void; onvote?: (id: string, ballot: RosterBallot) => void;
  } = $props();
  let localPolls = $state<RosterPoll[]>();
  const polls = $derived(ended ? localPolls ?? providedPolls : providedPolls ?? localPolls);
  let now = $state(Date.now());
  let loadError = $state("");
  let actionError = $state("");
  let busy = $state("");
  type Attempt = { option: string; note?: string; requestId: string };
  let drafts = $state<Record<string, { option: string; note: string; attempt?: Attempt }>>({});
  let disposed = false;
  let poller: AdaptivePoller | undefined;
  let wasEnded: boolean | undefined;
  let revision = 0;

  async function refresh() {
    if (busy || disposed) return;
    const requested = revision;
    try {
      const next = await api.polls();
      if (!disposed && requested === revision) { localPolls = next; loadError = ""; }
    } catch (cause) {
      if (!disposed && requested === revision) {
        loadError = rosterIssueText(cause, copy.loadFailed, $meetingCatalog.language, feedbackCopy);
        if (isTerminalPollingError(cause)) {
          localPolls = [];
          drafts = {};
        }
      }
      throw cause;
    }
  }

  function requestRefresh() {
    if (disposed) return;
    now = Date.now();
    if (ended) void refresh().catch(() => undefined);
    else if (onrefresh) onrefresh();
    else poller?.nudge();
  }

  function edit(poll: RosterPoll) {
    actionError = "";
    drafts[poll.id] = { option: poll.ballot?.option ?? "", note: poll.ballot?.note ?? "" };
  }

  async function vote(event: SubmitEvent, poll: RosterPoll) {
    event.preventDefault();
    const draft = drafts[poll.id];
    if (busy || !draft?.option || !canCastRosterBallot(poll, Date.now(), ended)) return;
    busy = poll.id;
    actionError = "";
    try {
      const note = draft.note.trim() || undefined;
      const attempt = draft.attempt?.option === draft.option && draft.attempt.note === note
        ? draft.attempt : { option: draft.option, note, requestId: crypto.randomUUID() };
      draft.attempt = attempt;
      const ballot = await api.vote(poll.id, attempt);
      if (!disposed) {
        revision++;
        if (onvote) onvote(poll.id, ballot);
        else localPolls = localPolls?.map((item) => item.id === poll.id ? { ...item, ballot } : item);
        delete drafts[poll.id];
      }
    } catch (cause) {
      if (!disposed) {
        actionError = rosterIssueText(cause, copy.submitUncertain, $meetingCatalog.language, feedbackCopy);
      }
    } finally {
      busy = "";
      requestRefresh();
    }
  }

  async function receipt(poll: RosterPoll) {
    if (busy || !poll.ballot) return;
    const { receiptNo } = poll.ballot;
    const attendee = Array.from(attendeeName.trim() || copy.attendee).slice(0, 20).join("");
    const title = Array.from(poll.title).slice(0, 32).join("");
    actionError = "";
    busy = poll.id;
    try {
      const file = await api.receipt(poll.id, $meetingCatalog.language);
      if (!disposed) downloadMeetingFile(file, `${attendee}-${title}-${receiptNo}.pdf`);
    } catch (cause) {
      if (!disposed) actionError = rosterIssueText(cause, copy.receiptFailed, $meetingCatalog.language, feedbackCopy);
    } finally { busy = ""; }
  }

  $effect(() => {
    if (ended && wasEnded === false) poller?.stop();
    wasEnded = ended;
    if (polls) now = Date.now();
  });

  onMount(() => {
    if (!onrefresh && providedPolls === undefined) {
      poller = createAdaptivePoller({
        refresh,
        getIntervalMs: () => ended ? null : localPolls?.some(({ deadline }) => !isPollClosed(deadline, Date.now())) ? 6_000 : 12_000,
      });
      poller.nudge();
    }
    return () => { disposed = true; poller?.destroy(); };
  });
</script>

<section class="ui-native polls" aria-label={copy.meetingVoting}>
  <header class="polls-head"><h2>{copy.meetingVoting}</h2>
  <button class="refresh" disabled={!!busy} onclick={requestRefresh}>{copy.refresh}</button></header>
  {#if !polls && !loadError}<p role="status">{copy.loading}</p>{/if}
  {#if loadError}<p role="alert">{loadError}</p>{/if}
  {#if actionError}<p role="alert">{actionError}</p>{/if}
  {#each polls ?? [] as poll (poll.id)}
    {@const draft = drafts[poll.id]}
    {@const editable = canCastRosterBallot(poll, now, ended)}
    {@const exclusion = !ended && voterStanding && !("modeLabel" in voterStanding) ? ballotExclusion(voterStanding, poll.matterType) : undefined}
    {@const tally = ended ? archivedBallotText($meetingCatalog.language, poll.ballot?.archivedCounted) : exclusion && copy.ballotExclusions[exclusion]}
    <article>
      <h3>{poll.title}</h3>
      <p class="meta"><span class="tag" class:open={!(ended || isPollClosed(poll.deadline, now))}>{ended || isPollClosed(poll.deadline, now) ? copy.closed : copy.open}</span> {poll.allowChange ? copy.canRevote : copy.cannotRevote}</p>
      <p class="meta">{copy.deadline}{" "}<time datetime={poll.deadline}>{formatBeijingTime(poll.deadline)}</time></p>
      {#if poll.correctedAt}<p class="standing" role="note">{copy.resultCorrected}{" "}<time datetime={poll.correctedAt}>{withBeijingZone(formatBeijingTime(poll.correctedAt))}</time></p>{/if}
      <details><summary>{copy.revision}</summary><code>{poll.version}</code></details>
      {#if poll.ballot}
        <div role="status">
          <p class="recorded">{copy.voteRecorded}{" "}{poll.options.find(({ key }) => key === poll.ballot?.option)?.label ?? poll.ballot.option}</p>
          {#if tally}<p class="standing">{tally}</p>{/if}
        </div>
        <p>{copy.submissionTime}{" "}<time datetime={poll.ballot.at}>{formatBeijingTime(poll.ballot.at)}</time></p>
        <p>{copy.receiptNumber} <code>{poll.ballot.receiptNo}</code></p>
        {#if poll.ballot.note}<p>{copy.writtenComment}{poll.ballot.note}</p>{/if}
        <button disabled={!!busy} onclick={() => void receipt(poll)}>{copy.downloadReceipt}</button>
      {/if}
      {#if editable}
        {#if draft}
          <form onsubmit={(event) => void vote(event, poll)}>
            <p class="standing">{voterStanding ? voterStandingText(voterStanding, $meetingCatalog.language, $meetingCatalog.messages.voting) : copy.noVotingWeight}</p>
            {#if exclusion}<p>{copy.exclusionBeforeSubmit}</p>{/if}
            <label>{copy.chooseOption}
              <select required bind:value={draft.option} disabled={!!busy}>
                <option value="" disabled>{copy.select}</option>
                {#each poll.options as option (option.key)}<option value={option.key}>{option.label}</option>{/each}
              </select>
            </label>
            <label>{copy.writtenObjection}<textarea bind:value={draft.note} disabled={!!busy}></textarea></label>
            <div class="actions">
              <button class="primary" disabled={!!busy || !draft.option}>{exclusion ? copy.recordSelection : copy.submit}</button>
              <button type="button" disabled={!!busy} onclick={() => { delete drafts[poll.id]; }}>{copy.cancel}</button>
            </div>
          </form>
        {:else}
          <button class="primary" disabled={!!busy} onclick={() => edit(poll)}>
            {#if exclusion}{poll.ballot ? copy.changeSelection : copy.recordSelection}
            {:else}{poll.ballot ? copy.changeVote : copy.castVote}{/if}
          </button>
        {/if}
      {/if}
    </article>
  {:else}
    {#if polls && !loadError}<p>{copy.noPolls}</p>{/if}
  {/each}
</section>

<style>
  .polls { display: grid; gap: 0.75rem; }
  .polls-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem; margin-top: 0.5rem; }
  article, form, label { display: grid; gap: 0.5rem; }
  article { gap: 0.6rem; padding: 1.1rem 1.25rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); box-shadow: var(--shadow-xs); }
  article > :global(button) { justify-self: start; }
  p { margin: 0; color: var(--text-1); font-size: var(--fs-md); }
  .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; color: var(--text-3); font-size: var(--fs-sm); }
  .standing { padding: 0.6rem 0.75rem; border-left: 3px solid var(--info); background: var(--info-bg); }
  .tag { padding: 0.05rem 0.55rem; border-radius: var(--radius-pill); background: var(--soft); color: var(--text-2); font-size: var(--fs-xs); font-weight: 600; }
  .tag.open { background: var(--success-bg); color: var(--success); }
  .recorded { padding: 0.55rem 0.8rem; border-radius: var(--radius-control); background: var(--primary-light); color: var(--primary-hover); font-weight: 650; }
  details { color: var(--text-3); font-size: var(--fs-sm); }
  summary { cursor: pointer; }
  code { overflow-wrap: anywhere; font-size: var(--fs-sm); }
  form { gap: 0.85rem; padding-top: 0.75rem; border-top: 1px dashed var(--border); }
  label { color: var(--text-1); font-weight: 600; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  @media (pointer: coarse), (max-width: 640px) { .polls :global(button) { min-height: 44px; } }
</style>
