<script lang="ts">
  import { onMount } from "svelte";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import CreditorAnnouncementsDialog from "../../components/CreditorAnnouncementsDialog.svelte";
  import { loadWorkspaceQuota } from "../../lib/quota/client";
  import { recordIdString } from "../../lib/record-id";
  import { getSurreal } from "../../lib/surreal";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import type { createRosterAdminApi, RosterMeeting, RosterPass } from "../../lib/meeting/roster-admin";
  import {
    archiveFields, buildRosterArchiveCsv, createMissingArchiveSheets, isRosterArchiveSheet,
    printRosterArchive, readRosterArchive,
    type ArchiveKind, type RosterArchiveConfig, type RosterArchiveSheets, type RosterWorkbookSheet,
  } from "../../lib/meeting/roster-archive";
  import {
    buildResolutionAnnouncementDraft, buildRosterBallotsCsv, detectApproveOptionKey, downloadMeetingFile,
    evaluateBankruptcyArticle64, isPollClosed, RESOLUTION_THRESHOLD_LABELS,
    type Article64Evaluation, type ResolutionThresholdKind, type RosterPollOption, type RosterPollResult,
  } from "../../lib/meeting/roster-polls";

  let { api, slug, meeting, sheets, passes = [], polls: providedPolls, pollsError: providedError, onrefresh, onSheetsCreated }: {
    api: ReturnType<typeof createRosterAdminApi>;
    slug: string;
    meeting: RosterMeeting;
    sheets: RosterWorkbookSheet[];
    passes?: RosterPass[];
    polls?: RosterPollResult[];
    pollsError?: string;
    onrefresh?: () => void;
    onSheetsCreated?: () => Promise<void> | void;
  } = $props();
  let localPolls = $state<RosterPollResult[]>();
  let localError = $state("");
  const polls = $derived(providedPolls ?? localPolls);
  const pollsError = $derived(providedError ?? localError);
  let expandedBallots = $state<Record<string, boolean>>({});
  let now = $state(Date.now());
  let creating = $state(false);
  let createError = $state("");
  let agendaIndex = $state("");
  let title = $state("");
  let deadline = $state("");
  let allowChange = $state(false);
  let options = $state<RosterPollOption[]>([{ key: "option_1", label: "" }, { key: "option_2", label: "" }]);
  let nextOption = 3;

  // 破产法第 64 条双过半实时判定状态
  let threshold = $state<ResolutionThresholdKind>("ordinary");
  let approveKeys = $state<Record<string, string>>({});
  let attendeeBasisOverride = $state("");
  let weightBasisOverride = $state("");
  let rosterWeightTotal = $state<number | null>(null);
  let resolutionDialogOpen = $state(false);
  let resolutionDraft = $state<{ title: string; category: "resolution"; body_markdown: string }>();

  let defaults = $state<RosterArchiveConfig["defaults"]>();
  let attendanceSheet = $state("");
  let voteSheet = $state("");
  let ballotSheet = $state("");
  let weightField = $state("");
  let saved = $state<(RosterArchiveSheets & { weightField?: string })>();
  let archiveLoading = $state(true);
  let archiveBusy = $state(false);
  let archiveReady = $state(false);
  let archiveError = $state("");
  let archiveNotice = $state("");
  let archiveNeedsBindPrompt = $state(false);
  let archiveCanRetry = $state(false);
  let disposed = false;
  let poller: AdaptivePoller | undefined;
  let revision = 0;
  let wasOpen = false;
  let lastLoadedWeightKey = "";

  const rosterSheet = $derived(sheets.find((entry) => String(entry.id) === meeting.sheet_id));
  const weightColumns = $derived(
    rosterSheet?.column_defs?.filter(({ field_type }) => field_type === "number" || field_type === "decimal") ?? [],
  );
  const attendanceSheets = $derived(sheets.filter((entry) => isRosterArchiveSheet(entry, "attendance")));
  const voteSheets = $derived(sheets.filter((entry) => isRosterArchiveSheet(entry, "vote")));
  const ballotSheets = $derived(sheets.filter((entry) => isRosterArchiveSheet(entry, "ballot")));
  const targetsAvailable = $derived(
    attendanceSheets.some((entry) => String(entry.id) === attendanceSheet)
    && voteSheets.some((entry) => String(entry.id) === voteSheet)
    && attendanceSheet !== voteSheet
    && (!ballotSheet || (ballotSheets.some((entry) => String(entry.id) === ballotSheet)
      && ballotSheet !== attendanceSheet && ballotSheet !== voteSheet)),
  );
  const dirty = $derived(
    saved?.attendanceSheet !== attendanceSheet
    || saved?.voteSheet !== voteSheet
    || (saved?.ballotSheet ?? "") !== ballotSheet
    || (saved?.weightField ?? "") !== weightField,
  );

  // 自动统计有效出席有表决权总人数与无财产担保债权总额
  const attendingPassesCount = $derived(
    passes.filter((item) => item.status === "active" && item.lease_state !== "kicked" && !!item.opened_at).length,
  );
  const maxBallotCount = $derived(
    Math.max(0, ...(polls ?? []).map((poll) => poll.results.reduce((sum, r) => sum + r.count, 0))),
  );
  const defaultTotalAttendees = $derived(Math.max(attendingPassesCount, maxBallotCount));
  const maxBallotWeight = $derived(
    Math.max(0, ...(polls ?? []).map((poll) => poll.results.reduce((sum, r) => sum + r.weight, 0))),
  );
  const defaultTotalUnsecuredWeight = $derived(
    weightField
      ? (rosterWeightTotal !== null && rosterWeightTotal > 0 ? rosterWeightTotal : maxBallotWeight)
      : defaultTotalAttendees,
  );
  const effectiveTotalAttendees = $derived((() => {
    const trimmed = attendeeBasisOverride.trim();
    if (!trimmed) return defaultTotalAttendees;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : defaultTotalAttendees;
  })());
  const effectiveTotalUnsecuredWeight = $derived((() => {
    const trimmed = weightBasisOverride.trim();
    if (!trimmed) return defaultTotalUnsecuredWeight;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultTotalUnsecuredWeight;
  })());

  function approveKeyFor(poll: RosterPollResult): string {
    const custom = approveKeys[poll.id];
    if (custom && poll.results.some((r) => r.key === custom)) return custom;
    return detectApproveOptionKey(poll.results);
  }

  function evaluatePoll(poll: RosterPollResult): { approveKey: string; approveLabel: string; evaluation: Article64Evaluation } {
    const approveKey = approveKeyFor(poll);
    const matched = poll.results.find((r) => r.key === approveKey);
    const evaluation = evaluateBankruptcyArticle64({
      threshold,
      approveCount: matched?.count ?? 0,
      approveWeight: matched?.weight ?? 0,
      totalAttendees: effectiveTotalAttendees,
      totalUnsecuredWeight: effectiveTotalUnsecuredWeight,
    });
    return { approveKey, approveLabel: matched?.label ?? approveKey, evaluation };
  }

  function openResolutionAnnouncement() {
    const pollSummaries = (polls ?? []).map((poll) => {
      const { approveLabel, evaluation } = evaluatePoll(poll);
      return {
        title: poll.title,
        threshold,
        approveOptionLabel: approveLabel,
        results: poll.results.map(({ key, label, count, weight }) => ({ key, label, count, weight })),
        evaluation,
      };
    });
    resolutionDraft = buildResolutionAnnouncementDraft({
      meetingTitle: meeting.title,
      scheduledAt: meeting.scheduled_at,
      totalAttendees: effectiveTotalAttendees,
      totalUnsecuredWeight: effectiveTotalUnsecuredWeight,
      polls: pollSummaries,
    });
    resolutionDialogOpen = true;
  }

  async function refreshRosterWeightTotal(fieldKey: string) {
    if (!fieldKey || !rosterSheet?.table_name) {
      rosterWeightTotal = null;
      return;
    }
    const cacheKey = `${rosterSheet.table_name}:${fieldKey}`;
    if (lastLoadedWeightKey === cacheKey) return;
    lastLoadedWeightKey = cacheKey;
    try {
      const records = await getSurreal().query<Record<string, unknown>>(
        "SELECT id, $this[$field] AS weight_value FROM type::table($table) LIMIT 10001",
        { table: rosterSheet.table_name, field: fieldKey },
      );
      if (disposed) return;
      let sum = 0;
      for (const row of records) {
        const val = Number(row.weight_value);
        if (Number.isFinite(val) && val > 0) sum += val;
      }
      rosterWeightTotal = Math.round(sum * 100) / 100;
    } catch {
      if (!disposed) rosterWeightTotal = null;
    }
  }

  function errorText(cause: unknown, fallback: string) {
    return cause instanceof Error ? cause.message : fallback;
  }

  async function refreshPolls() {
    if (creating || disposed) return;
    const requested = revision;
    try {
      const next = await api.polls(meeting.id);
      if (!disposed && requested === revision) { localPolls = next; localError = ""; }
    } catch (cause) {
      if (!disposed && requested === revision) {
        localError = errorText(cause, "无法加载表决议题。");
        if (isTerminalPollingError(cause)) localPolls = undefined;
      }
      throw cause;
    }
  }

  function applyAgenda(value: string) {
    const item = value ? defaults?.agenda?.[Number(value)] : undefined;
    if (!item) return;
    title = item.title;
    options = item.options.map((option) => ({ ...option }));
    allowChange = item.allowChange;
  }

  function addOption() {
    let key: string;
    do { key = `option_${nextOption++}`; } while (options.some((entry) => entry.key === key));
    options.push({ key, label: "" });
  }

  async function createPoll(event: SubmitEvent) {
    event.preventDefault();
    if (creating || meeting.status !== "open") return;
    const deadlineAt = `${deadline}+08:00`;
    if (isPollClosed(deadlineAt, Date.now())) { createError = "截止时间必须晚于当前时间。"; return; }
    const trimmed = options.map(({ key, label }) => ({ key, label: label.trim() }));
    if (!title.trim() || trimmed.length < 2 || trimmed.some(({ label }) => !label)
        || new Set(trimmed.map(({ label }) => label)).size !== trimmed.length) {
      createError = "请填写议题和至少两个不同的选项。";
      return;
    }
    creating = true;
    createError = "";
    revision++;
    try {
      await api.createPoll(meeting.id, { title: title.trim(), deadline: new Date(deadlineAt).toISOString(), options: trimmed, allowChange });
      title = deadline = agendaIndex = "";
      allowChange = false;
      options = [{ key: "option_1", label: "" }, { key: "option_2", label: "" }];
      nextOption = 3;
    } catch (cause) { createError = errorText(cause, "无法发起表决。"); }
    finally {
      creating = false;
      if (!disposed) {
        if (onrefresh) onrefresh();
        else poller?.nudge();
      }
    }
  }

  function exportBallots(poll: RosterPollResult) {
    const csv = new Blob([buildRosterBallotsCsv(poll.ballots)], { type: "text/csv;charset=utf-8" });
    downloadMeetingFile(csv, `${poll.title}-逐票明细.csv`);
  }

  async function loadConfig() {
    archiveLoading = true;
    archiveError = "";
    archiveReady = false;
    try {
      const config = await api.archiveConfig(meeting.id);
      if (disposed) return;
      defaults = config.defaults;
      attendanceSheet = config.attendanceSheet ?? "";
      voteSheet = config.voteSheet ?? "";
      ballotSheet = config.ballotSheet ?? "";
      saved = attendanceSheet && voteSheet
        ? { attendanceSheet, voteSheet, ballotSheet: ballotSheet || null, weightField: config.weightField }
        : undefined;
      weightField = saved ? saved.weightField ?? "" : config.defaults?.weightField ?? "";
      archiveReady = true;
      if (weightField) void refreshRosterWeightTotal(weightField);
    } catch (cause) { archiveError = errorText(cause, "无法加载归档配置。"); }
    finally { archiveLoading = false; }
  }

  async function runArchive(action: () => Promise<void>) {
    if (archiveBusy) return;
    archiveBusy = true;
    archiveError = archiveNotice = "";
    archiveCanRetry = false;
    try { await action(); }
    catch (cause) { archiveError = errorText(cause, "无法完成归档操作。"); }
    finally { archiveBusy = false; }
  }

  function saveConfig(event: SubmitEvent) {
    event.preventDefault();
    if (!archiveReady || !targetsAvailable) return;
    void runArchive(async () => {
      const input: RosterArchiveSheets & { weightField?: string } = {
        attendanceSheet,
        voteSheet,
        ballotSheet: ballotSheet || null,
        weightField: weightField || undefined,
      };
      await api.saveArchiveConfig(meeting.id, input);
      saved = input;
      archiveNeedsBindPrompt = false;
      archiveNotice = "归档配置已保存。";
    });
  }

  async function performArchiveWrite() {
    const written = await api.archive(meeting.id);
    if (!disposed) {
      saved = {
        attendanceSheet: written.attendanceSheet,
        voteSheet: written.voteSheet,
        ballotSheet: written.ballotSheet ?? saved?.ballotSheet ?? null,
        weightField: saved?.weightField,
      };
      attendanceSheet = written.attendanceSheet;
      voteSheet = written.voteSheet;
      ballotSheet = written.ballotSheet ?? ballotSheet;
      archiveNeedsBindPrompt = false;
      archiveCanRetry = false;
      archiveNotice = written.ballotSheet
        ? "三表归档（签到、表决统计、逐票明细）已同步回写。"
        : "归档已回写，可以导出。";
    }
  }

  function generateArchive() {
    if (!saved || dirty) return;
    void runArchive(performArchiveWrite);
  }

  function oneClickCreateAndBind() {
    if (archiveBusy) return;
    const workbookId = recordIdString(rosterSheet?.workbook);
    const rosterSheetId = recordIdString(rosterSheet?.id);
    if (!workbookId || !rosterSheetId) {
      archiveError = "无法识别当前名册所属工作簿，请刷新页面后重试。";
      return;
    }
    void runArchive(async () => {
      const created = await createMissingArchiveSheets(
        getSurreal(),
        workbookId,
        sheets,
        rosterSheetId,
        { getWorkspaceQuotaView: () => loadWorkspaceQuota(slug).catch(() => null) },
      );
      await onSheetsCreated?.();
      const input: RosterArchiveSheets & { weightField?: string } = {
        attendanceSheet: String(created.attendanceSheet),
        voteSheet: String(created.voteSheet),
        ballotSheet: String(created.ballotSheet),
        weightField: weightField || undefined,
      };
      await api.saveArchiveConfig(meeting.id, input);
      if (disposed) return;
      attendanceSheet = input.attendanceSheet;
      voteSheet = input.voteSheet;
      ballotSheet = input.ballotSheet ?? "";
      saved = input;
      archiveNeedsBindPrompt = false;
      archiveNotice = created.createdCount > 0
        ? `已创建 ${created.createdCount} 张并绑定三张归档多维表（《会议签到归档》《会议表决统计》《会议逐票明细》）。`
        : "已复用工作簿内现有三张归档多维表并完成绑定。";
    });
  }

  /** 供主持人点击「结束全体会议」后自动触发归档同步。失败不阻塞闭会，清晰提示并允许点击重试。 */
  export async function syncArchiveAfterClose(): Promise<void> {
    if (!archiveReady) {
      await loadConfig();
    }
    if (disposed) return;
    if (!saved || dirty) {
      archiveNeedsBindPrompt = true;
      archiveNotice = "";
      archiveError = "";
      return;
    }
    archiveBusy = true;
    archiveError = archiveNotice = "";
    archiveCanRetry = false;
    try {
      await performArchiveWrite();
    } catch (cause) {
      if (!disposed) {
        archiveCanRetry = true;
        archiveError = `闭会已完成，但自动写入多维归档失败：${errorText(cause, "请点击「重试归档」完成同步。")}`;
      }
    } finally {
      archiveBusy = false;
    }
  }

  function exportArchive(kind: ArchiveKind, format: "csv" | "pdf") {
    if (!saved || dirty || archiveBusy) return;
    const sheet = kind === "attendance"
      ? saved.attendanceSheet
      : kind === "vote"
        ? saved.voteSheet
        : saved.ballotSheet;
    if (!sheet) return;
    const printable = format === "pdf" ? window.open("", "_blank") : null;
    if (format === "pdf" && !printable) { archiveError = "浏览器阻止了打印窗口，请允许弹出窗口后重试。"; return; }
    if (printable) {
      printable.opener = null;
      printable.document.body.textContent = "正在读取归档数据…";
    }
    void runArchive(async () => {
      try {
        const table = await readRosterArchive(getSurreal(), meeting.id, sheet, kind);
        if (disposed) { printable?.close(); return; }
        if (printable) printRosterArchive(printable, meeting.title, table);
        else downloadMeetingFile(new Blob([buildRosterArchiveCsv(table)], { type: "text/csv;charset=utf-8" }),
          `${meeting.title}-${table.label}.csv`);
        if (!table.rows.length) archiveNotice = "该数据表没有这场会议的归档记录。若尚未回写，请先生成会议归档。";
      } catch (cause) { printable?.close(); throw cause; }
    });
  }

  $effect(() => {
    const open = meeting.status === "open";
    if (wasOpen && !open) poller?.stop();
    wasOpen = open;
    if (polls) now = Date.now();
  });

  $effect(() => {
    if (weightField) void refreshRosterWeightTotal(weightField);
  });

  onMount(() => {
    if (!onrefresh && providedPolls === undefined) {
      poller = createAdaptivePoller({ refresh: refreshPolls, getIntervalMs: () => meeting.status === "open" ? 4_000 : null });
      poller.nudge();
    }
    void loadConfig();
    return () => { disposed = true; poller?.destroy(); };
  });
