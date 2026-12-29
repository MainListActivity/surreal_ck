<script lang="ts">
  import { withBeijingZone } from "../../lib/beijing-time-display";
  import { meetingCatalog, minutesErrorText, minutesFieldCode } from "../../lib/i18n/meeting";
  import { localeTag } from "../../lib/i18n/locale";
  import { meetingZh } from "../../lib/i18n/meeting.zh";
  import { onDestroy, onMount } from "svelte";
  import { createMeetingLeaveGuard, refreshBusyAttribute } from "../../lib/meeting/meeting-refresh-guard";
  import { getSurreal } from "../../lib/surreal";
  import { downloadFile } from "../../lib/download-file";
  import {
    listMeetingNotes, loadMeetingNote, meetingNoteMarkdown, requestMinutes, updateMeetingNote,
    type MeetingNoteDetail, type MeetingNoteSummary, type MeetingUtterance, type MinutesStatus,
    dueLabel, MEETING_TIME_ZONE, MinutesRequestError,
  } from "../../lib/meeting/meeting-notes";

  const copy = $derived($meetingCatalog.messages.meetingNotes);
  const feedbackCopy = $derived($meetingCatalog.messages.feedback);

  const STATUS: Record<MinutesStatus, string> = $derived({ none: copy.noMinutes, generating: copy.generating, ready: copy.ready, failed: copy.failed });

  let notes = $state<MeetingNoteSummary[]>([]);
  let loading = $state(true);
  let listReading = $state(false);
  let listReady = $state(false);
  let listReadFailed = $state(false);
  let error = $state("");
  let selected = $state("");
  let detail = $state<MeetingNoteDetail>();
  let utterances = $state<MeetingUtterance[]>([]);
  let busy = $state(false);
  let editing = $state(false);
  let draftTitle = $state("");
  let draftContext = $state("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  // 正在编辑且改过的会议记录名称或背景说明尚未保存：关闭或刷新页面前提醒；保存中禁止更新提示栏直接刷新。
  const leaveGuard = createMeetingLeaveGuard(typeof window === "undefined" ? undefined : window);
  const metaDirty = $derived(editing && !!detail && selected === detail.room
    && (draftTitle !== detail.title || draftContext !== (detail.context ?? "")));
  $effect(() => { leaveGuard.set(metaDirty || busy); });

  function when(date: Date): string {
    return date.toLocaleString(localeTag($meetingCatalog.language), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: MEETING_TIME_ZONE });
  }
  function clock(date: Date): string {
    return date.toLocaleTimeString(localeTag($meetingCatalog.language), { hour12: false, timeZone: MEETING_TIME_ZONE });
  }
  function duration(note: MeetingNoteSummary): string {
    if (!note.endedAt) return copy.inProgress;
    return copy.durationMinutes(Math.max(1, Math.round((note.endedAt.getTime() - note.startedAt.getTime()) / 60_000)));
  }

  async function refreshList() {
    if (listReading || disposed) return;
    listReading = true;
    loading = true;
    try {
      const next = await listMeetingNotes(getSurreal());
      if (disposed) return;
      notes = next;
      listReady = true;
      listReadFailed = false;
      error = "";
    } catch {
      if (!disposed) listReadFailed = true;
    } finally {
      if (!disposed) {
        loading = false;
        listReading = false;
      }
    }
  }

  async function open(room: string) {
    if (timer) clearTimeout(timer);
    selected = room;
    editing = false;
    const result = await loadMeetingNote(getSurreal(), room).catch(() => null);
    if (disposed || selected !== room) return;
    if (!result) {
      error = copy.detailFailed;
      return;
    }
    detail = result.note;
    utterances = result.utterances;
    notes = notes.map((item) => item.room === room ? { ...item, minutesStatus: result.note.minutesStatus, title: result.note.title } : item);
    // 生成纪要在服务端后台进行，期间定时读回结果。
    if (result.note.minutesStatus === "generating") timer = setTimeout(() => void open(room), 4_000);
  }

  async function generate() {
    if (!detail || busy) return;
    busy = true;
    error = "";
    try {
      await requestMinutes(detail.room, $meetingCatalog.language);
      await open(detail.room);
    } catch (cause) {
      const status = cause instanceof MinutesRequestError ? cause.code : undefined;
      const failures = feedbackCopy.minutesRequest;
      error = status && Object.hasOwn(failures, status) ? failures[status as keyof typeof failures]
        : $meetingCatalog.language === "zh" && cause instanceof Error ? cause.message : copy.generateFailed;
    } finally {
      busy = false;
    }
  }

  async function saveMeta() {
    if (!detail || busy) return;
    busy = true;
    try {
      await updateMeetingNote(getSurreal(), detail.room, { title: draftTitle.trim() || detail.title, context: draftContext });
      editing = false;
      await open(detail.room);
    } catch {
      error = copy.saveFailed;
    } finally {
      busy = false;
    }
  }

  function download() {
    if (!detail) return;
    const date = detail.startedAt.toLocaleDateString("sv-SE", { timeZone: MEETING_TIME_ZONE });
    downloadFile(new Blob([meetingNoteMarkdown(detail, utterances, $meetingCatalog.language, $meetingCatalog.messages)], { type: "text/markdown;charset=utf-8" }), `${detail.title}-${date}.md`);
  }

  function jump(ref: number) {
    document.getElementById(`utterance-${ref}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  onMount(() => { void refreshList(); });
  onDestroy(() => {
    leaveGuard.dispose();
    disposed = true;
    if (timer) clearTimeout(timer);
  });
</script>

{#snippet refLinks(refs: number[])}
  {#each refs as ref (ref)}
    <button type="button" class="ref" title={copy.viewUtterance(ref)} onclick={() => jump(ref)}>#{ref}</button>
  {/each}
{/snippet}

<section class="card meeting-notes" lang={localeTag($meetingCatalog.language)} aria-labelledby="meeting-notes-title" data-testid="meeting-notes" data-refresh-busy={refreshBusyAttribute(busy)}>
  <header>
    <h2 id="meeting-notes-title">{copy.meetingRecords}</h2>
    <p>{copy.recordsIntro}</p>
    <button type="button" disabled={listReading} onclick={() => void refreshList()}>{copy.refresh}</button>
  </header>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if listReadFailed}
    <p class="error" role="alert">{copy.loadFailed}</p>
    {#if listReady}<p class="muted" role="status">{copy.lastListRead}</p>{/if}
  {/if}
  {#if loading}<p class="muted" role="status">{copy.loading}</p>{/if}
  {#if !loading && listReady && !listReadFailed && !notes.length}
    <p class="muted">{copy.empty}</p>
  {:else if notes.length}
    <ul class="note-list">
      {#each notes as note (note.room)}
        <li>
          <button type="button" class:active={selected === note.room} onclick={() => void open(note.room)}>
            <strong>{note.title}</strong>
            <span>{withBeijingZone(when(note.startedAt))} · {duration(note)}</span>
            <span class="status {note.minutesStatus}">{STATUS[note.minutesStatus]}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if detail && selected === detail.room}
    <article class="note-detail" aria-label={copy.minutesAndTranscript}>
      <header>
        <div>
          <h3>{detail.title}</h3>
          <p>{when(detail.startedAt)}{copy.beijingTimeSuffix} {duration(detail)}{detail.participants.length ? copy.participants(detail.participants.map((person) => person.name).join($meetingCatalog.language === "zh" ? "、" : ", ")) : ""}</p>
        </div>
        <div class="actions">
          <button type="button" onclick={download} disabled={!utterances.length}>{copy.download}</button>
          {#if detail.mine}
            <button type="button" onclick={() => { editing = !editing; draftTitle = detail?.title ?? ""; draftContext = detail?.context ?? ""; }}>
              {editing ? copy.cancelEditing : copy.editDetails}
            </button>
            <button type="button" class="primary" disabled={busy || detail.minutesStatus === "generating" || !utterances.length} onclick={() => void generate()}>
              {detail.minutes ? copy.regenerate : copy.generate}
            </button>
          {/if}
        </div>
      </header>

      {#if editing}
        <form class="meta" onsubmit={(event) => { event.preventDefault(); void saveMeta(); }}>
          <label>{copy.meetingName} <input maxlength="200" required bind:value={draftTitle} /></label>
          <label>{copy.contextLabel}
            <textarea rows="4" maxlength="4000" bind:value={draftContext}
              placeholder={copy.contextPlaceholder}></textarea>
          </label>
          <button class="primary" disabled={busy}>{copy.save}</button>
        </form>
      {:else if detail.context}
        <p class="context"><strong>{copy.contextPrefix}</strong>{detail.context}</p>
      {/if}

      {#if detail.minutesStatus === "generating"}
        <p class="muted" role="status">{copy.generatingPrefix} {utterances.length} {copy.generatingSuffix}</p>
      {:else if detail.minutesStatus === "failed"}
        <p class="error" role="alert">{copy.failurePrefix}{minutesErrorText(detail.minutesError, $meetingCatalog.language, $meetingCatalog.messages)}{detail.mine ? copy.retrySuffix : ""}</p>
      {/if}

      {#if detail.minutes}
        {@const minutes = detail.minutes}
        <div class="minutes">
          <p class="disclaimer">{copy.referenceDisclaimer}</p>
          <h4>{copy.overview}</h4>
          <p>{minutes.summary}</p>
          {#if minutes.checks?.length}
            <div class="checks" data-testid="minutes-checks">
              <h4>{copy.manualCheckCount(minutes.checks.length)}</h4>
              <ul>
                {#each minutes.checks as item, index (index)}
                  <li><span class="badge">{feedbackCopy.minutesChecks[minutesFieldCode(item.kind, meetingZh.feedback.minutesChecks) ?? "other"]}</span>{item.content} {@render refLinks(item.refs)}</li>
                {/each}
              </ul>
            </div>
          {/if}
          {#if minutes.topics.length}
            <h4>{copy.topics}</h4>
            {#each minutes.topics as topic, index (index)}
              <h5>{topic.title} {@render refLinks(topic.refs)}</h5>
              <ul>{#each topic.points as point, pointIndex (pointIndex)}<li>{point}</li>{/each}</ul>
            {/each}
          {/if}
          {#if minutes.decisions.length}
            <h4>{copy.decisions}</h4>
            <ul>
              {#each minutes.decisions as item, index (index)}
                {@const status = minutesFieldCode(item.status, meetingZh.feedback.minutesDecision) ?? "pending"}
                <li><span class="badge" class:pending={status === "pending"}>{feedbackCopy.minutesDecision[status]}</span>{item.content}{item.decidedBy ? `（${item.decidedBy}）` : ""} {@render refLinks(item.refs)}</li>
              {/each}
            </ul>
          {/if}
          {#if minutes.requests?.length}
            <h4>{copy.requests}</h4>
            <ul class="requests">
              {#each minutes.requests as item, index (index)}
                <li>
                  <strong>{item.party}</strong>：{item.content} {@render refLinks(item.refs)}
                  <div class="response"><span class="badge" class:pending={minutesFieldCode(item.status, meetingZh.feedback.minutesResponse) !== "answered"}>{feedbackCopy.minutesResponse[minutesFieldCode(item.status, meetingZh.feedback.minutesResponse) ?? "unanswered"]}</span>{item.response ?? copy.noResponse}</div>
                </li>
              {/each}
            </ul>
          {/if}
          {#if minutes.actionItems.length}
            <h4>{copy.actionItems}</h4>
            <table>
              <thead><tr><th>{copy.task}</th><th>{copy.owner}</th><th>{copy.due}</th><th>{copy.source}</th></tr></thead>
              <tbody>
                {#each minutes.actionItems as item, index (index)}
                  <tr><td>{item.task}</td><td>{item.owner ?? copy.unspecified}</td><td>{dueLabel(item, $meetingCatalog.language, $meetingCatalog.messages)}</td><td>{@render refLinks(item.refs)}</td></tr>
                {/each}
              </tbody>
            </table>
          {/if}
          {#if minutes.openQuestions.length}
            <h4>{copy.openQuestions}</h4>
            <ul>{#each minutes.openQuestions as item, index (index)}<li>{item.content} {@render refLinks(item.refs)}</li>{/each}</ul>
          {/if}
          {#if minutes.caveats.length}
            <h4>{minutes.checks?.length ? copy.otherNotes : copy.manualChecks}</h4>
            <ul class="caveats">{#each minutes.caveats as item, index (index)}<li>{item}</li>{/each}</ul>
          {/if}
          {#if detail.minutesAt}<p class="muted">{copy.generatedAt} {withBeijingZone(when(detail.minutesAt))}{detail.minutesModel ? ` · ${detail.minutesModel}` : ""}</p>{/if}
        </div>
      {/if}

      <details class="transcript" open={!detail.minutes}>
        <summary>{copy.statementCount(utterances.length)}</summary>
        {#if utterances.length}
          <ol>
            {#each utterances as item, index (`${item.at.getTime()}-${item.seq}`)}
              <li id="utterance-{index + 1}">
                <span class="num">#{index + 1}</span>
                <time datetime={item.at.toISOString()}>{withBeijingZone(clock(item.at))}</time>
                <strong>{item.speakerName}</strong>
                <span>{item.text}</span>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="muted">{copy.noStatements}</p>
        {/if}
      </details>
    </article>
  {/if}
</section>

<style>
  .meeting-notes { display: grid; gap: 12px; margin-top: 16px; }
  .meeting-notes > header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
  .meeting-notes > header h2 { margin: 0; font-size: 15px; }
  .meeting-notes > header p { flex: 1 1 320px; margin: 0; font-size: 13px; color: var(--text-2); }
  .muted { margin: 0; font-size: 13px; color: var(--text-3); }
  .error { margin: 0; font-size: 13px; color: var(--error); }
  .note-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; max-height: 260px; overflow-y: auto; }
  .note-list button { display: flex; width: 100%; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; padding: 8px 10px; text-align: left; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
  .note-list button.active { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 6%, var(--surface)); }
  .note-list strong { flex: 1 1 200px; font-size: 14px; }
  .note-list span { font-size: 12px; color: var(--text-3); }
  .status.ready { color: var(--success, var(--text-2)); }
  .status.generating { color: var(--primary); }
  .status.failed { color: var(--error); }
  .note-detail { display: grid; gap: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
  .note-detail > header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px; }
  .note-detail h3 { margin: 0; font-size: 16px; }
  .note-detail > header p { margin: 4px 0 0; font-size: 12px; color: var(--text-3); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .meta { display: grid; gap: 8px; }
  .meta label { display: grid; gap: 4px; font-size: 13px; }
  .meta input, .meta textarea { width: 100%; font: inherit; }
  .meta button { justify-self: start; }
  .context { margin: 0; font-size: 13px; color: var(--text-2); white-space: pre-wrap; }
  .minutes { display: grid; gap: 6px; font-size: 14px; line-height: 1.65; }
  .minutes h4 { margin: 10px 0 0; font-size: 14px; }
  .minutes h5 { margin: 6px 0 0; font-size: 13px; }
  .minutes p, .minutes ul { margin: 0; }
  .minutes ul { padding-left: 1.2rem; }
  .disclaimer { font-size: 12px; color: var(--text-3); }
  .badge { display: inline-block; margin-right: 6px; padding: 0 6px; border-radius: 4px; font-size: 12px; background: color-mix(in srgb, var(--primary) 12%, var(--surface)); color: var(--primary); }
  .badge.pending { background: color-mix(in srgb, var(--text-3) 14%, var(--surface)); color: var(--text-2); }
  .ref { padding: 0 4px; border: none; background: none; color: var(--primary); font-size: 12px; cursor: pointer; }
  .ref:hover { text-decoration: underline; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 6px 8px; border: 1px solid var(--border); text-align: left; vertical-align: top; }
  th { background: var(--surface-2); font-weight: 600; }
  .caveats li { color: var(--text-2); }
  .requests .response { margin-top: 2px; color: var(--text-2); font-size: 13px; }
  .checks { margin: 8px 0; padding: 8px 12px; border: 1px solid color-mix(in srgb, var(--warning, #b45309) 40%, var(--border)); border-radius: 6px; background: color-mix(in srgb, var(--warning, #b45309) 6%, var(--surface)); }
  .checks h4 { margin-top: 0; }
  .checks .badge { background: color-mix(in srgb, var(--warning, #b45309) 14%, var(--surface)); color: var(--warning, #b45309); }
  .transcript summary { cursor: pointer; font-weight: 600; font-size: 13px; }
  .transcript ol { display: grid; gap: 6px; margin: 8px 0 0; padding: 0; list-style: none; max-height: 420px; overflow-y: auto; }
  .transcript li { display: flex; flex-wrap: wrap; gap: 2px 8px; font-size: 13px; line-height: 1.6; scroll-margin: 40px; }
  .transcript li:target, .transcript li:focus-within { background: color-mix(in srgb, var(--primary) 8%, transparent); }
  .transcript .num { color: var(--text-3); font-variant-numeric: tabular-nums; min-width: 2.5em; }
  .transcript time { color: var(--text-3); font-variant-numeric: tabular-nums; }
  @media (max-width: 960px) { button { min-width: 40px; min-height: 40px; } }
</style>
