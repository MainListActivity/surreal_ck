<script lang="ts">
  import type { RosterMeetingCommand } from "@surreal-ck/shared";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import { onMount } from "svelte";
  import { getSurreal } from "../../lib/surreal";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { RosterRequestError, type RosterStatement } from "../../lib/meeting/roster";
  import { createRosterAdminApi, type EvidenceStatus, type RosterAdminModeration, type RosterLiveState, type RosterMeeting, type RosterMeetingInput, type RosterPass, type RosterWaiting } from "../../lib/meeting/roster-admin";
  import type { RosterWorkbookSheet } from "../../lib/meeting/roster-archive";
  import { buildRosterStatementsCsv, downloadMeetingFile, type RosterPollResult } from "../../lib/meeting/roster-polls";
  import { connectRosterStream, rosterStreamUrl, type RosterStream } from "../../lib/meeting/roster-stream";
  import RosterMeetingRecords from "./RosterMeetingRecords.svelte";

  let { slug, onhost, onend, onback }: {
    slug: string; onhost: (room: string, title: string) => void; onend: (room: string | undefined) => void; onback: () => void;
  } = $props();
  const api = $derived(createRosterAdminApi(slug));
  type Preset = { key: string; label: string; sheet_key: string; check_mode?: "full" | "suffix4"; admission?: "direct" | "waiting" };
  type Sheet = RosterWorkbookSheet & { template_sheet_key?: string; presets?: Preset[] };
  let sheets = $state<Sheet[]>([]);
  let meetings = $state<RosterMeeting[]>([]);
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
  let creating = $state(false);
  let error = $state("");
  let notice = $state("");
  let evidenceStatus = $state<{ meeting: string; status: EvidenceStatus }>();
  let evidenceConflict = $state(false);
  let recordsRef = $state<{ persistVotingSettings: () => Promise<void>; syncArchiveAfterClose: () => Promise<void> }>();
  let disposed = false;

  function passStatus(pass: RosterPass) {
    if (pass.status === "revoked") return "已吊销";
    if (pass.lease_state === "kicked") return "已移出";
    if (pass.expires_at && Date.parse(pass.expires_at) <= Date.now()) return "已过期";
    return "有效";
  }

  function rowIdentityHint(item: Record<string, unknown>, checkKey?: string): string | undefined {
    if (!checkKey) return undefined;
    const raw = item[checkKey];
    const text = typeof raw === "string" || typeof raw === "number" || typeof raw === "bigint"
      ? String(raw).trim().replace(/\s+/gu, "")
      : "";
    return text.length >= 4 ? `尾号 ${text.slice(-4).toUpperCase()}` : undefined;
  }

  function checkModeSummary(target: RosterMeeting): string {
    if (!target.check_field) return "仅访问码验证（无需证件校对）";
    return target.check_mode === "suffix4" ? "校对后四位" : "校对完整内容";
  }

  function admissionSummary(target: RosterMeeting): string {
    return target.admission === "direct" ? "免审直接入场" : "需主持人核准准入（等候室）";
  }

  async function loadSheets() {
    sheets = await getSurreal().query<Sheet>(
      "SELECT id, label, table_name, column_defs, template_sheet_key, workbook, workbook.name AS workbook_name, workbook.template.roster_meeting_presets AS presets FROM sheet ORDER BY label",
    );
  }

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    error = "";
    notice = "";
    busy = true;
    try { await action(); }
    catch (cause) { error = cause instanceof Error ? cause.message : "无法完成名册会议操作"; }
    finally { busy = false; }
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
    if (target.status !== next.status || target.room_id !== roomId) {
      if (target.room_id && (next.status === "closed" || target.room_id !== roomId)) onend(target.room_id);
      meetings = meetings.map((item) => item.id === target.id ? { ...item, status: next.status, room_id: roomId } : item);
    }
    if (next.status === "closed") stopLiveSync();
  }

  function liveFailure(cause: unknown) {
    liveError = cause instanceof RosterRequestError && cause.status < 500 ? cause.message : "无法加载会议实时状态。";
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
        return state.status === "closed";
      },
    });
  }

  function nudgeLiveState() {
    if (!liveStream || meeting?.status !== "open") return;
    if (liveStream.online) return;
    liveRevision++;
    livePoller?.nudge();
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
    if (target.status === "open") startLiveStream(target.id);
    await Promise.all([
      readRows(target, 0),
      target.status === "closed"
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
      meetings = await api.list();
      title = "";
      creating = false;
      await select(created);
    });
  }

  function download(data: Blob) {
    downloadMeetingFile(data, "roster-meeting-invitations.csv");
    notice = "已下载含身份尾号的邀请 CSV。访问码仅在此文件中，请妥善保管。";
  }

  function exportStatementsCsv() {
    if (!meeting || !statements.length) return;
    const csv = new Blob([buildRosterStatementsCsv(statements)], { type: "text/csv;charset=utf-8" });
    downloadMeetingFile(csv, `${meeting.title}-书面发言与现场提问纪要.csv`);
  }

  async function decide(target: RosterMeeting, item: RosterWaiting | RosterPass, action: "admit" | "reject" | "kick") {
    await api.decide(target.id, item.id, item.generation, action);
    nudgeLiveState();
  }

  onMount(() => {
    livePoller = createAdaptivePoller({
      refresh: refreshLiveState,
      getIntervalMs: () => liveStream && !liveStream.online && meeting?.status === "open" ? meeting.room_id ? 4_000 : 6_000 : null,
    });
    void run(async () => {
      await loadSheets();
      meetings = await api.list();
    });
    return () => { disposed = true; stopLiveSync(); livePoller?.destroy(); };
  });
