<script lang="ts">
  import { withBeijingZone } from "../../lib/beijing-time-display";
  import { untrack } from "svelte";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import type { ManagedCreditorAnnouncement } from "@surreal-ck/shared/creditor-announcements";
  import { formatVotingAmount, REORG_VOTING_GROUP_KEYS, RESOLUTION_THRESHOLD_KINDS } from "@surreal-ck/shared/roster-polls";
  import type { ArchivedTallyBasis, FrozenVotingBasis, RosterMeetingTally } from "@surreal-ck/shared/roster-meeting-tally";
  import type { CorrectedPersonState, CorrectedPoll, CorrectedPollSummary, ResultCorrectionChanges, ResultCorrectionOutcome, ResultCorrectionPreview, ResultCorrectionVersion } from "@surreal-ck/shared/roster-result-correction";
  import { createCreditorAnnouncementsApi } from "../../lib/creditor-announcements-api";
  import { meetingCatalog } from "../../lib/i18n/meeting";
  import { meetingEn } from "../../lib/i18n/meeting.en";
  import { meetingZh } from "../../lib/i18n/meeting.zh";
  import type { createRosterAdminApi, RosterMeeting } from "../../lib/meeting/roster-admin";
  import {
    correctablePeople, correctionChanges, currentRules, outdatedAnnouncements, type CorrectablePerson, type CorrectionForm,
  } from "../../lib/meeting/roster-correction";
  import { RosterRequestError } from "../../lib/meeting/roster";
  import { downloadMeetingFile, type RosterPollResult } from "../../lib/meeting/roster-polls";

  let { api, slug, meeting, polls, basis, frozen, tally, onchanged, editing = $bindable(false) }: {
    api: ReturnType<typeof createRosterAdminApi>;
    slug: string;
    meeting: RosterMeeting;
    polls: RosterPollResult[];
    basis: ArchivedTallyBasis;
    frozen: FrozenVotingBasis[];
    tally: RosterMeetingTally;
    onchanged: () => void;
    /** 有未提交的更正内容。 */
    editing?: boolean;
  } = $props();
  const copy = $derived($meetingCatalog.messages.resultCorrection);
  const votingCopy = $derived($meetingCatalog.messages.voting);
  const SHOWN = 20;

  const version = $derived(basis.correction?.version ?? 1);
  let form = $state<CorrectionForm>();
  let baseVersion = $state(1);
  let baseRules: CorrectionForm["rules"];
  let nextKey = 0;
  let search = $state("");
  let reason = $state("");
  let pending = $state.raw<{ preview: ResultCorrectionPreview; changes: ResultCorrectionChanges }>();
  let busy = $state(false);
  let error = $state("");
  let stale = $state(false);
  let savedVersion = $state(0);
  let versions = $state.raw<ResultCorrectionVersion[]>([]);
  let versionsError = $state(false);
  let outdated = $state.raw<ManagedCreditorAnnouncement[]>([]);
  let disposed = false;

  const people = $derived(form ? correctablePeople(tally, basis, polls) : []);
  const chosen = $derived(new Set(form?.people.map(({ subject }) => subject)));
  const matches = $derived(search.trim() ? people.filter(({ name, subject }) => !chosen.has(subject) && name.includes(search.trim())) : []);
  const grouped = $derived(form?.rules.threshold === "reorganization_grouped");
  $effect(() => { editing = form !== undefined; });

  function open() {
    error = ""; stale = false; savedVersion = 0; search = reason = ""; pending = undefined;
    baseVersion = version;
    baseRules = currentRules(tally, basis, frozen);
    form = { people: [], rules: currentRules(tally, basis, frozen), offline: {} };
  }
  function close() { form = undefined; pending = undefined; error = ""; stale = false; }
  function pick(person: CorrectablePerson) {
    form?.people.push({ key: nextKey++, subject: person.subject, name: person.name, weight: person.weight, securedOnly: person.securedOnly,
      attended: person.attended, groups: { ...person.groups }, remove: false, original: person });
    search = "";
  }
  function addPerson() {
    form?.people.push({ key: nextKey++, name: "", weight: undefined, securedOnly: false, attended: false, groups: {}, remove: false });
  }
  function setOffline(poll: string, action: string) {
    if (!form) return;
    const { [poll]: _dropped, ...rest } = form.offline;
    const recorded = tally.evaluations.get(poll);
    const current = recorded?.threshold === "reorganization_grouped" ? recorded.employeeOfflineBallot : undefined;
    form.offline = action === "set" ? { ...rest, [poll]: { action, entry: { approveCount: 0, approveAmount: 0, nonApproveCount: 0, nonApproveAmount: 0, ...current } } }
      : action === "remove" ? { ...rest, [poll]: { action } } : rest;
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true; error = ""; stale = false;
    try { await action(); }
    catch (cause) {
      if (disposed) return;
      stale = cause instanceof RosterRequestError && cause.code === "meeting-correction-stale";
      error = $meetingCatalog.language === "zh" && cause instanceof Error ? cause.message : copy.submitFailed;
    } finally { busy = false; }
  }
  function previewCorrection(event: SubmitEvent) {
    event.preventDefault();
    const current = form;
    if (!current || !reason.trim()) return;
    void run(async () => {
      const changes = correctionChanges($state.snapshot(current) as CorrectionForm, baseRules);
      const preview = await api.previewCorrection(meeting.id, baseVersion, changes);
      if (!disposed) pending = { preview, changes };
    });
  }
  function confirmCorrection() {
    const ready = pending;
    if (!ready) return;
    void run(async () => {
      const saved = await api.correctResult(meeting.id, { baseVersion, changes: ready.changes, reason: reason.trim(), digest: ready.preview.digest });
      if (disposed) return;
      close();
      savedVersion = saved.version;
      onchanged();
    });
  }

  async function loadVersions() {
    versionsError = false;
    try {
      const loaded = await api.corrections(meeting.id);
      if (disposed) return;
      versions = loaded;
      const latest = loaded.at(-1);
      outdated = [];
      if (!latest) return;
      const rows = await createCreditorAnnouncementsApi(slug).list().catch(() => []);
      const titles = [meetingZh, meetingEn].map(({ resolutionNotice }) => resolutionNotice.title(meeting.title));
      if (!disposed) outdated = outdatedAnnouncements(rows, meeting.title, latest.correctedAt, titles);
    } catch { if (!disposed) versionsError = true; }
  }
  $effect(() => { void version; untrack(() => void loadVersions()); });
  $effect(() => () => { disposed = true; });

  async function downloadRecord(entry: ResultCorrectionVersion) {
    await run(async () => downloadMeetingFile(await api.correctionEvidence(meeting.id, entry.version), `${meeting.title}-correction-v${entry.version}.json`));
  }

  function personText(state: CorrectedPersonState | undefined) {
    if (!state) return copy.notCounted;
    const shares = REORG_VOTING_GROUP_KEYS.flatMap((key) => state.groups?.[key] ? [`${votingCopy.groups[key]} ${formatVotingAmount(state.groups[key])}`] : []);
    const weight = shares.length ? shares.join(" / ") : state.securedOnly ? copy.securedOnly : formatVotingAmount(state.weight);
    return `${weight} · ${state.attended ? copy.present : copy.absent}`;
  }
  /** 对照表的一行：同一项目更正前后的文字。 */
  function comparison({ before, after }: CorrectedPoll): Array<[string, string, string]> {
    const row = (label: string, read: (side: CorrectedPollSummary) => string): [string, string, string] => [label, read(before), read(after)];
    const amount = formatVotingAmount;
    const groups = REORG_VOTING_GROUP_KEYS.filter((key) => [before, after].some((side) => side.groups?.some((group) => group.key === key)));
    return [
      row(copy.outcome, ({ outcome }) => copy[outcome]),
      row(copy.threshold, ({ threshold }) => votingCopy.thresholds[threshold]),
      ...(before.basis || after.basis ? [
        ...after.results.map(({ key, label }) => row(copy.option(label), ({ results, basis: counted }) => {
          const option = results.find((result) => result.key === key);
          return counted && option ? `${option.count} / ${amount(option.weight)}` : "—";
        })),
        row(copy.attendeesBasis, ({ basis: counted }) => counted ? String(counted.totalAttendees) : "—"),
        row(copy.amountBasis, ({ basis: counted }) => counted ? amount(counted.totalUnsecuredWeight) : "—"),
      ] : []),
      ...groups.map((key) => row(copy.groupRow(votingCopy.groups[key]), (side) => {
        const group = side.groups?.find((entry) => entry.key === key);
        return group ? `${group.approveCount} / ${group.totalAttendees}, ${amount(group.approveAmount)} / ${amount(group.totalAmount)} · ${votingCopy.outcomes[group.status]}` : "—";
      })),
      ...(before.offline || after.offline ? [row(copy.offlineRow, ({ offline }) =>
        offline ? `${offline.approveCount} / ${offline.nonApproveCount}, ${amount(offline.approveAmount)} / ${amount(offline.nonApproveAmount)} · ${offline.reference}` : copy.none)] : []),
      ...(before.approveKey === after.approveKey ? [] : [row($meetingCatalog.messages.rosterMeetingRecords.yesOption, ({ approveKey, results }) =>
        results.find(({ key }) => key === approveKey)?.label ?? approveKey)]),
    ];
  }