</script>

<section aria-label="表决与会议归档">
  <h3>会议表决</h3>
  {#if meeting.status === "open"}
    <form onsubmit={createPoll}>
      {#if defaults?.agenda?.length}
        <label>预置议程
          <select bind:value={agendaIndex} onchange={(event) => applyAgenda(event.currentTarget.value)} disabled={creating}>
            <option value="">自定义议题</option>
            {#each defaults.agenda as item, index}<option value={String(index)}>{item.title}</option>{/each}
          </select>
        </label>
      {/if}
      <label>议题 <input required bind:value={title} disabled={creating} /></label>
      <label>截止时间（北京时间）<input type="datetime-local" required bind:value={deadline} disabled={creating} /></label>
      {#each options as option, index (option.key)}
        <div class="actions">
          <label>选项 {index + 1} <input required bind:value={option.label} disabled={creating} /></label>
          <button type="button" disabled={creating || options.length <= 2}
            onclick={() => { options = options.filter(({ key }) => key !== option.key); }}>移除选项 {index + 1}</button>
        </div>
      {/each}
      <div class="actions">
        <button type="button" disabled={creating} onclick={addOption}>添加选项</button>
        <label><input type="checkbox" bind:checked={allowChange} disabled={creating} /> 允许截止前改票</label>
        <button disabled={creating}>发起表决</button>
      </div>
    </form>
    {#if createError}<p role="alert">{createError}</p>{/if}
  {/if}

  <div class="article64-panel">
    <div class="actions">
      <strong>《企业破产法》第 64 条双过半实时判定</strong>
      <label>表决门槛
        <select bind:value={threshold}>
          <option value="ordinary">{RESOLUTION_THRESHOLD_LABELS.ordinary}</option>
          <option value="special">{RESOLUTION_THRESHOLD_LABELS.special}</option>
        </select>
      </label>
    </div>
    <div class="actions">
      <label>出席有表决权总人数
        <input type="number" min="0" step="1" bind:value={attendeeBasisOverride} placeholder={String(defaultTotalAttendees)} />
      </label>
      <label>无财产担保债权总额
        <input type="number" min="0" step="0.01" bind:value={weightBasisOverride} placeholder={String(defaultTotalUnsecuredWeight)} />
      </label>
      <button type="button" disabled={polls === undefined} onclick={openResolutionAnnouncement}>
        一键生成会议决议公告
      </button>
    </div>
    <p class="hint">
      口径说明：人数默认按本场已核验参会人数（与已投票数取较大值）统计；债权总额默认自动汇总名册表{weightField ? `「${weightField}」列` : "（未绑定权重字段，暂按 1 人 = 1 票计）"}，可随时手动微调基准。
    </p>
  </div>

  {#if !polls && !pollsError}<p role="status">正在加载表决结果…</p>{/if}
  {#if pollsError}<p role="alert">{pollsError}</p>{/if}
  {#each polls ?? [] as poll (poll.id)}
    {@const assessment = evaluatePoll(poll)}
    <article>
      <div class="actions">
        <h4>{poll.title}</h4>
        <span
          class="badge"
          class:badge-pass={assessment.evaluation.passed}
          class:badge-fail={!assessment.evaluation.basisInsufficient && !assessment.evaluation.passed}
          class:badge-pending={assessment.evaluation.basisInsufficient}
        >
          {#if assessment.evaluation.basisInsufficient}
            待核定基准
          {:else if assessment.evaluation.passed}
            双过半通过
          {:else}
            未达双过半
          {/if}
        </span>
      </div>
      <p>{meeting.status === "closed" || isPollClosed(poll.deadline, now) ? "已截止" : "进行中"}
        · {poll.allowChange ? "截止前可改票" : "提交后不可更改"}</p>
      <p>截止时间（北京时间）<time datetime={poll.deadline}>{formatBeijingTime(poll.deadline)}</time></p>
      <div class="actions">
        <label>赞成/通过选项
          <select value={assessment.approveKey} onchange={(event) => { approveKeys = { ...approveKeys, [poll.id]: event.currentTarget.value }; }}>
            {#each poll.results as result (result.key)}
              <option value={result.key}>{result.label}</option>
            {/each}
          </select>
        </label>
        <span class="hint">{assessment.evaluation.summaryText}</span>
      </div>
      <details><summary>议题版本</summary><code>{poll.version}</code></details>
      <table aria-label={`${poll.title}表决结果`}>
        <thead><tr><th scope="col">选项</th><th scope="col">人数</th><th scope="col">权重合计</th></tr></thead>
        <tbody>
          {#each poll.results as result (result.key)}
            <tr><th scope="row">{result.label}</th><td>{result.count}</td><td>{result.weight}</td></tr>
          {/each}
        </tbody>
      </table>
      <details ontoggle={(event) => { expandedBallots[poll.id] = event.currentTarget.open; }}>
        <summary>逐票明细（{poll.ballots.length} 票）</summary>
        {#if expandedBallots[poll.id]}
          {#if poll.ballots.length}
            <div class="ballot-table">
              <table aria-label={`${poll.title}逐票明细`}>
                <thead>
                  <tr>
                    <th scope="col">姓名</th><th scope="col">选项</th><th scope="col">权重</th><th scope="col">书面意见</th>
                    <th scope="col">提交时间（北京时间）</th><th scope="col">议题版本</th><th scope="col">提交序号</th><th scope="col">回执编号</th>
                  </tr>
                </thead>
                <tbody>
                  {#each poll.ballots as ballot (ballot.receiptNo)}
                    <tr>
                      <th scope="row">{ballot.name}</th><td>{ballot.label}</td><td>{ballot.weight}</td>
                      <td class="ballot-note">{ballot.note || "—"}</td>
                      <td><time datetime={ballot.at}>{formatBeijingTime(ballot.at)}</time></td>
                      <td><code>{ballot.version}</code></td><td>{ballot.revision}</td><td>{ballot.receiptNo}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {:else}
            <p>当前议题暂无选票。</p>
          {/if}
        {/if}
      </details>
      <button disabled={!poll.ballots.length} onclick={() => exportBallots(poll)}>导出逐票明细 CSV</button>
    </article>
  {:else}
    {#if polls && !pollsError}<p>暂无表决议题。</p>{/if}
  {/each}

  <h3>会议归档（三表 AI 多维归档）</h3>
  <p>绑定《会议签到归档》《会议表决统计》《会议逐票明细》后，结束会议时自动同步写入当前工作簿；也可手动刷新归档。导出只包含当前会议的记录。</p>
  {#if archiveNeedsBindPrompt}
    <p role="alert">
      会议已结束，但尚未完成归档表绑定或存在未保存的绑定更改。请点击下方「一键创建并绑定归档多维表」或手动绑定后生成归档。
    </p>
  {/if}
  {#if archiveLoading}
    <p role="status">正在加载归档配置…</p>
  {:else if !archiveReady}
    <button onclick={() => void loadConfig()}>重新加载归档配置</button>
  {:else}
    <div class="actions">
      <button type="button" disabled={archiveBusy || !rosterSheet?.workbook} onclick={oneClickCreateAndBind}>
        一键创建并绑定归档多维表
      </button>
      <span class="hint">将在当前工作簿中自动复用或新建《会议签到归档》《会议表决统计》《会议逐票明细》三张 AI 可聚合多维表。</span>
    </div>
    <form onsubmit={saveConfig}>
      <label>签到数据表（《会议签到归档》）
        <select required bind:value={attendanceSheet} disabled={archiveBusy}>
          <option value="" disabled>请选择</option>
          {#if attendanceSheet && !attendanceSheets.some((entry) => String(entry.id) === attendanceSheet)}
            <option value={attendanceSheet} disabled>原签到数据表不可用</option>
          {/if}
          {#each attendanceSheets as entry (String(entry.id))}
            <option value={String(entry.id)}>{entry.workbook_name ? `${entry.workbook_name} / ` : ""}{entry.label}</option>
          {/each}
        </select>
      </label>
      {#if !attendanceSheets.length}<p class="hint">没有匹配的签到表。所需字段：{Object.keys(archiveFields.attendance).join("、")}。</p>{/if}
      <label>表决统计数据表（《会议表决统计》）
        <select required bind:value={voteSheet} disabled={archiveBusy}>
          <option value="" disabled>请选择</option>
          {#if voteSheet && !voteSheets.some((entry) => String(entry.id) === voteSheet)}
            <option value={voteSheet} disabled>原表决数据表不可用</option>
          {/if}
          {#each voteSheets as entry (String(entry.id))}
            <option value={String(entry.id)}>{entry.workbook_name ? `${entry.workbook_name} / ` : ""}{entry.label}</option>
          {/each}
        </select>
      </label>
      {#if !voteSheets.length}<p class="hint">没有匹配的表决统计表。所需字段：{Object.keys(archiveFields.vote).join("、")}。</p>{/if}
      <label>逐票明细数据表（《会议逐票明细》，选填）
        <select bind:value={ballotSheet} disabled={archiveBusy}>
          <option value="">不绑定逐票明细表</option>
          {#if ballotSheet && !ballotSheets.some((entry) => String(entry.id) === ballotSheet)}
            <option value={ballotSheet} disabled>原逐票明细表不可用</option>
          {/if}
          {#each ballotSheets as entry (String(entry.id))}
            <option value={String(entry.id)}>{entry.workbook_name ? `${entry.workbook_name} / ` : ""}{entry.label}</option>
          {/each}
        </select>
      </label>
      {#if !ballotSheets.length}<p class="hint">没有匹配的逐票明细表，可点击上方「一键创建并绑定归档多维表」自动生成。</p>{/if}
      <label>名册权重字段
        <select bind:value={weightField} disabled={archiveBusy}>
          <option value="">不指定权重字段</option>
          {#if weightField && !weightColumns.some(({ key }) => key === weightField)}
            <option value={weightField} disabled>{weightField}（原配置字段）</option>
          {/if}
          {#each weightColumns as column (column.key)}<option value={column.key}>{column.label || column.key}</option>{/each}
        </select>
      </label>
      {#if attendanceSheet && (attendanceSheet === voteSheet || (ballotSheet && (ballotSheet === attendanceSheet || ballotSheet === voteSheet)))}
        <p role="alert">请选择互不相同的归档数据表。</p>
      {/if}
      <button disabled={archiveBusy || !dirty || !targetsAvailable}>保存归档配置</button>
    </form>
    {#if saved && !dirty}
      <div class="actions">
        <button disabled={archiveBusy || !targetsAvailable} onclick={generateArchive}>
          {archiveCanRetry ? "重试归档" : "生成会议归档"}
        </button>
        <button disabled={archiveBusy} onclick={() => exportArchive("attendance", "csv")}>签到 CSV</button>
        <button disabled={archiveBusy} onclick={() => exportArchive("attendance", "pdf")}>签到打印 / PDF</button>
        <button disabled={archiveBusy} onclick={() => exportArchive("vote", "csv")}>表决统计 CSV</button>
        <button disabled={archiveBusy} onclick={() => exportArchive("vote", "pdf")}>表决统计打印 / PDF</button>
        {#if saved.ballotSheet}
          <button disabled={archiveBusy} onclick={() => exportArchive("ballot", "csv")}>逐票明细归档 CSV</button>
          <button disabled={archiveBusy} onclick={() => exportArchive("ballot", "pdf")}>逐票明细归档 PDF</button>
        {/if}
      </div>
      <p class="hint">导出 PDF 时请在打印对话框选择「另存为 PDF」。</p>
    {/if}
  {/if}
  {#if archiveBusy}<p role="status">正在处理归档…</p>{/if}
  {#if archiveError}
    <div class="actions" role="alert">
      <span>{archiveError}</span>
      {#if archiveCanRetry && saved && !dirty}
        <button type="button" disabled={archiveBusy || !targetsAvailable} onclick={generateArchive}>重试归档</button>
      {/if}
    </div>
  {/if}
  {#if archiveNotice}<p role="status">{archiveNotice}</p>{/if}
</section>

{#if resolutionDialogOpen && resolutionDraft}
  <CreditorAnnouncementsDialog
    {slug}
    initialDraft={resolutionDraft}
    onclose={() => (resolutionDialogOpen = false)}
  />
{/if}

<style>
  section, article, form, label { display: grid; gap: 0.5rem; }
  section, article, .article64-panel { padding: 0.75rem; border: 1px solid var(--border, #aaa); border-radius: 0.5rem; }
  .article64-panel { display: grid; gap: 0.5rem; background: var(--muted, #f8fafc); }
  .actions { display: flex; flex-wrap: wrap; align-items: end; gap: 0.5rem; }
  .actions label:has(input[type="checkbox"]) { display: flex; align-items: center; }
  .hint { margin: 0; font-size: 0.85rem; color: var(--muted-foreground, #52606d); }
  .badge { padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.8rem; font-weight: 600; }
  .badge-pass { background: #e3f5ec; color: #165e3f; border: 1px solid #b5dfc9; }
  .badge-fail { background: #fdecec; color: #9b1c1c; border: 1px solid #f5bcbc; }
  .badge-pending { background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
  th, td { padding: 0.25rem 0.5rem; text-align: start; }
  .ballot-table { overflow-x: auto; }
  .ballot-note { white-space: pre-wrap; overflow-wrap: anywhere; min-width: 10rem; }
  code { overflow-wrap: anywhere; }
  button, input:not([type="checkbox"]), select { padding: 0.45rem 0.6rem; border: 1px solid var(--border, #aaa); border-radius: 0.4rem; }
  button { justify-self: start; }
  [role="alert"] { color: var(--danger, #b22); }
</style>