</script>

<section class="ui-native roster-admin">
  <header>
    <div class="head-text">
      <h2>债权人会议管理</h2>
      <p class="hint">按名册签发参会凭证，主持准入、表决与归档。</p>
    </div>
    <div class="actions">
      {#if meetings.length}
        <button class="primary" aria-expanded={creating} onclick={() => (creating = !creating)}>{creating ? "收起新建" : "新建会议"}</button>
      {/if}
      <button onclick={onback}>返回会议</button>
    </div>
  </header>
  {#if creating || meetings.length === 0}
  <form class="create-form" onsubmit={create}>
    <h3>创建名册会议</h3>
    <label>会议标题 <input required maxlength="200" bind:value={title} /></label>
    <label>计划时间（北京时间）<input required type="datetime-local" bind:value={scheduled} /></label>
    <label>名册表
      <select required bind:value={sheetId} onchange={() => { presetKey = ""; displayField = ""; checkField = ""; }}>
        <option value="">选择名册表</option>
        {#each sheets as item (String(item.id))}
          <option value={String(item.id)}>{item.workbook_name ? item.workbook_name + " / " : ""}{item.label}</option>
        {/each}
      </select>
    </label>
    {#if presets.length}
      <label>模板预设
        <select bind:value={presetKey}>
          <option value="">手动配置</option>
          {#each presets as preset (preset.key)}<option value={preset.key}>{preset.label}</option>{/each}
        </select>
      </label>
      {#if selectedPreset}
        <p class="hint">
          预设规则：{selectedPreset.admission === "direct" ? "免审直接入场" : "需主持人核准准入（等候室）"} ·
          {selectedPreset.check_mode === "suffix4" ? "校对指定字段后四位" : selectedPreset.check_mode === "full" ? "校对指定字段完整内容" : "按模板默认校对方式"}。
        </p>
      {/if}
    {/if}
    {#if sheet && !presetKey}
      <label>显示名字段 <select required bind:value={displayField}>
        <option value="">选择字段</option>
        {#each sheet.column_defs ?? [] as column (column.key)}<option value={column.key}>{column.label || column.key}</option>{/each}
      </select></label>
      <label>校对字段 <select bind:value={checkField}>
        <option value="">无需校对（仅凭访问码）</option>
        {#each sheet.column_defs ?? [] as column (column.key)}<option value={column.key}>{column.label || column.key}</option>{/each}
      </select></label>
      {#if checkField}
        <label>校对方式 <select bind:value={checkMode}><option value="full">完整匹配</option><option value="suffix4">后四位</option></select></label>
        <p class="hint">{checkMode === "suffix4" ? "参会人仅需输入证件号/识别码后 4 位（字母不区分大小写）。" : "参会人须输入所选字段的完整内容。"}</p>
      {:else}
        <p class="hint">仅凭 6 位访问码验证，无需参会人额外输入证件信息。</p>
      {/if}
      <label>准入方式 <select bind:value={admission}><option value="waiting">等候主持人核准（人工准入）</option><option value="direct">免审直接入场</option></select></label>
      <p class="hint">{admission === "direct" ? "核验通过后立即直接进入会场并可接收表决。" : "核验通过后先进入等候室，需由主持人点击「准入」后方可入场表决。"}</p>
      <label>并发策略 <select bind:value={concurrency}><option value="replace">替换旧会话</option><option value="reject">拒绝新会话</option></select></label>
    {/if}
    <div class="actions">
      <button class="primary" disabled={busy || !sheetId}>创建会议</button>
      {#if meetings.length}<button type="button" disabled={busy} onclick={() => (creating = false)}>取消</button>{/if}
    </div>
  </form>
  {/if}

  {#if meetings.length}
    <nav class="meeting-list" aria-label="已创建的会议">
      {#each meetings as item (item.id)}
        <button type="button" class="meeting-item" aria-current={item.id === meetingId ? "true" : undefined}
          disabled={busy} onclick={() => { if (item.id !== meetingId) void run(() => select(item)); }}>
          <span class="meeting-title">{item.title}</span>
          <span class="meeting-meta">
            <span class="status-chip" class:open={item.status === "open"}>{item.status === "open" ? "开放中" : "已结束"}</span>
            <span>计划时间（北京时间）<time datetime={item.scheduled_at}>{formatBeijingTime(item.scheduled_at)}</time></span>
          </span>
        </button>
      {/each}
    </nav>
    {#if !meeting}<p class="hint">选择一场会议查看签发、准入与表决。</p>{/if}
  {/if}
  {#if meeting}
    {@const current = meeting}
    <p class="hint">
      本场模式：<span class="hint-badge">{admissionSummary(current)}</span> · <span class="hint-badge">{checkModeSummary(current)}</span>
    </p>
    {#if current.status === "open"}
      <div class="actions">
        {#if moderation}
          <button class="primary" disabled={busy} onclick={() => void run(() => enterHostRoom(current))}>进入主持席</button>
        {:else if !current.room_id || moderation === null}
          <button disabled={busy} onclick={() => void run(() => enterHostRoom(current, true))}>
            {current.room_id ? "重新开启媒体房间" : "启动媒体房间"}
          </button>
        {/if}
        <button disabled={busy} onclick={() => void run(async () => {
          if (!window.confirm("确定结束此名册会议？")) return;
          try { await recordsRef?.persistVotingSettings(); }
          catch { /* 闭会后由归档流程重试计票设置写入。 */ }
          await api.end(current.id);
          if (disposed || meetingId !== current.id) return;
          meetings = meetings.map((item) => item.id === current.id ? { ...item, status: "closed" } : item);
          onend(current.room_id);
          nudgeLiveState();
          await recordsRef?.syncArchiveAfterClose();
        })}>结束全体会议</button>
      </div>
      {#if current.room_id && moderation === null}
        <p role="status">媒体房间已不可用，可以重新开启或直接结束大会。</p>
      {/if}
      {#if moderation}
        {@const controls = moderation}
        <h3>主持秩序控制</h3>
        <div class="actions">
          <button disabled={busy} aria-pressed={controls.locked}
            onclick={() => void moderate(current, { action: "lock", locked: !controls.locked })}>
            {controls.locked ? "解锁会议" : "锁定会议"}
          </button>
          <button disabled={busy} onclick={() => void moderate(current, { action: "mute-all" })}>全员静音</button>
          <label>画面聚焦
            <select disabled={busy} value={controls.focus} onchange={(event) => {
              const focus = event.currentTarget.value;
              if (focus === "auto" || focus === "speaker" || focus === "screen") void moderate(current, { action: "focus", focus });
            }}>
              <option value="auto">自动聚焦主持人共享</option>
              <option value="speaker">锁定主讲画面</option>
              <option value="screen">锁定共享画面</option>
            </select>
          </label>
        </div>
        <h4>举手队列与参会人</h4>
        <ul>
          {#each controls.participants as participant (participant.id)}
            {@const hint = passHintsById.get(participant.pass)}
            <li>
              <span>{participant.name}
                {#if hint}<span class="identity-badge">{hint}</span>{/if}
                · {participant.raisedAt !== undefined
                ? `举手 ${new Date(participant.raisedAt).toLocaleTimeString()}` : participant.speaking ? "可发言" : "只听"}</span>
              <button disabled={busy} onclick={() => void moderate(current, {
                action: participant.speaking ? "withdraw" : "allow", identity: participant.id,
              })}>{participant.speaking ? "收回发言权" : "允许发言"}</button>
              <button disabled={busy} onclick={() => void run(async () => {
                if (!window.confirm(`移出并吊销 ${participant.name} 的本场资格？`)) return;
                await api.revoke(current.id, participant.pass);
                nudgeLiveState();
              })}>移出并吊销本场资格</button>
            </li>
          {:else}
            <li>暂无参会人。</li>
          {/each}
        </ul>
      {/if}
      <h3>批量签发</h3>
      {#if activePasses.size}<p>已有凭证的人员请在下方「参会凭证」中选择「重签」覆盖。</p>{/if}
      {#if rows.length === 0}<p>当前页面没有可选名册行。</p>{/if}
      <ul>
        {#each rows as row (row.id)}
          {@const issued = activePasses.get(row.id)}
          <li><label><input type="checkbox" checked={!issued && rowIds.includes(row.id)}
            onchange={(event) => { rowIds = event.currentTarget.checked ? [...rowIds, row.id] : rowIds.filter((id) => id !== row.id); }}
            disabled={!!issued || busy || (rowIds.length >= 500 && !rowIds.includes(row.id))} /> {row.name || row.id}
            {#if row.identityHint}<span class="identity-badge">{row.identityHint}</span>{/if}</label>
            {#if issued}
              {@const status = passStatus(issued)}
              <span>{status === "有效" ? "已发有效证" : `已发凭证（${status}）`}</span>
            {/if}
          </li>
        {/each}
      </ul>
      <div class="actions">
        <button disabled={busy || page === 0} onclick={() => void run(() => readRows(current, page - 1))}>上一页</button>
        <span>第 {page + 1} 页</span>
        <button disabled={busy || !more} onclick={() => void run(() => readRows(current, page + 1))}>下一页</button>
        <button disabled={busy || !rowIds.length} onclick={() => void run(async () => {
          download(await api.issue(current.id, rowIds)); rowIds = []; nudgeLiveState();
        })}>签发并下载 CSV（{rowIds.length}/500）</button>
      </div>
    {/if}

    {#if current.admission === "waiting" && current.status === "open"}
      <h3>等候室</h3>
      {#if !waiting.length}<p>暂无等候者。</p>{/if}
      <ul>
        {#each waiting as item (item.id)}
          <li>
            <span>{item.name}</span>
            {#if item.identityHint}<span class="identity-badge">{item.identityHint}</span>{/if}
            <button class="primary" disabled={busy || moderation?.locked} onclick={() => void run(() => decide(current, item, "admit"))}>准入</button>
            <button disabled={busy} onclick={() => void run(() => decide(current, item, "reject"))}>拒绝</button>
          </li>
        {/each}
      </ul>
    {/if}

    <section class="statements-panel" aria-label="书面发言与现场提问">
      <div class="actions">
        <h3>书面发言与现场提问（实时图文通道）</h3>
        <button type="button" disabled={!statements.length} onclick={exportStatementsCsv}>导出问答纪要 CSV</button>
      </div>
      {#if !statements.length}
        <p class="hint">暂无参会人书面发言或提问。</p>
      {:else}
        <ul>
          {#each statements as item (item.id)}
            <li class="statement-item">
              <div class="actions">
                <span class="hint-badge">{item.kind === "question" ? "现场提问" : "书面发言"}</span>
                <strong>{item.attendee_name}</strong>
                {#if item.identity_hint}<span class="identity-badge">{item.identity_hint}</span>{/if}
                <time class="hint" datetime={item.created_at}>{formatBeijingTime(item.created_at)}</time>
              </div>
              <p class="statement-content">{item.content}</p>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#key current.id}
      <RosterMeetingRecords
        bind:this={recordsRef}
        {api}
        {slug}
        meeting={current}
        {sheets}
        {passes}
        {polls}
        pollsError={liveError}
        onrefresh={nudgeLiveState}
        onSheetsCreated={loadSheets}
      />
      {#if current.status === "closed" && current.room_id}
        <h3>会议存证</h3>
        <button disabled={busy} onclick={() => void runEvidence(async () => {
          evidenceStatus = undefined;
          evidenceStatus = { meeting: current.id, status: await api.evidenceStatus(current.id) };
        })}>检查可信根与备份期限</button>
        <button disabled={busy} onclick={() => void runEvidence(async () => {
          await api.finalizeEvidence(current.id);
          notice = "已请求封存，请稍后点击「检查可信根与备份期限」。";
        })}>请求重新封存</button>
        {#if evidenceConflict}
          <p role="alert">会议存证尚未封存或可信根不一致。若仍在封存，请稍后重新检查。若尚未开始封存，请点击「请求重新封存」。若持续提示不一致，请联系运维核对可信根与工作区记录，确认一致后再下载。</p>
        {/if}
        {#if evidenceStatus?.meeting === current.id}
          <p>可信根 SHA-256：<code>{evidenceStatus.status.root}</code></p>
          <p>保留期限：{evidenceStatus.status.retainUntil}</p>
          {#if evidenceStatus.status.backupReminder}
            <p role="alert">请立即下载并离线备份存证包；未归档证据不会自动删除。</p>
          {/if}
          <button disabled={busy} onclick={() => void runEvidence(async () => {
            const picker = (window as Window & { showSaveFilePicker?: (options: { suggestedName: string }) =>
              Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }> }).showSaveFilePicker;
            if (picker) {
              const file = await picker.call(window, { suggestedName: "meeting-evidence.tar" }).catch((cause: unknown) => {
                if (cause instanceof DOMException && cause.name === "AbortError") return;
                throw cause;
              });
              if (!file) return;
              const stream = (await api.downloadEvidence(current.id)).body;
              if (!stream) throw new Error("会议存证下载响应为空");
              await stream.pipeTo(await file.createWritable());
              return;
            }
            const blob = await (await api.downloadEvidence(current.id)).blob();
            const link = document.createElement("a");
            const url = URL.createObjectURL(blob);
            link.href = url;
            link.download = "meeting-evidence.tar";
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          })}>下载存证包</button>
        {/if}
      {/if}
    {/key}
    <h3>参会凭证</h3>
    {#if !passes.length}<p>尚未签发凭证。</p>{/if}
    <ul>
      {#each passes as item (item.id)}
        {@const lockedUntil = item.locked_until}
        <li>
          <span>{rows.find(({ id }) => id === item.row_id)?.name || item.row_id}
            {#if item.identityHint}<span class="identity-badge">{item.identityHint}</span>{/if}
            · {passStatus(item)}
            · {item.opened_at ? `已核验 ${new Date(item.opened_at).toLocaleString()}` : "未核验"}</span>
          {#if item.failure_count > 0}<span>核验失败 {item.failure_count} 次</span>{/if}
          {#if lockedUntil && Date.parse(lockedUntil) > Date.now()}
            <span>核验已锁定至 <time datetime={lockedUntil}>{new Date(lockedUntil).toLocaleString()}</time></span>
          {/if}
          {#if item.status === "active" && current.status === "open"}
            <button disabled={busy} onclick={() => void run(async () => {
              download(await api.reissue(current.id, item.row_id)); nudgeLiveState();
            })}>重签</button>
            <button disabled={busy} onclick={() => void run(async () => {
              await api.revoke(current.id, item.id); nudgeLiveState();
            })}>吊销</button>
            {#if item.lease_state === "admitted"}
              <button class="danger" disabled={busy} onclick={() => void run(() => decide(current, item, "kick"))}>踢出</button>
            {/if}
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
  .meeting-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: 0.6rem; }
  .meeting-item {
    display: grid; gap: 0.35rem; justify-items: start; height: auto; padding: 0.7rem 0.85rem; text-align: left;
    border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); font-weight: 500;
  }
  .meeting-item:hover:not(:disabled) { border-color: var(--border-dark); background: var(--surface); }
  .meeting-item[aria-current="true"] { border-color: var(--primary); box-shadow: var(--focus-ring); }
  .meeting-title { font-weight: 600; color: var(--text-1); overflow-wrap: anywhere; }
  .meeting-meta { display: flex; align-items: center; gap: 0.5rem; color: var(--text-3); font-size: var(--fs-xs); }
  .status-chip { padding: 0.05rem 0.5rem; border-radius: var(--radius-pill); background: var(--soft); color: var(--text-2); font-weight: 600; }
  .status-chip.open { background: var(--primary-light); color: var(--primary); }
  .statements-panel { display: grid; gap: 0.5rem; padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); }
  .statement-item { display: grid; gap: 0.25rem; padding: 0.55rem 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface-2); }
  .statement-content { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
