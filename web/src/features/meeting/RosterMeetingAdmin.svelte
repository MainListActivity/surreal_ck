<script lang="ts">
  import { withBeijingZone } from "../../lib/beijing-time-display";
  import { meetingCatalog, rosterIdentityHintText, rosterSettlementIssueText } from "../../lib/i18n/meeting";
  import { shellCatalog } from "../../lib/i18n/shell";
  import type { RosterMeetingCommand } from "@surreal-ck/shared";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import { rosterDisplayStatus } from "../../lib/meeting/roster-display";
  import { onDestroy, onMount } from "svelte";
  import { ArchiveSaveError, archiveSaveMessage, requireCompleteTar, saveArchive } from "../../lib/save-business-archive";
  import { getSurreal, isWorkspaceConnectionWriteLocked } from "../../lib/surreal";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { RosterRequestError, type RosterStatement } from "../../lib/meeting/roster";
  import { createRosterAdminApi, type EvidenceStatus, type RosterAdminModeration, type RosterLiveState, type RosterMeeting, type RosterMeetingInput, type RosterPass, type RosterWaiting } from "../../lib/meeting/roster-admin";
  import {
    initialRosterMeetingsLoadState,
    onRosterMeetingsLoadFailed,
    onRosterMeetingsLoaded,
    onRosterMeetingsLoadStart,
    setRosterCreateFormOpen,
  } from "../../lib/meeting/roster-admin-create-form";
  import type { RosterWorkbookSheet } from "../../lib/meeting/roster-archive";
  import { buildRosterStatementsCsv, downloadMeetingFile, type RosterPollResult } from "../../lib/meeting/roster-polls";
  import { connectRosterStream, rosterStreamUrl, type RosterStream } from "../../lib/meeting/roster-stream";
  import RosterMeetingRecords from "./RosterMeetingRecords.svelte";

  const copy = $derived($meetingCatalog.messages.rosterMeetingAdmin);
  const exportCopy = $derived($meetingCatalog.messages.rosterExports);

  let { slug, onhost, onend, onback }: {
    slug: string; onhost: (room: string, title: string) => void; onend: (room: string | undefined) => void; onback: () => void;
  } = $props();
  const api = $derived(createRosterAdminApi(slug));
  type Preset = { key: string; label: string; sheet_key: string; check_mode?: "full" | "suffix4"; admission?: "direct" | "waiting" };
  type Sheet = RosterWorkbookSheet & { template_sheet_key?: string; presets?: Preset[] };
  let sheets = $state<Sheet[]>([]);
  let meetings = $state<RosterMeeting[]>([]);
  let displayNow = $state(Date.now());
  let meetingId = $state("");
  let meeting = $derived(meetings.find(({ id }) => id === meetingId));
  let passes = $state<RosterPass[]>([]);
  const activePasses = $derived(new Map(passes.filter(({ status }) => status === "active").map((pass) => [pass.row_id, pass])));
  const passHintsById = $derived(new Map(passes.map((pass) => [pass.id, pass.identityHint])));
  let waiting = $state<RosterWaiting[]>([]);
  let moderation = $state<RosterAdminModeration | null>();
  let polls = $state<RosterPollResult[]>();
  let statements = $state<RosterStatement[]>([]);
  let liveError = $state("");
  let liveRevision = 0;
  let livePoller: AdaptivePoller | undefined;
  let liveStream: RosterStream | undefined;
  let rows = $state<{ id: string; name: string; identityHint?: string }[]>([]);
  let rowIds = $state<string[]>([]);
  let page = $state(0);
  let more = $state(false);
  let title = $state("");
  let scheduled = $state("");
  let sheetId = $state("");
  const sheet = $derived(sheets.find(({ id }) => String(id) === sheetId));
  const presets = $derived(sheet?.presets?.filter((preset) => preset.sheet_key === sheet?.template_sheet_key) ?? []);
  const selectedPreset = $derived(presets.find((preset) => preset.key === presetKey));
  let presetKey = $state("");
  let displayField = $state("");
  let checkField = $state("");
  let checkMode = $state<"full" | "suffix4">("full");
  let admission = $state<"direct" | "waiting">("waiting");
  let concurrency = $state<"replace" | "reject">("replace");
  let busy = $state(false);
  let meetingsState = $state(initialRosterMeetingsLoadState());
  const meetingsLoading = $derived(meetingsState.loading);
  const meetingsLoaded = $derived(meetingsState.loaded);
  const meetingsLoadError = $derived(meetingsState.error);
  const creating = $derived(meetingsState.creating);
  let error = $state("");
  let notice = $state("");
  let evidenceStatus = $state<{ meeting: string; status: EvidenceStatus }>();
  let pendingDeletion = $state<{ meeting: string; confirmation: string }>();
  let dailyPage = $state(0);
  let daily = $state<{ meeting: string; sealed_at: string }[]>();
  async function loadDaily(page: number) {
    daily = await getSurreal().query<{ meeting: string; sealed_at: string }>(
      "SELECT meeting, sealed_at FROM meeting_evidence_archive WHERE string::starts_with(meeting, 'daily:') ORDER BY sealed_at DESC, meeting ASC LIMIT 21 START $offset",
      { offset: page * 20 },
    );
    dailyPage = page;
  }
  let evidenceConflict = $state(false);
  let recordsRef = $state<{ persistVotingSettings: () => Promise<void>; refreshArchiveAfterSettlement: () => Promise<void> }>();
  let disposed = false;

  function passStatus(pass: RosterPass, target: RosterMeeting) {
    if (pass.status === "revoked") return copy.revoked;
    if (pass.lease_state === "kicked") return copy.removed;
    if (target.status === "closed") return pass.lease_state === "admitted" ? copy.closedReceiptOnly : copy.closedNoEntry;
    if (pass.expires_at && Date.parse(pass.expires_at) <= Date.now()) return copy.expired;
    return copy.valid;
  }

  function rowIdentityHint(item: Record<string, unknown>, checkKey?: string): string | undefined {
    if (!checkKey) return undefined;
    const raw = item[checkKey];
    const text = typeof raw === "string" || typeof raw === "number" || typeof raw === "bigint"
      ? String(raw).trim().replace(/\s+/gu, "")
      : "";
    return text.length >= 4 ? copy.identitySuffix(text.slice(-4).toUpperCase()) : undefined;
  }

  function checkModeSummary(target: RosterMeeting): string {
    if (!target.check_field) return copy.codeOnly;
    return target.check_mode === "suffix4" ? copy.checkSuffix : copy.checkFull;
  }

  function admissionSummary(target: RosterMeeting): string {
    return target.admission === "direct" ? copy.directAdmission : copy.hostApproval;
  }

  async function loadSheets() {
    sheets = await getSurreal().query<Sheet>(
      "SELECT id, label, table_name, column_defs, template_sheet_key, workbook, workbook.name AS workbook_name, workbook.template.roster_meeting_presets AS presets FROM sheet ORDER BY label",
    );
  }

  async function run(action: () => Promise<unknown>, starting = false) {
    if (busy) return;
    error = "";
    notice = "";
    busy = true;
    try { await action(); }
    catch (cause) {
      error = rosterSettlementIssueText(cause, $meetingCatalog.messages.feedback, starting)
        ?? ($meetingCatalog.language === "zh" && cause instanceof Error ? cause.message : copy.actionFailed);
    }
    finally { busy = false; }
  }

  const evidenceExportAbort = new AbortController();
  onDestroy(() => evidenceExportAbort.abort());

  async function downloadSealed(id: string) {
    const english = $meetingCatalog.language !== "zh";
    try {
      const result = await saveArchive(() => api.downloadEvidence(id, evidenceExportAbort.signal),
        evidenceExportAbort.signal, "meeting-evidence.tar", requireCompleteTar);
      notice = archiveSaveMessage(result, english);
    } catch (cause) {
      if (evidenceExportAbort.signal.aborted) return;
      if (cause instanceof ArchiveSaveError && cause.cause instanceof RosterRequestError &&
        cause.cause.code === "meeting-evidence-conflict") throw cause.cause;
      error = archiveSaveMessage(cause instanceof ArchiveSaveError ? cause.kind : "interrupted", english);
    }
  }

  function runEvidence(action: () => Promise<void>) {
    return run(async () => {
      evidenceConflict = false;
      try { await action(); }
      catch (cause) {
        if (!(cause instanceof RosterRequestError) || cause.code !== "meeting-evidence-conflict") throw cause;
        evidenceStatus = undefined;
        evidenceConflict = true;
      }
    });
  }

  async function readRows(target: RosterMeeting, index: number) {
    const currentSheet = sheets.find((entry) => String(entry.id) === target.sheet_id);
    if (!currentSheet) { rows = []; more = false; return; }
    const result = await getSurreal().query<Record<string, unknown>>(
      "SELECT * FROM type::table($table) ORDER BY id LIMIT 101 START $offset",
      { table: currentSheet.table_name, offset: index * 100 },
    );
    rows = result.slice(0, 100).map((item) => {
      const value = item[target.display_field ?? ""];
      return {
        id: String(item.id),
        name: typeof value === "string" || typeof value === "number" ? String(value) : "",
        identityHint: rowIdentityHint(item, target.check_field),
      };
    });
    page = index;
    more = result.length > 100;
  }

  function stopLiveSync() {
    liveRevision++;
    liveStream?.stop();
    liveStream = undefined;
    livePoller?.stop();
  }

  function applyLiveState(target: RosterMeeting, next: RosterLiveState) {
    passes = next.passes;
    waiting = next.waiting;
    moderation = next.moderation;
    polls = next.polls;
    statements = next.statements ?? [];
    liveError = "";
    rowIds = rowIds.filter((id) => !activePasses.has(id));
    const roomId = next.room_id ?? undefined;
    if (target.status !== next.status || target.room_id !== roomId || !!target.settlement_pending !== !!next.settlement_pending) {
      if (target.room_id && (next.status === "closed" || target.room_id !== roomId)) onend(target.room_id);
      meetings = meetings.map((item) => item.id === target.id ? { ...item, status: next.status, settlement_pending: next.settlement_pending, room_id: roomId } : item);
    }
    if (next.status === "closed" && !next.settlement_pending) {
      stopLiveSync();
      if (target.settlement_pending) void recordsRef?.refreshArchiveAfterSettlement().catch(() => undefined);
    }
  }

  function liveFailure(cause: unknown) {
    liveError = $meetingCatalog.language === "zh" && cause instanceof RosterRequestError && cause.status < 500 ? cause.message : copy.liveFailed;
    if (isTerminalPollingError(cause)) {
      stopLiveSync();
      onend(meeting?.room_id);
      passes = []; waiting = []; moderation = undefined; polls = undefined; statements = [];
    }
  }

  async function refreshLiveState(signal?: AbortSignal) {
    const targetId = meetingId;
    if (!targetId || disposed || liveStream?.online) return;
    const requested = liveRevision;
    try {
      const next = await api.liveState(targetId, signal);
      if (disposed || signal?.aborted || requested !== liveRevision || meeting?.id !== targetId) return;
      applyLiveState(meeting, next);
    } catch (cause) {
      if (disposed || signal?.aborted || requested !== liveRevision) return;
      liveFailure(cause);
      throw cause;
    }
  }

  function startLiveStream(id: string) {
    liveStream = connectRosterStream<{ type: "snapshot"; state: RosterLiveState }>({
      async url(signal) {
        const url = rosterStreamUrl(api.streamPath(id));
        const { streamToken } = await api.streamToken(id, signal);
        url.searchParams.set("token", streamToken);
        return url;
      },
      onOnline: () => livePoller?.stop(),
      onFallback: () => livePoller?.restart(),
      onDenied: liveFailure,
      onSnapshot({ state }) {
        if (meeting?.id !== id || (state?.status !== "open" && state?.status !== "closed")) return;
        applyLiveState(meeting, state);
        return state.status === "closed" && !state.settlement_pending;
      },
    });
  }

  function nudgeLiveState() {
    if (!liveStream || (meeting?.status !== "open" && !meeting?.settlement_pending)) return;
    if (liveStream.online) return;
    liveRevision++;
    livePoller?.nudge();
  }

  async function revokePass(target: RosterMeeting, passId: string) {
    await api.revoke(target.id, passId);
    if (disposed || meetingId !== target.id) return;
    passes = passes.map((entry) => entry.id === passId ? { ...entry, status: "revoked" } : entry);
    if (target.status === "open") nudgeLiveState();
    else await refreshLiveState().catch(() => undefined);
  }

  async function enterHostRoom(target: RosterMeeting, startIfUnavailable = false) {
    const active = await api.moderation(target.id);
    if (disposed || meetingId !== target.id) return;
    if (!active && !startIfUnavailable) {
      moderation = null;
      onend(target.room_id);
      nudgeLiveState();
      return;
    }
    const roomId = active?.room_id ?? (await api.start(target.id)).id;
    if (disposed || meetingId !== target.id) return;
    if (target.room_id && target.room_id !== roomId) onend(target.room_id);
    moderation = active ?? undefined;
    meetings = meetings.map((item) => item.id === target.id ? { ...item, room_id: roomId } : item);
    nudgeLiveState();
    onhost(roomId, target.title);
  }

  function moderate(target: RosterMeeting, command: RosterMeetingCommand) {
    return run(async () => {
      const next = await api.moderate(target.id, command);
      if (disposed || meetingId !== target.id) return;
      moderation = next;
      nudgeLiveState();
    });
  }

  async function select(target: RosterMeeting) {
    if (meeting && meeting.id !== target.id) onend(meeting.room_id);
    stopLiveSync();
    meetingId = target.id;
    moderation = undefined;
    polls = undefined;
    statements = [];
    liveError = "";
    passes = []; waiting = []; rows = []; rowIds = []; more = false; page = 0;
    evidenceStatus = undefined;
    evidenceConflict = false;
    if (target.status === "open" || target.settlement_pending) startLiveStream(target.id);
    await Promise.all([
      readRows(target, 0),
      target.status === "closed" && !target.settlement_pending
        ? refreshLiveState().catch(() => undefined)
        : api.statements(target.id).then((list) => { if (!disposed && meetingId === target.id && !statements.length) statements = list; }).catch(() => undefined),
    ]);
  }

  async function create(event: SubmitEvent) {
    event.preventDefault();
    await run(async () => {
      const input: RosterMeetingInput = { title, scheduled_at: new Date(`${scheduled}+08:00`).toISOString(), sheet_id: sheetId };
      if (presetKey) input.preset_key = presetKey;
      else {
        input.display_field = displayField;
        input.admission = admission;
        input.concurrency = concurrency;
        if (checkField) {
          input.check_field = checkField;
          input.check_mode = checkMode;
          input.check_label = sheet?.column_defs?.find((column) => column.key === checkField)?.label?.slice(0, 128) || undefined;
        }
      }
      const created = await api.create(input);
      const next = await api.list();
      meetings = next;
      title = "";
      meetingsState = onRosterMeetingsLoaded(setRosterCreateFormOpen(meetingsState, false), next.length, false);
      await select(created);
    });
  }

  function download(data: Blob) {
    downloadMeetingFile(data, "roster-meeting-invitations.csv");
    notice = copy.invitesDownloaded;
  }

  function exportStatementsCsv() {
    if (!meeting || !statements.length) return;
    const csv = new Blob([buildRosterStatementsCsv(statements, $meetingCatalog.messages.rosterExports)], { type: "text/csv;charset=utf-8" });
    downloadMeetingFile(csv, copy.statementsFilename(meeting.title));
  }

  async function decide(target: RosterMeeting, item: RosterWaiting | RosterPass, action: "admit" | "reject" | "kick") {
    await api.decide(target.id, item.id, item.generation, action);
    nudgeLiveState();
  }

  function hasCreateDraft(): boolean {
    return Boolean(title.trim() || scheduled.trim() || sheetId || presetKey || displayField || checkField);
  }

  async function loadInitial() {
    if (busy) return;
    meetingsState = onRosterMeetingsLoadStart(meetingsState);
    let ok = false;
    await run(async () => {
      await loadSheets();
      const next = await api.list();
      meetings = next;
      ok = true;
      meetingsState = onRosterMeetingsLoaded(meetingsState, next.length, hasCreateDraft());
    });
    if (!ok) {
      meetingsState = onRosterMeetingsLoadFailed(meetingsState);
    }
  }

  onMount(() => {
    livePoller = createAdaptivePoller({
      refresh: refreshLiveState,
      getIntervalMs: () => liveStream && !liveStream.online && meeting?.status === "open" ? meeting.room_id ? 4_000 : 6_000 : null,
    });
    void loadInitial();
    const displayClock = setInterval(() => { displayNow = Date.now(); }, 1_000);
    return () => { clearInterval(displayClock); disposed = true; stopLiveSync(); livePoller?.destroy(); };
  });
