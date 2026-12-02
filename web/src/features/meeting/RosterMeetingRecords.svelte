<script lang="ts">
  import { onMount } from "svelte";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import {
    buildRosterMeetingVoting, canonicalRosterWeightField, defaultResolutionThreshold, employeeOfflineBallotSchema,
    type RosterVotingBasisField, type RosterVotingSettings, type RosterVotingSource,
  } from "@surreal-ck/shared/roster-meeting-voting";
  import {
    buildResolutionAnnouncementDraft, formatVotingAmount, REORG_GROUP_RESULT_LABELS,
    REORG_VOTING_GROUP_KEYS, REORG_VOTING_GROUP_LABELS, RESOLUTION_THRESHOLD_KINDS, RESOLUTION_THRESHOLD_LABELS,
    type EmployeeOfflineBallot, type ReorganizationGroupedEvaluation, type ReorgVotingGroupKey, type ResolutionThresholdKind,
  } from "@surreal-ck/shared/roster-polls";
  import CreditorAnnouncementsDialog from "../../components/CreditorAnnouncementsDialog.svelte";
  import { loadWorkspaceQuota } from "../../lib/quota/client";
  import { recordIdString } from "../../lib/record-id";
  import { getSurreal } from "../../lib/surreal";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import type { createRosterAdminApi, RosterMeeting, RosterPass } from "../../lib/meeting/roster-admin";
  import {
    archiveFields, buildRosterArchiveCsv, createMissingArchiveSheets, defaultRosterWeightField, isRosterArchiveSheet,
    printRosterArchive, readRosterArchive,
    type ArchiveKind, type RosterArchiveConfig, type RosterArchiveSheets, type RosterWorkbookSheet,
  } from "../../lib/meeting/roster-archive";
  import {
    buildRosterBallotsCsv, downloadMeetingFile, isPollClosed, readRosterVotingSource, writeRosterVotingSettings,
    type RosterPollOption, type RosterPollResult,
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

  let defaultThreshold = $state<ResolutionThresholdKind>("ordinary");
  let votingSettings = $state<RosterVotingSettings>({});
  let savedVotingSettings = $state("{}");
  let votingSource = $state.raw<RosterVotingSource>();
  let votingSourceLoading = $state(false);
  let votingSourceError = $state("");
  let votingSourceRequest = 0;
  let restoredSettings = false;
  let offlineForm = $state<{ pollId: string; entries: Partial<EmployeeOfflineBallot> } | null>(null);
  let offlineSaving = $state(false);
  let offlineError = $state("");
  let resolutionDialogOpen = $state(false);
  let resolutionDraft = $state<{ title: string; category: "resolution"; body_markdown: string }>();

  let defaults = $state<RosterArchiveConfig["defaults"]>();
  let attendanceSheet = $state("");
  let voteSheet = $state("");
  let ballotSheet = $state("");
  let weightField = $state("");
  let saved = $state<RosterArchiveSheets>();
  let savedWeightField = $state("");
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

  const rosterSheet = $derived(sheets.find((entry) => String(entry.id) === meeting.sheet_id));
  const rosterWeightField = $derived(savedWeightField || canonicalRosterWeightField(rosterSheet?.column_defs));
  const threshold = $derived(votingSettings.threshold ?? defaultThreshold);
  const voting = $derived(buildRosterMeetingVoting(
    votingSource ?? { rows: [], hasWeightField: !!rosterWeightField },
    passes, polls ?? [], defaultThreshold, votingSettings,
  ));
  const groupedVerdicts: Record<ReorganizationGroupedEvaluation["status"], string> = {
    all_passed: "各组通过", partial_failed: "部分组未通过", all_failed: "全部未通过", basis_insufficient: "待核定分组基准",
  };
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
    || savedWeightField !== weightField,
  );

  function inputBasis(value: number, whole = false) {
    if (!Number.isFinite(value) || value < 0) return undefined;
    return whole ? Math.floor(value) : value;
  }

  function setGroupBasis(key: ReorgVotingGroupKey, field: RosterVotingBasisField, value: number) {
    votingSettings.groups = {
      ...votingSettings.groups,
      [key]: { ...votingSettings.groups?.[key], [field]: inputBasis(value, field === "totalAttendees") },
    };
  }

  function editEmployeeOfflineBallot(pollId: string) {
    offlineError = "";
    offlineForm = {
      pollId,
      entries: { approveCount: 0, approveAmount: 0, nonApproveCount: 0, nonApproveAmount: 0,
        ...votingSettings.employeeOfflineBallots?.[pollId] },
    };
  }

  async function saveEmployeeOfflineBallot(event: SubmitEvent) {
    event.preventDefault();
    const form = offlineForm;
    if (!form || offlineSaving || archiveBusy) return;
    const entry = employeeOfflineBallotSchema.safeParse(form.entries);
    if (!entry.success) {
      offlineError = "请核对职工出席人数、金额和决议文号或说明";
      return;
    }
    offlineSaving = true;
    offlineError = "";
    try {
      const settings = $state.snapshot(votingSettings);
      settings.employeeOfflineBallots = { ...settings.employeeOfflineBallots, [form.pollId]: entry.data };
      await writeRosterVotingSettings(getSurreal(), meeting.id, settings);
      if (!disposed) {
        votingSettings = settings;
        savedVotingSettings = JSON.stringify(settings);
        offlineForm = null;
      }
    } catch {
      offlineError = "未能保存职代会备案，请刷新后重试";
    } finally {
      offlineSaving = false;
    }
  }

  function openResolutionAnnouncement() {
    resolutionDraft = buildResolutionAnnouncementDraft({
      meetingTitle: meeting.title,
      scheduledAt: meeting.scheduled_at,
      totalAttendees: voting.totalAttendees,
      totalUnsecuredWeight: voting.totalUnsecuredWeight,
      polls: [...voting.evaluations.values()],
    });
    resolutionDialogOpen = true;
  }

  async function refreshRosterBasis(table: string | undefined, field: string | undefined, grouped: boolean) {
    const requested = ++votingSourceRequest;
    votingSource = undefined;
    votingSourceError = "";
    votingSourceLoading = !!table;
    if (!table) return;
    try {
      const source = await readRosterVotingSource(getSurreal(), table, field, grouped);
      if (!disposed && requested === votingSourceRequest) votingSource = source;
    } catch {
      if (!disposed && requested === votingSourceRequest) votingSourceError = "无法读取名册表决基数，请刷新重试。";
    } finally {
      if (!disposed && requested === votingSourceRequest) votingSourceLoading = false;
    }
  }

  async function loadProcedure() {
    try {
      const [procedureType] = await getSurreal().query<string>("SELECT VALUE procedure_type FROM bankruptcy_case:current;");
      if (!disposed) defaultThreshold = defaultResolutionThreshold(procedureType);
    } catch { /* 未建主档或无读取权限时沿用一般决议。 */ }
  }

  export async function persistVotingSettings() {
    const settings = $state.snapshot(votingSettings);
    const serialized = JSON.stringify(settings);
    if (serialized === savedVotingSettings) return;
    await writeRosterVotingSettings(getSurreal(), meeting.id, settings);
    if (!disposed) savedVotingSettings = serialized;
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
        ? { attendanceSheet, voteSheet, ballotSheet: ballotSheet || null }
        : undefined;
      savedWeightField = config.weightField ?? canonicalRosterWeightField(rosterSheet?.column_defs) ?? "";
      weightField = savedWeightField;
      if (!restoredSettings) {
        if (JSON.stringify(votingSettings) === savedVotingSettings) {
          votingSettings = config.votingSettings ?? {};
          savedVotingSettings = JSON.stringify(votingSettings);
        }
        restoredSettings = true;
      }
      archiveReady = true;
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

  async function persistArchiveConfig(input: RosterArchiveSheets & { weightField?: string }, notice: string) {
    await api.saveArchiveConfig(meeting.id, input);
    if (disposed) return;
    attendanceSheet = input.attendanceSheet;
    voteSheet = input.voteSheet;
    ballotSheet = input.ballotSheet ?? "";
    saved = input;
    savedWeightField = input.weightField ?? canonicalRosterWeightField(rosterSheet?.column_defs) ?? "";
    weightField = savedWeightField;
    archiveNeedsBindPrompt = false;
    archiveNotice = notice;
  }

  function saveConfig(event: SubmitEvent) {
    event.preventDefault();
    if (!archiveReady || !targetsAvailable) return;
    void runArchive(() => persistArchiveConfig({
      attendanceSheet,
      voteSheet,
      ballotSheet: ballotSheet || null,
      weightField: weightField || undefined,
    }, "归档配置已保存。"));
  }

  async function performArchiveWrite() {
    await persistVotingSettings();
    const written = await api.archive(meeting.id);
    if (!disposed) {
      saved = {
        attendanceSheet: written.attendanceSheet,
        voteSheet: written.voteSheet,
        ballotSheet: written.ballotSheet ?? saved?.ballotSheet ?? null,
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
        weightField: weightField || defaultRosterWeightField(weightColumns, defaults?.weightField),
      };
      await persistArchiveConfig(input, created.createdCount > 0
        ? `已创建 ${created.createdCount} 张并绑定三张归档多维表（《会议签到归档》《会议表决统计》《会议逐票明细》）。`
        : "已复用工作簿内现有三张归档多维表并完成绑定。");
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
    void refreshRosterBasis(rosterSheet?.table_name, rosterWeightField, threshold === "reorganization_grouped");
  });

  onMount(() => {
    if (!onrefresh && providedPolls === undefined) {
      poller = createAdaptivePoller({ refresh: refreshPolls, getIntervalMs: () => meeting.status === "open" ? 4_000 : null });
      poller.nudge();
    }
    void loadConfig();
    void loadProcedure();
    return () => { disposed = true; poller?.destroy(); };
  });
</script>

<section class="ui-native records" aria-label="表决与会议归档">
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
        <button class="primary" disabled={creating}>发起表决</button>
      </div>
    </form>
    {#if createError}<p role="alert">{createError}</p>{/if}
  {/if}

  <div class="voting-panel">
    <div class="actions">
      {#if threshold === "reorganization_grouped"}
        <strong>破产重整计划分组表决实时计票台（《企业破产法》第 82、84 条）</strong>
      {:else}
        <strong>法定表决实时计票</strong>
      {/if}
      <label>表决门槛
        <select value={threshold} onchange={(event) => { votingSettings.threshold = event.currentTarget.value as ResolutionThresholdKind; }}>
          {#each RESOLUTION_THRESHOLD_KINDS as kind (kind)}
            <option value={kind}>{RESOLUTION_THRESHOLD_LABELS[kind]}</option>
          {/each}
        </select>
      </label>
    </div>
    {#if threshold === "reorganization_grouped"}
      <p class="hint">同一参会人的最终选票按名册份额计入其所属各组。职工组取名册与非草稿职工债权台账两者中较高的合计额，可按核定结果调整。出资人组按出资额判定，人数仅供参考。</p>
      <details>
        <summary>调整各组出席人数和金额基数</summary>
        <div class="ballot-table">
          <table aria-label="各组计票基数">
            <thead><tr><th scope="col">表决组</th><th scope="col">出席人数</th><th scope="col">总金额</th></tr></thead>
            <tbody>
              {#each REORG_VOTING_GROUP_KEYS as key (key)}
                {@const label = REORG_VOTING_GROUP_LABELS[key]}
                {@const basis = voting.defaultGroups[key]}
                <tr>
                  <th scope="row">{label}</th>
                  <td><input type="number" min="0" step="1" aria-label={`${label}出席人数`}
                    value={votingSettings.groups?.[key]?.totalAttendees} placeholder={String(basis?.totalAttendees ?? 0)}
                    oninput={(event) => setGroupBasis(key, "totalAttendees", event.currentTarget.valueAsNumber)} /></td>
                  <td><input type="number" min="0" step="0.0001" aria-label={`${label}总金额`}
                    value={votingSettings.groups?.[key]?.totalAmount} placeholder={String(basis?.totalAmount ?? 0)}
                    oninput={(event) => setGroupBasis(key, "totalAmount", event.currentTarget.valueAsNumber)} /></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </details>
    {:else}
      <div class="actions">
        <label>出席有表决权总人数
          <input type="number" min="0" step="1" value={votingSettings.totalAttendees}
            placeholder={String(voting.defaultUnsecured.totalAttendees)}
            oninput={(event) => { votingSettings.totalAttendees = inputBasis(event.currentTarget.valueAsNumber, true); }} />
        </label>
        <label>无财产担保债权总额
          <input type="number" min="0" step="0.0001" value={votingSettings.totalUnsecuredWeight}
            placeholder={String(voting.defaultUnsecured.totalUnsecuredWeight)}
            oninput={(event) => { votingSettings.totalUnsecuredWeight = inputBasis(event.currentTarget.valueAsNumber); }} />
        </label>
      </div>
      <p class="hint">
        {#if rosterWeightField}
          默认以已核验且获准参会或已投票的名册主体统计出席人数。人数与债权总额均只计入「{rosterWeightField}」大于 0 的主体。
        {:else}
          名册未配置权重列，沿用每人一票或原选票权重。可手动核定债权总额。
        {/if}
      </p>
    {/if}
    {#if votingSourceLoading}<p role="status">正在读取名册表决基数…</p>{/if}
    {#if votingSourceError}<p role="alert">{votingSourceError}</p>{/if}
    <div class="actions">
      <button type="button" disabled={votingSourceLoading || !rosterSheet?.table_name}
        onclick={() => void refreshRosterBasis(rosterSheet?.table_name, rosterWeightField, threshold === "reorganization_grouped")}>
        刷新名册基数
      </button>
      <button type="button" disabled={archiveBusy || JSON.stringify(votingSettings) === savedVotingSettings}
        onclick={() => void runArchive(async () => { await persistVotingSettings(); archiveNotice = "计票设置已保存。"; })}>
        保存计票设置
      </button>
      <button type="button" disabled={polls === undefined || votingSourceLoading} onclick={openResolutionAnnouncement}>
        一键生成会议决议公告
      </button>
    </div>
  </div>

  {#if !polls && !pollsError}<p role="status">正在加载表决结果…</p>{/if}
  {#if pollsError}<p role="alert">{pollsError}</p>{/if}
  {#each polls ?? [] as poll (poll.id)}
    {@const assessment = voting.evaluations.get(poll.id)!}
    {@const grouped = assessment.threshold === "reorganization_grouped" ? assessment.reorganizationGroups : undefined}
    {@const evaluation = assessment.threshold === "reorganization_grouped" ? undefined : assessment.evaluation}
    {@const pending = votingSourceLoading || grouped?.status === "basis_insufficient" || evaluation?.basisInsufficient}
    {@const passed = grouped ? grouped.status === "all_passed" : evaluation?.passed}
    <article>
      <div class="actions">
        <h4>{poll.title}</h4>
        <span
          class="badge"
          class:badge-pass={!pending && passed}
          class:badge-fail={!pending && !passed}
          class:badge-pending={pending}
        >
          {#if votingSourceLoading}
            正在计算
          {:else if grouped}
            {groupedVerdicts[grouped.status]}
          {:else if pending}
            待核定基准
          {:else if passed}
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
          <select value={assessment.approveKey} onchange={(event) => {
            votingSettings.approveKeys = { ...votingSettings.approveKeys, [poll.id]: event.currentTarget.value };
          }}>
            {#each poll.results as result (result.key)}
              <option value={result.key}>{result.label}</option>
            {/each}
          </select>
        </label>
        {#if !votingSourceLoading}<span class="hint">{grouped?.summaryText ?? evaluation?.summaryText}</span>{/if}
      </div>
      {#if assessment.threshold === "reorganization_grouped"}
        {@const offline = assessment.employeeOfflineBallot}
        <section class="offline-ballot" aria-label="线下职工代表大会表决备案">
          <h5>职工债权组 · 线下职代会表决</h5>
          {#if offline}
            <p>同意 {offline.approveCount} 人 · ¥{formatVotingAmount(offline.approveAmount)}，
              反对或未同意 {offline.nonApproveCount} 人 · ¥{formatVotingAmount(offline.nonApproveAmount)}</p>
            <p>决议文号或说明 · {offline.reference}</p>
          {/if}
          {#if offlineForm?.pollId === poll.id}
            <p class="hint">填写仅在线下出席的职工表决结果。债权额以全组核定总额为基数，赞成人数须过半，赞成债权额须达到三分之二。</p>
            <form class="offline-ballot" onsubmit={saveEmployeeOfflineBallot}>
              <div class="actions">
                <label>同意人数<input required type="number" min="0" step="1" bind:value={offlineForm.entries.approveCount} /></label>
                <label>同意金额（元）<input required type="number" min="0" step="0.01" bind:value={offlineForm.entries.approveAmount} /></label>
                <label>反对或未同意人数<input required type="number" min="0" step="1" bind:value={offlineForm.entries.nonApproveCount} /></label>
                <label>反对或未同意金额（元）<input required type="number" min="0" step="0.01" bind:value={offlineForm.entries.nonApproveAmount} /></label>
              </div>
              <label>职代会决议文号或说明<input required maxlength="1000" bind:value={offlineForm.entries.reference} /></label>
              {#if offlineError}<p class="error" role="alert">{offlineError}</p>{/if}
              <div class="actions">
                <button type="submit" disabled={offlineSaving || archiveBusy}>保存职代会表决备案</button>
                <button type="button" disabled={offlineSaving} onclick={() => { offlineForm = null; }}>取消</button>
              </div>
            </form>
          {:else}
            <button type="button" disabled={offlineSaving || archiveBusy} onclick={() => editEmployeeOfflineBallot(poll.id)}>
              {offline ? "编辑职代会备案" : "登记职代会表决"}
            </button>
          {/if}
        </section>
      {/if}
      <details><summary>议题版本</summary><code>{poll.version}</code></details>
      {#if grouped?.groups.length}
        <div class="ballot-table">
          <table aria-label={`${poll.title}分组表决结果`}>
            <thead><tr>
              <th scope="col">表决组</th><th scope="col">出席 / 总人数</th><th scope="col">赞成人数（比例）</th>
              <th scope="col">赞成金额 / 组总额（比例）</th><th scope="col">本组判定</th>
            </tr></thead>
            <tbody>
              {#each grouped.groups as group (group.key)}
                <tr>
                  <th scope="row">{REORG_VOTING_GROUP_LABELS[group.key]}</th>
                  <td>{group.totalAttendees} / {group.totalMembers ?? "—"}</td>
                  <td>{group.approveCount}（{group.countPercentText}）</td>
                  <td>{formatVotingAmount(group.approveAmount)} / {formatVotingAmount(group.totalAmount)}（{group.amountPercentText}）</td>
                  <td>{REORG_GROUP_RESULT_LABELS[group.status]}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else if evaluation}
        <table aria-label={`${poll.title}表决结果`}>
          <thead><tr><th scope="col">选项</th><th scope="col">有效人数</th><th scope="col">权重合计</th></tr></thead>
          <tbody>
            {#each assessment.results as result (result.key)}
              <tr><th scope="row">{result.label}</th><td>{result.count}</td><td>{formatVotingAmount(result.weight)}</td></tr>
            {/each}
          </tbody>
        </table>
      {/if}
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
      <button class="primary" disabled={archiveBusy || !dirty || !targetsAvailable}>保存归档配置</button>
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
  .offline-ballot { display: grid; gap: 8px; margin-block: 8px; }
  section, article, form, label { display: grid; gap: 0.5rem; }
  section, article, .voting-panel { padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .records { gap: 0.85rem; padding: 1.25rem; box-shadow: var(--shadow-xs); }
  .records > :global(*) { min-width: 0; }
  article { border-radius: var(--radius-control); background: var(--surface); }
  .voting-panel { display: grid; gap: 0.5rem; border-radius: var(--radius-control); background: var(--surface); }
  .voting-panel select { max-width: 100%; }
  .voting-panel td input { width: 8rem; }
  .actions { display: flex; flex-wrap: wrap; align-items: end; gap: 0.5rem; }
  .actions label:has(input[type="checkbox"]) { display: flex; align-items: center; }
  .hint { margin: 0; color: var(--text-3); font-size: var(--fs-sm); }
  .badge { width: fit-content; padding: 0.1rem 0.55rem; border: 1px solid transparent; border-radius: var(--radius-pill); font-size: var(--fs-xs); font-weight: 600; }
  .badge-pass { border-color: color-mix(in srgb, var(--success) 25%, transparent); background: var(--success-bg); color: var(--success); }
  .badge-fail { border-color: color-mix(in srgb, var(--error) 25%, transparent); background: var(--error-bg); color: var(--error); }
  .badge-pending { border-color: color-mix(in srgb, var(--warning) 25%, transparent); background: var(--warning-bg); color: var(--warning); }
  th, td { padding: 0.4rem 0.6rem; text-align: start; }
  .ballot-table { overflow-x: auto; }
  .ballot-note { white-space: pre-wrap; overflow-wrap: anywhere; min-width: 10rem; }
  code { overflow-wrap: anywhere; }
  .records :global(button) { justify-self: start; }
</style>