</script>

{#snippet outcomeTables(outcome: Pick<ResultCorrectionOutcome, "polls" | "people" | "offlineBackfilled">)}
  {#each outcome.polls as poll (poll.id)}
    {@const rows = comparison(poll)}
    <div class="table">
      <table aria-label={`${copy.compare} ${poll.title}`}>
        <caption>{poll.title}{#if poll.snapshot}<span class="hint"> {$meetingCatalog.messages.tallyNotice.kinds.corrected_snapshot}</span>{/if}
          {#if rows.every(([, left, right]) => left === right)}<span class="hint"> {copy.noChange}</span>{/if}</caption>
        <thead><tr><th scope="col">{copy.item}</th><th scope="col">{copy.before}</th><th scope="col">{copy.after}</th></tr></thead>
        <tbody>
          {#each rows as [label, left, right] (label)}
            <tr class:changed={left !== right}><th scope="row">{label}</th><td>{left}</td><td>{right}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/each}
  {#if outcome.offlineBackfilled.length}<p class="hint">{copy.offlineBackfilled}</p>{/if}
  {#if outcome.people.length}
    <div class="table">
      <table aria-label={copy.peopleChanges}>
        <caption>{copy.peopleChanges}</caption>
        <thead><tr><th scope="col">{copy.name}</th><th scope="col">{copy.before}</th><th scope="col">{copy.after}</th></tr></thead>
        <tbody>
          {#each outcome.people as person (person.subject)}
            <tr><th scope="row">{person.name}</th><td>{personText(person.before)}</td><td>{personText(person.after)}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
{/snippet}

<section class="correction" aria-label={copy.heading}>
  <h4>{copy.heading}</h4>
  <p class="hint">{copy.intro}</p>
  {#if savedVersion}<p role="status">{copy.saved(savedVersion)}</p>{/if}
  {#if basis.correction}
    {#if outdated.length}
      <div class="warning" role="alert">
        <p>{copy.publishedAnnouncements(outdated.length)}</p>
        <ul>{#each outdated as row (row.id)}<li>{row.title}</li>{/each}</ul>
      </div>
    {:else}<p class="hint" role="note">{copy.publishedReminder}</p>{/if}
  {/if}

  {#if !form}
    <button type="button" disabled={!polls.length} onclick={open}>{copy.start}</button>
  {:else if pending}
    <h5>{copy.compare}</h5>
    {@render outcomeTables(pending.preview)}
    <p><strong>{copy.reasonLabel}</strong><span class="reason">{reason}</span></p>
    <p class="hint">{copy.confirmHint}</p>
    <div class="actions">
      <button type="button" class="primary" disabled={busy || stale} onclick={confirmCorrection}>{busy ? copy.saving : copy.confirm}</button>
      <button type="button" disabled={busy} onclick={() => { pending = undefined; error = ""; }}>{copy.back}</button>
    </div>
  {:else}
    <form onsubmit={previewCorrection}>
      {#if frozen.length}<p class="warning">{copy.snapshotWarning}</p>{/if}
      <fieldset disabled={busy}>
        <legend>{copy.people}</legend>
        <p class="hint">{copy.peopleHint}</p>
        <label>{copy.search}<input type="search" bind:value={search} /></label>
        {#if search.trim()}
          {#each matches.slice(0, SHOWN) as person (person.subject)}
            <button type="button" onclick={() => pick(person)}>{copy.pick(person.name)}{#if !person.listed}（{copy.outside}）{/if}</button>
          {:else}<p class="hint">{copy.noMatch}</p>{/each}
          {#if matches.length > SHOWN}<p class="hint">{copy.searchLimit(matches.length - SHOWN)}</p>{/if}
        {/if}
        <button type="button" onclick={addPerson}>{copy.addPerson}</button>
        {#each form.people as person (person.key)}
          <div class="person" role="group" aria-label={person.name || copy.addPerson}>
            {#if person.original}<strong>{person.name}</strong>{#if !person.original.listed}<span class="hint">{copy.outside}</span>{/if}
            {:else}<label>{copy.name}<input required maxlength="200" bind:value={person.name} /></label>{/if}
            {#if !person.remove}
              {#if grouped}
                {#each REORG_VOTING_GROUP_KEYS as key (key)}
                  <label>{copy.share(votingCopy.groups[key])}<input type="number" min="0" step="0.0001" bind:value={person.groups[key]} /></label>
                {/each}
              {:else}
                <label>{copy.weight}<input type="number" min="0" step="0.0001" disabled={person.securedOnly} bind:value={person.weight} /></label>
                <label class="check"><input type="checkbox" bind:checked={person.securedOnly} /> {copy.securedOnly}</label>
              {/if}
              {#if person.original?.voted}<span class="hint">{copy.votedCannotAbsent}</span>
              {:else}<label class="check"><input type="checkbox" bind:checked={person.attended} /> {copy.attended}</label>{/if}
            {/if}
            {#if person.original?.listed}<label class="check"><input type="checkbox" bind:checked={person.remove} /> {copy.removePerson}</label>{/if}
            <button type="button" onclick={() => { form!.people = form!.people.filter(({ key }) => key !== person.key); }}>{copy.undo(person.name)}</button>
          </div>
        {/each}
      </fieldset>

      <fieldset disabled={busy}>
        <legend>{copy.rules}</legend>
        <label>{copy.threshold}
          <select bind:value={form.rules.threshold}>{#each RESOLUTION_THRESHOLD_KINDS as kind (kind)}<option value={kind}>{votingCopy.thresholds[kind]}</option>{/each}</select>
        </label>
        <p class="hint">{copy.blankAuto}</p>
        {#if grouped}
          {#each REORG_VOTING_GROUP_KEYS as key (key)}
            {@const label = votingCopy.groups[key]}
            <div class="actions">
              <label>{copy.groupAttendees(label)}<input type="number" min="0" step="1" value={form.rules.groups[key]?.totalAttendees}
                oninput={(event) => { form!.rules.groups[key] = { ...form!.rules.groups[key], totalAttendees: event.currentTarget.valueAsNumber }; }} /></label>
              <label>{copy.groupAmount(label)}<input type="number" min="0" step="0.0001" value={form.rules.groups[key]?.totalAmount}
                oninput={(event) => { form!.rules.groups[key] = { ...form!.rules.groups[key], totalAmount: event.currentTarget.valueAsNumber }; }} /></label>
            </div>
          {/each}
        {:else}
          <div class="actions">
            <label>{copy.totalAttendees}<input type="number" min="0" step="1" bind:value={form.rules.totalAttendees} /></label>
            <label>{copy.totalUnsecured}<input type="number" min="0" step="0.0001" bind:value={form.rules.totalUnsecuredWeight} /></label>
          </div>
        {/if}
        {#each polls as poll (poll.id)}
          <label>{copy.approveOption(poll.title)}
            <select bind:value={form.rules.approveKeys[poll.id]}>{#each poll.results as result (result.key)}<option value={result.key}>{result.label}</option>{/each}</select>
          </label>
        {/each}
      </fieldset>

      {#if grouped}
        <fieldset disabled={busy}>
          <legend>{copy.offline}</legend>
          <p class="hint">{copy.offlineHint}</p>
          {#each polls as poll (poll.id)}
            {@const edit = form.offline[poll.id]}
            {@const recorded = tally.evaluations.get(poll.id)}
            <select aria-label={`${copy.offline} ${poll.title}`} value={edit?.action ?? ""} onchange={(event) => setOffline(poll.id, event.currentTarget.value)}>
              <option value="">{poll.title} · {copy.offlineKeep}</option>
              <option value="set">{copy.offlineAdd(poll.title)}</option>
              {#if recorded?.threshold === "reorganization_grouped" && recorded.employeeOfflineBallot}<option value="remove">{copy.offlineRemove(poll.title)}</option>{/if}
            </select>
            {#if edit?.action === "set"}
              {@const labels = $meetingCatalog.messages.rosterMeetingRecords}
              <div class="actions">
                <label>{labels.yesCount}<input required type="number" min="0" step="1" bind:value={edit.entry.approveCount} /></label>
                <label>{labels.yesAmount}<input required type="number" min="0" step="0.01" bind:value={edit.entry.approveAmount} /></label>
                <label>{labels.noCount}<input required type="number" min="0" step="1" bind:value={edit.entry.nonApproveCount} /></label>
                <label>{labels.noAmount}<input required type="number" min="0" step="0.01" bind:value={edit.entry.nonApproveAmount} /></label>
              </div>
              <label>{labels.resolutionNotes}<input required maxlength="1000" bind:value={edit.entry.reference} /></label>
            {/if}
          {/each}
        </fieldset>
      {/if}

      <label>{copy.reason}<textarea required maxlength="2000" rows="3" disabled={busy} bind:value={reason}></textarea></label>
      <div class="actions">
        <button class="primary" disabled={busy || stale || !reason.trim()}>{busy ? copy.previewing : copy.preview}</button>
        <button type="button" disabled={busy} onclick={close}>{copy.cancel}</button>
      </div>
    </form>
  {/if}
  {#if error}
    <div class="actions" role="alert"><span class="error">{error}</span>
      {#if stale}<button type="button" onclick={() => { close(); onchanged(); }}>{copy.stale}</button>{/if}</div>
  {/if}

  {#if versionsError}
    <p role="alert">{copy.versionsFailed} <button type="button" onclick={() => void loadVersions()}>{copy.loadVersions}</button></p>
  {:else if versions.length}
    <h5>{copy.versions}</h5>
    <p class="hint">{copy.firstVersion}</p>
    {#each [...versions].reverse() as entry (entry.version)}
      <details>
        <summary>{copy.version(entry.version, withBeijingZone(formatBeijingTime(entry.correctedAt)), entry.correctedByName)}</summary>
        <p><strong>{copy.reasonLabel}</strong><span class="reason">{entry.reason}</span></p>
        {@render outcomeTables(entry)}
        {#if entry.evidence?.deletion}<p class="hint" role={entry.evidence.deletion === "incomplete" ? "alert" : undefined}>{copy.recordDeleted[entry.evidence.deletion]}</p>
        {:else if entry.evidence?.recorded}
          <p class="hint root">{copy.recorded(entry.evidence.root ?? "")}</p>
          <button type="button" disabled={busy} onclick={() => void downloadRecord(entry)}>{copy.downloadRecord}</button>
        {:else if entry.evidence}<p class="hint">{copy.recordPending}</p>{/if}
      </details>
    {/each}
  {/if}
</section>

<style>
  .correction, form, fieldset, label, .person { display: grid; gap: 0.5rem; min-width: 0; }
  .correction { padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); }
  .correction > :global(*) { min-width: 0; }
  fieldset, .person { padding: 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-control); }
  h4, h5, p, ul { margin: 0; }
  .actions { display: flex; flex-wrap: wrap; align-items: end; gap: 0.5rem; }
  .check { display: flex; align-items: center; }
  .hint { color: var(--text-3); font-size: var(--fs-sm); }
  .warning { display: grid; gap: 0.35rem; padding: 0.6rem 0.75rem; border: 1px solid color-mix(in srgb, var(--warning) 25%, transparent); border-radius: var(--radius-control); background: var(--warning-bg); }
  .error { color: var(--error); }
  .table { overflow-x: auto; }
  caption { text-align: start; font-weight: 600; }
  th, td { padding: 0.4rem 0.6rem; text-align: start; vertical-align: top; }
  caption .hint { display: block; font-weight: 400; }
  .changed td { font-weight: 600; }
  .reason { white-space: pre-wrap; overflow-wrap: anywhere; }
  .root { overflow-wrap: anywhere; }
  details > :global(*) { margin-block: 0.4rem; }
  .correction :global(button) { justify-self: start; }
</style>