</script>

<section class="ui-native roster-admin">
  <header>
    <div class="head-text">
      <h2>{copy.manageCreditorMeetings}</h2>
      <p class="hint">{copy.intro}</p>
    </div>
    <div class="actions">
      {#if meetingsLoaded}
        <button class="primary" aria-expanded={creating} onclick={() => (meetingsState = setRosterCreateFormOpen(meetingsState, !creating))}>{creating ? copy.collapseCreate : copy.newMeeting}</button>
      {/if}
      <button onclick={onback}>{copy.back}</button>
    </div>
  </header>
  <details>
    <summary>{copy.dailyRecordings}</summary>
    <button disabled={busy} onclick={() => void run(() => loadDaily(0))}>{copy.loadDaily}</button>
    {#if daily}
      {#if !daily.length}<p>{copy.noDaily}</p>{/if}
      {#each daily.slice(0, 20) as item (item.meeting)}
        <p><code>{item.meeting}</code> · {new Date(item.sealed_at).toLocaleString()}
          <button disabled={busy} onclick={() => void runEvidence(() => downloadSealed(item.meeting))}>{copy.downloadEvidence}</button>
          <button disabled={busy} onclick={() => void runEvidence(async () => {
            if (!window.confirm(copy.deleteDailyWarning)) return;
            await api.deleteEvidence(item.meeting);
            notice = copy.evidenceDeleted;
          })}>{copy.deleteEvidence}</button>
        </p>
      {/each}
      <button disabled={busy || !dailyPage} onclick={() => void run(() => loadDaily(dailyPage - 1))}>{copy.dailyPrevious}</button>
      <button disabled={busy || daily.length <= 20} onclick={() => void run(() => loadDaily(dailyPage + 1))}>{copy.dailyNext}</button>
    {/if}
  </details>
  {#if !meetingsLoaded && meetingsLoading}
    <p class="hint" role="status">{copy.loadingMeetings}</p>
  {:else if !meetingsLoaded && meetingsLoadError}
    <p class="hint"><button type="button" disabled={busy} onclick={() => void loadInitial()}>{$shellCatalog.messages.retry}</button></p>
  {:else if creating}
  <form class="create-form" onsubmit={create}>
    <h3>{copy.createRosterMeeting}</h3>
    <label>{copy.meetingTitle} <input required maxlength="200" bind:value={title} /></label>
    <label>{copy.scheduledTime}<input required type="datetime-local" bind:value={scheduled} /></label>
    <label>{copy.rosterTable}
      <select required bind:value={sheetId} onchange={() => { presetKey = ""; displayField = ""; checkField = ""; }}>
        <option value="">{copy.selectRoster}</option>
        {#each sheets as item (String(item.id))}
          <option value={String(item.id)}>{item.workbook_name ? item.workbook_name + " / " : ""}{item.label}</option>
        {/each}
      </select>
    </label>
    {#if presets.length}
      <label>{copy.preset}
        <select bind:value={presetKey}>
          <option value="">{copy.manual}</option>
          {#each presets as preset (preset.key)}<option value={preset.key}>{preset.label}</option>{/each}
        </select>
      </label>
      {#if selectedPreset}
        <p class="hint">
          {copy.presetRules}{selectedPreset.admission === "direct" ? copy.directAdmission : copy.hostApproval} ·
          {selectedPreset.check_mode === "suffix4" ? copy.presetSuffix : selectedPreset.check_mode === "full" ? copy.presetFull : copy.presetDefault}。
        </p>
      {/if}
    {/if}
    {#if sheet && !presetKey}
      <label>{copy.displayNameField} <select required bind:value={displayField}>
        <option value="">{copy.selectField}</option>
        {#each sheet.column_defs ?? [] as column (column.key)}<option value={column.key}>{column.label || column.key}</option>{/each}
      </select></label>
      <label>{copy.checkField} <select bind:value={checkField}>
        <option value="">{copy.noCheck}</option>
        {#each sheet.column_defs ?? [] as column (column.key)}<option value={column.key}>{column.label || column.key}</option>{/each}
      </select></label>
      {#if checkField}
        <label>{copy.checkMode} <select bind:value={checkMode}><option value="full">{copy.fullMatch}</option><option value="suffix4">{copy.lastFour}</option></select></label>
        <p class="hint">{checkMode === "suffix4" ? copy.lastFourHint : copy.fullMatchHint}</p>
      {:else}
        <p class="hint">{copy.noCheckHint}</p>
      {/if}
      <label>{copy.admissionMethod} <select bind:value={admission}><option value="waiting">{copy.manualAdmission}</option><option value="direct">{copy.directAdmission}</option></select></label>
      <p class="hint">{admission === "direct" ? copy.automaticAdmissionHint : copy.manualAdmissionHint}</p>
      <label>{copy.sessionPolicy} <select bind:value={concurrency}><option value="replace">{copy.replaceSession}</option><option value="reject">{copy.rejectSession}</option></select></label>
    {/if}
    <div class="actions">
      <button class="primary" disabled={busy || !sheetId}>{copy.createMeeting}</button>
      {#if meetings.length}<button type="button" disabled={busy} onclick={() => (meetingsState = setRosterCreateFormOpen(meetingsState, false))}>{copy.cancel}</button>{/if}
    </div>
  </form>
  {/if}

  {#if meetings.length}
    <nav class="meeting-list" aria-label={copy.createdMeetings}>
      {#each meetings as item (item.id)}
        {@const displayStatus = rosterDisplayStatus(item, displayNow)}
        <button type="button" class="meeting-item" aria-current={item.id === meetingId ? "true" : undefined}
          disabled={busy} onclick={() => { if (item.id !== meetingId) void run(() => select(item)); }}>
          <span class="meeting-title">{item.title}</span>
          <span class="meeting-meta">
            <span class="status-chip" class:open={displayStatus === "open" || displayStatus === "earlyRoom"}>{copy[displayStatus]}</span>
            <span>{copy.scheduledTime}{" "}<time datetime={item.scheduled_at}>{formatBeijingTime(item.scheduled_at)}</time></span>
          </span>
        </button>
      {/each}
    </nav>
    {#if !meeting}<p class="hint">{copy.pickMeeting}</p>{/if}
  {/if}
  {#if meeting}
    {@const current = meeting}
    {#if rosterDisplayStatus(current, displayNow) === "scheduled" || rosterDisplayStatus(current, displayNow) === "earlyRoom"}
      <p class="hint">{copy.earlyEntryHint}</p>
    {/if}
    <p class="hint">
      {copy.mode}<span class="hint-badge">{admissionSummary(current)}</span> · <span class="hint-badge">{checkModeSummary(current)}</span>
    </p>
    {#if current.settlement_pending}
      <p role="status">{copy.sealing}</p>
    {:else if current.status === "open"}
      <div class="actions">
        {#if moderation}
          <button class="primary" disabled={busy} onclick={() => void run(() => enterHostRoom(current))}>{copy.joinHost}</button>
        {:else if !current.room_id || moderation === null}
          <button disabled={busy} onclick={() => void run(() => enterHostRoom(current, true), true)}>
            {current.room_id ? copy.restartMedia : copy.startMedia}
          </button>
        {/if}
        <button disabled={busy} onclick={() => void run(async () => {
          if (!window.confirm(copy.confirmEnd)) return;
          try { if (!isWorkspaceConnectionWriteLocked(getSurreal())) await recordsRef?.persistVotingSettings(); }
          catch { if (!window.confirm(copy.confirmEndUnsavedSettings)) return; }
          const result = await api.end(current.id);
          if (disposed || meetingId !== current.id) return;
          if (result === "processing") {
            meetings = meetings.map((item) => item.id === current.id ? { ...item, settlement_pending: true } : item);
          } else {
            meetings = meetings.map((item) => item.id === current.id ? { ...item, status: "closed", settlement_pending: false } : item);
            onend(current.room_id);
            await recordsRef?.refreshArchiveAfterSettlement();
          }
          nudgeLiveState();
        })}>{copy.endForEveryone}</button>
      </div>
      {#if current.room_id && moderation === null}
        <p role="status">{copy.mediaUnavailable}</p>
      {/if}
      {#if moderation}
        {@const controls = moderation}
        <h3>{copy.hostControls}</h3>
        <div class="actions">
          <button disabled={busy} aria-pressed={controls.locked}
            onclick={() => void moderate(current, { action: "lock", locked: !controls.locked })}>
            {controls.locked ? copy.unlock : copy.lock}
          </button>
          <button disabled={busy} onclick={() => void moderate(current, { action: "mute-all" })}>{copy.muteAll}</button>
          <label>{copy.spotlight}
            <select disabled={busy} value={controls.focus} onchange={(event) => {
              const focus = event.currentTarget.value;
              if (focus === "auto" || focus === "speaker" || focus === "screen") void moderate(current, { action: "focus", focus });
            }}>
              <option value="auto">{copy.autoSpotlight}</option>
              <option value="speaker">{copy.speakerSpotlight}</option>
              <option value="screen">{copy.shareSpotlight}</option>
            </select>
          </label>
        </div>
        <h4>{copy.handsAndParticipants}</h4>
        <ul>
          {#each controls.participants as participant (participant.id)}
            {@const hint = passHintsById.get(participant.pass)}
            <li>
              <span>{participant.name}
                {#if hint}<span class="identity-badge">{rosterIdentityHintText(hint, exportCopy)}</span>{/if}
                · {participant.raisedAt !== undefined
                ? copy.raisedAt(new Date(participant.raisedAt).toLocaleTimeString()) : participant.speaking ? copy.canSpeak : copy.listenOnly}</span>
              <button disabled={busy} onclick={() => void moderate(current, {
                action: participant.speaking ? "withdraw" : "allow", identity: participant.id,
              })}>{participant.speaking ? copy.revokeSpeaking : copy.allowSpeaking}</button>
              <button disabled={busy} onclick={() => void run(async () => {
                if (!window.confirm(copy.confirmRemove(participant.name))) return;
                await api.revoke(current.id, participant.pass);
                nudgeLiveState();
              })}>{copy.removeAndRevoke}</button>
            </li>
          {:else}
            <li>{copy.noParticipants}</li>
          {/each}
        </ul>
      {/if}
      <h3>{copy.bulkIssue}</h3>
      {#if activePasses.size}<p>{copy.reissueHint}</p>{/if}
      {#if rows.length === 0}<p>{copy.noRosterRows}</p>{/if}
      <ul>
        {#each rows as row (row.id)}
          {@const issued = activePasses.get(row.id)}
          <li><label><input type="checkbox" checked={!issued && rowIds.includes(row.id)}
            onchange={(event) => { rowIds = event.currentTarget.checked ? [...rowIds, row.id] : rowIds.filter((id) => id !== row.id); }}
            disabled={!!issued || busy || (rowIds.length >= 500 && !rowIds.includes(row.id))} /> {row.name || row.id}
            {#if row.identityHint}<span class="identity-badge">{row.identityHint}</span>{/if}</label>
            {#if issued}
              {@const status = passStatus(issued, current)}
              <span>{status === copy.valid ? copy.validPassIssued : copy.passIssued(status)}</span>
            {/if}
          </li>
        {/each}
      </ul>
      <div class="actions">
        <button disabled={busy || page === 0} onclick={() => void run(() => readRows(current, page - 1))}>{copy.previous}</button>
        <span>{copy.pageNumber(page + 1)}</span>
        <button disabled={busy || !more} onclick={() => void run(() => readRows(current, page + 1))}>{copy.next}</button>
        <button disabled={busy || !rowIds.length} onclick={() => void run(async () => {
          download(await api.issue(current.id, rowIds, $meetingCatalog.language)); rowIds = []; nudgeLiveState();
        })}>{copy.issueAndDownload(rowIds.length)}</button>
      </div>
    {/if}

    {#if current.admission === "waiting" && current.status === "open" && !current.settlement_pending}
      <h3>{copy.waitingRoom}</h3>
      {#if !waiting.length}<p>{copy.noWaiting}</p>{/if}
      <ul>
        {#each waiting as item (item.id)}
          <li>
            <span>{item.name}</span>
            {#if item.identityHint}<span class="identity-badge">{rosterIdentityHintText(item.identityHint, exportCopy)}</span>{/if}
            <button class="primary" disabled={busy || moderation?.locked} onclick={() => void run(() => decide(current, item, "admit"))}>{copy.admit}</button>
            <button disabled={busy} onclick={() => void run(() => decide(current, item, "reject"))}>{copy.reject}</button>
          </li>
        {/each}
      </ul>
    {/if}

    <section class="statements-panel" aria-label={copy.statementsAndQuestions}>
      <div class="actions">
        <h3>{copy.liveStatementsAndQuestions}</h3>
        <button type="button" disabled={!statements.length} onclick={exportStatementsCsv}>{copy.exportQuestions}</button>
      </div>
      {#if !statements.length}
        <p class="hint">{copy.noStatements}</p>
      {:else}
        <ul>
          {#each statements as item (item.id)}
            <li class="statement-item">
              <div class="actions">
                <span class="hint-badge">{item.kind === "question" ? copy.question : copy.statement}</span>
                <strong>{item.attendee_name}</strong>
                {#if item.identity_hint}<span class="identity-badge">{item.identity_hint}</span>{/if}
                <time class="hint" datetime={item.created_at}>{withBeijingZone(formatBeijingTime(item.created_at))}</time>
              </div>
              <p class="statement-content">{item.content}</p>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#key current.id}
      {#if !current.settlement_pending}
      <RosterMeetingRecords
        bind:this={recordsRef}
        {api}
        {slug}
        meeting={current}
        {sheets}
        {polls}
        pollsError={liveError}
        onrefresh={nudgeLiveState}
        onSheetsCreated={loadSheets}
      />
      {/if}
      {#if current.status === "closed" && !current.settlement_pending && current.room_id}
        <h3>{copy.evidence}</h3>
        <button disabled={busy} onclick={() => void runEvidence(async () => {
          evidenceStatus = undefined;
          evidenceStatus = { meeting: current.id, status: await api.evidenceStatus(current.id) };
        })}>{copy.checkEvidence}</button>
        <button disabled={busy} onclick={() => void runEvidence(async () => {
          await api.finalizeEvidence(current.id);
          notice = copy.resealRequested;
        })}>{copy.requestReseal}</button>
        {#if evidenceConflict}
          <p role="alert">{copy.evidenceUnverified}</p>
        {/if}
        {#if evidenceStatus?.meeting === current.id}
          <p>{copy.trustRoot}<code>{evidenceStatus.status.root}</code></p>
          <p>{copy.retainWithWorkspace}</p>
          <button disabled={busy} onclick={() => void runEvidence(async () => {
            await downloadSealed(current.id);
          })}>{copy.downloadEvidence}</button>
        {/if}
        <button disabled={busy} onclick={() => void runEvidence(async () => {
          const { confirmation } = await api.confirmDeletion(current.id);
          pendingDeletion = { meeting: current.id, confirmation };
        })}>{copy.deleteEvidence}</button>
        {#if pendingDeletion?.meeting === current.id}
          <p role="alert">{copy.deleteFormalWarning} <code>{current.id}</code></p>
          <button disabled={busy} onclick={() => { pendingDeletion = undefined; }}>{copy.cancelDeletion}</button>
          <button disabled={busy} onclick={() => void runEvidence(async () => {
            if (pendingDeletion?.meeting !== current.id) return;
            await api.deleteEvidence(current.id, pendingDeletion.confirmation);
            pendingDeletion = undefined;
            evidenceStatus = undefined;
            notice = copy.evidenceDeleted;
          })}>{copy.confirmDeletion}</button>
        {/if}
      {/if}
    {/key}
    <h3>{copy.meetingPasses}</h3>
    {#if !passes.length}<p>{copy.noPasses}</p>{/if}
    {#if current.status === "closed" && !current.settlement_pending && activePasses.size}<p class="hint">{copy.closedPassesHint}</p>{/if}
    <ul>
      {#each passes as item (item.id)}
        {@const lockedUntil = item.locked_until}
        <li>
          <span>{rows.find(({ id }) => id === item.row_id)?.name || item.row_id}
            {#if item.identityHint}<span class="identity-badge">{rosterIdentityHintText(item.identityHint, exportCopy)}</span>{/if}
            · {passStatus(item, current)}
            · {item.opened_at ? copy.verifiedAt(new Date(item.opened_at).toLocaleString()) : copy.notVerified}</span>
          {#if item.failure_count > 0}<span>{copy.failedVerification(item.failure_count)}</span>{/if}
          {#if lockedUntil && Date.parse(lockedUntil) > Date.now()}
            <span>{copy.verificationLockedUntil} <time datetime={lockedUntil}>{new Date(lockedUntil).toLocaleString()}</time></span>
          {/if}
          {#if item.status === "active" && current.status === "open" && !current.settlement_pending}
            <button disabled={busy} onclick={() => void run(async () => {
              download(await api.reissue(current.id, item.row_id, $meetingCatalog.language)); nudgeLiveState();
            })}>{copy.reissue}</button>
            <button disabled={busy} onclick={() => void run(() => revokePass(current, item.id))}>{copy.revoke}</button>
            {#if item.lease_state === "admitted"}
              <button class="danger" disabled={busy} onclick={() => void run(() => decide(current, item, "kick"))}>{copy.kick}</button>
            {/if}
          {:else if item.status === "active" && item.lease_state !== "kicked" && !current.settlement_pending}
            <button disabled={busy} onclick={() => void run(() => revokePass(current, item.id))}>{copy.revoke}</button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
</section>

<style>
  section { display: grid; gap: 0.85rem; padding: 1.1rem 1.25rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .roster-admin { padding: 1.25rem; box-shadow: var(--shadow-xs); }
  .roster-admin > :global(*) { min-width: 0; }
  section section { background: var(--surface); box-shadow: none; }
  header, .actions, li { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
  header { justify-content: space-between; }
  .roster-admin > header { padding-bottom: 0.75rem; border-bottom: 1px solid var(--border); }
  form { display: grid; gap: 0.75rem; max-width: 36rem; }
  label { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 0.5rem; }
  ul { display: grid; gap: 0.4rem; margin: 0; padding: 0; list-style: none; }
  li { padding: 0.45rem 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface-2); }
  .hint { margin: 0; color: var(--text-3); font-size: var(--fs-sm); }
  .identity-badge {
    display: inline-block;
    padding: 0.1rem 0.5rem;
    border-radius: var(--radius-pill);
    background: var(--soft);
    color: var(--text-2);
    font-size: var(--fs-xs);
    font-weight: 600;
  }
  .hint-badge {
    display: inline-block;
    padding: 0.12rem 0.5rem;
    border-radius: var(--radius-pill);
    background: var(--info-bg);
    color: var(--info);
    font-size: var(--fs-xs);
    font-weight: 600;
  }
  .head-text { display: grid; gap: 0.2rem; }
  .head-text h2 { margin: 0; font-size: var(--fs-lg); }
  .create-form { max-width: none; padding: 1rem 1.1rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); }
  .create-form h3 { margin: 0; font-size: var(--fs-md); }
  .create-form label { display: grid; gap: 0.3rem; max-width: 32rem; font-size: var(--fs-sm); font-weight: 600; color: var(--text-2); }
  .meeting-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 15rem), 1fr)); gap: 0.6rem; }
  .meeting-item {
    display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.35rem; justify-items: start;
    min-width: 0; height: auto; padding: 0.7rem 0.85rem; text-align: left; white-space: normal;
    border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); font-weight: 500;
  }
  .meeting-item:hover:not(:disabled) { border-color: var(--border-dark); background: var(--surface); }
  .meeting-item[aria-current="true"] { border-color: var(--primary); box-shadow: var(--focus-ring); }
  .meeting-title { font-weight: 600; color: var(--text-1); overflow-wrap: anywhere; }
  .meeting-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; min-width: 0; color: var(--text-3); font-size: var(--fs-xs); }
  .meeting-meta > span { min-width: 0; overflow-wrap: anywhere; }
  .status-chip { padding: 0.05rem 0.5rem; border-radius: var(--radius-pill); background: var(--soft); color: var(--text-2); font-weight: 600; }
  .status-chip.open { background: var(--primary-light); color: var(--primary); }
  .statements-panel { display: grid; gap: 0.5rem; padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); }
  .statement-item { display: grid; gap: 0.25rem; padding: 0.55rem 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface-2); }
  .statement-content { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
