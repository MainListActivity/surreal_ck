<script lang="ts">
  import { withBeijingZone } from "../../lib/beijing-time-display";
  import { ballotChoiceText, meetingCatalog, tallyText } from "../../lib/i18n/meeting";
  import { onMount } from "svelte";
  import { createMeetingLeaveGuard, refreshBusyAttribute } from "../../lib/meeting/meeting-refresh-guard";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import { isEntityWorkbookTable } from "@surreal-ck/shared/workbook-system-specs";
  import {
    canonicalRosterWeightField, defaultResolutionThreshold, employeeOfflineBallotSchema, rosterVotingSettingsSchema,
    type RosterVotingBasisField, type RosterVotingSettings, type RosterVotingSource,
  } from "@surreal-ck/shared/roster-meeting-voting";
  import { buildArchivedMeetingTally, buildRosterMeetingTally, type ArchivedEvaluation, type ArchivedTallyBasis, type FrozenVotingBasis, type TallyNotice, type TallyWeight } from "@surreal-ck/shared/roster-meeting-tally";
  import {
    buildResolutionAnnouncementDraft, formatVotingAmount, formatVotingBasisList,
    POLL_MATTER_TYPES, REORG_VOTING_GROUP_KEYS, RESOLUTION_THRESHOLD_KINDS,
    type EmployeeOfflineBallot, type PollMatterType, type ReorganizationGroupedEvaluation, type ReorgVotingGroupKey, type ResolutionThresholdKind,
  } from "@surreal-ck/shared/roster-polls";
  import RosterResultCorrection from "./RosterResultCorrection.svelte";
  import CreditorAnnouncementsDialog from "../../components/CreditorAnnouncementsDialog.svelte";
  import { getSurreal } from "../../lib/surreal";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import type { createRosterAdminApi, RosterMeeting } from "../../lib/meeting/roster-admin";
  import {
    archivedEvaluations, archivedTallyNotices, archiveFields, buildRosterArchiveCsv, defaultRosterWeightField, isRosterArchiveSheet, localizeRosterArchive,
    printRosterArchive, readRosterArchive, tallyNoticeLabel,
    type ArchiveKind, type RosterArchiveConfig, type RosterArchiveSheets, type RosterWorkbookSheet,
  } from "../../lib/meeting/roster-archive";
  import {
    buildRosterBallotsCsv, downloadMeetingFile, isPollClosed, readRosterVotingSource, writeRosterVotingSettings,
    type RosterPollOption, type RosterPollResult,
  } from "../../lib/meeting/roster-polls";

  const copy = $derived($meetingCatalog.messages.rosterMeetingRecords);
  const votingCopy = $derived($meetingCatalog.messages.voting);
  const basisCopy = $derived($meetingCatalog.messages.votingBasisList);
  const votingDetails = $derived($meetingCatalog.messages.votingDetails);
  const noticeCopy = $derived($meetingCatalog.messages.tallyNotice);
  const exportCopy = $derived($meetingCatalog.messages.rosterExports);

  let { api, slug, meeting, sheets, polls: providedPolls, pollsError: providedError, onrefresh, onSheetsCreated }: {
    api: ReturnType<typeof createRosterAdminApi>;
    slug: string;
    meeting: RosterMeeting;
    sheets: RosterWorkbookSheet[];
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
  let matterType = $state<PollMatterType>("other");
  let deadline = $state("");
  let allowChange = $state(false);
  let options = $state<RosterPollOption[]>([{ key: "option_1", label: "" }, { key: "option_2", label: "" }]);
  let nextOption = 3;

  let defaultThreshold = $state<ResolutionThresholdKind>("ordinary");
  let votingSettings = $state<RosterVotingSettings>({});
  let savedVotingSettings = $state("{}");
  let votingSource = $state.raw<RosterVotingSource>();
  let frozenBases = $state.raw<FrozenVotingBasis[]>([]);
  /** 首次归档采用的依据。旧归档没有依据，改读归档表保存的判定结果。 */
  let archivedBasis = $state.raw<ArchivedTallyBasis>();
  let archivedResults = $state.raw<Map<string, ArchivedEvaluation>>();
  let archivedReadFailed = $state(false);
  /** 归档后以归档保存的说明为准；旧归档没有说明，不补加。 */
  let archivedNotices = $state.raw<Map<string, TallyNotice>>();
  /** 差异可达上万行，展开后才渲染。 */
  const openedNotices = $state<Record<string, boolean>>({});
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
  const archived = $derived(archivedNotices !== undefined);
  const shownSettings = $derived(archivedBasis?.settings ?? votingSettings);
  const threshold = $derived(shownSettings.threshold ?? archivedBasis?.threshold ?? defaultThreshold);
  const voting = $derived(archivedBasis && votingSource ? buildArchivedMeetingTally(archivedBasis, frozenBases, polls ?? []) : buildRosterMeetingTally(
    votingSource ?? { rows: [], hasWeightField: !!rosterWeightField }, votingSource ? frozenBases : [],
    polls ?? [], defaultThreshold, votingSettings,
  ));
  const evaluations = $derived(archived && !archivedBasis && archivedResults?.size
    ? new Map([...voting.evaluations, ...archivedResults]) : voting.evaluations);
  const archivedHint = $derived(!archived || votingSourceLoading ? undefined
    : archivedBasis?.correction ? copy.archiveCorrected(archivedBasis.correction.version, withBeijingZone(formatBeijingTime(archivedBasis.correction.correctedAt)))
    : archivedBasis ? copy.archiveFixed
    : archivedReadFailed ? copy.archiveFixedUnavailable
    : !archivedResults ? copy.archiveFixedLoading
    : (polls ?? []).every(({ id }) => archivedResults?.has(id)) ? copy.archiveFixed : copy.archiveFixedNoDetail);
  const groupedVerdicts: Record<ReorganizationGroupedEvaluation["status"], string> = $derived({
    all_passed: copy.allGroupsPassed, partial_failed: copy.someGroupsFailed, all_failed: copy.allGroupsFailed, basis_insufficient: copy.groupBasisPending,
  });
  const weightColumns = $derived(
    rosterSheet?.column_defs?.filter(({ field_type }) => field_type === "number" || field_type === "decimal") ?? [],
  );
  const attendanceSheets = $derived(archiveChoices("attendance", saved?.attendanceSheet));
  const voteSheets = $derived(archiveChoices("vote", saved?.voteSheet));
  const ballotSheets = $derived(archiveChoices("ballot", saved?.ballotSheet));

  function archiveChoices(kind: ArchiveKind, current?: string | null) {
    return sheets.filter((entry) =>
      (String(entry.id) === current || isEntityWorkbookTable(entry.table_name)) && isRosterArchiveSheet(entry, kind));
  }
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

  // 归档设置、表决统计口径或线下表决补录有未保存的修改，或正在保存：关闭或刷新页面前提醒。
  const leaveGuard = createMeetingLeaveGuard(typeof window === "undefined" ? undefined : window);
  let correcting = $state(false);
  const recordsUnsaved = $derived(dirty || correcting || JSON.stringify(votingSettings) !== savedVotingSettings || offlineForm !== null);
  $effect(() => { leaveGuard.set(recordsUnsaved || archiveBusy || offlineSaving); });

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
      offlineError = copy.offlineValidation;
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
      offlineError = copy.offlineSaveFailed;
    } finally {
      offlineSaving = false;
    }
  }

  function openResolutionAnnouncement() {
    const noted = [...evaluations].map(([id, evaluation]) => {
      const notice = archivedNotices ? archivedNotices.get(id) : voting.notices.get(id);
      return notice ? { ...evaluation, tallyNotice: tallyNoticeLabel(notice, noticeCopy) } : evaluation;
    });
    // 旧归档只有各议题的判定结果，汇总数字取自其中，不混入当前名册。
    const kept = archived && !archivedBasis && archivedResults?.size
      ? [...archivedResults.values()].flatMap((entry) => entry.threshold === "reorganization_grouped" ? [] : [entry.evaluation])[0] : undefined;
    resolutionDraft = buildResolutionAnnouncementDraft(kept ? {
      meetingTitle: meeting.title,
      scheduledAt: meeting.scheduled_at,
      totalAttendees: kept.totalAttendees,
      totalUnsecuredWeight: kept.totalUnsecuredWeight,
      eligibleTotalCount: kept.eligibleTotalCount,
      absentCount: kept.absentCount,
      weightBasis: kept.weightBasis,
      polls: noted,
    } : {
      meetingTitle: meeting.title,
      scheduledAt: meeting.scheduled_at,
      totalAttendees: voting.totalAttendees,
      totalUnsecuredWeight: voting.totalUnsecuredWeight,
      eligibleTotalCount: voting.eligibleTotalCount,
      absentCount: voting.absentEligibleCount,
      attendedUnsecuredWeight: voting.attendedUnsecuredWeight,
      absentUnsecuredWeight: voting.absentUnsecuredWeight,
      securedOnlyCount: voting.securedOnlyCount,
      unapprovedCount: voting.unapprovedCount,
      weightBasis: voting.weightBasis,
      polls: noted,
    }, $meetingCatalog.messages);
    resolutionDialogOpen = true;
  }

  async function refreshRosterBasis(table: string | undefined, field: string | undefined, grouped: boolean) {
    const requested = ++votingSourceRequest;
    votingSource = undefined;
    votingSourceError = "";
    votingSourceLoading = !!table;
    if (!table) return;
    try {
      const basis = await api.votingBasis(meeting.id);
      const source = basis.archived ? { rows: [], hasWeightField: basis.archived.hasWeightField }
        : await readRosterVotingSource(getSurreal(), table, field, grouped, meeting.check_field, meeting.display_field);
      if (!disposed && requested === votingSourceRequest) {
        frozenBases = basis.frozen ?? [];
        archivedBasis = basis.archived;
        votingSource = source;
      }
    } catch {
      if (!disposed && requested === votingSourceRequest) votingSourceError = copy.votingBasisFailed;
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
    if (archived) return;
    const settings = $state.snapshot(votingSettings);
    const serialized = JSON.stringify(settings);
    if (serialized === savedVotingSettings) return;
    await writeRosterVotingSettings(getSurreal(), meeting.id, settings);
    if (!disposed) savedVotingSettings = serialized;
  }

  function weightText(value: TallyWeight | undefined) {
    if (!value) return noticeCopy.absent;
    if (value.groups) {
      const shares = REORG_VOTING_GROUP_KEYS.flatMap((key) => value.groups?.[key] ? [`${votingCopy.groups[key]} ${formatVotingAmount(value.groups[key])}`] : []);
      return shares.join($meetingCatalog.messages.resolutionNotice.listSeparator) || "0";
    }
    return value.securedOnly ? noticeCopy.securedOnly : formatVotingAmount(value.weight);
  }

  /** 到期前已指定的同意选项属于计票规则，不能事后更换。 */
  function approveKeyFrozen(pollId: string) {
    return voting.frozenPolls.has(pollId) && frozenBases.some(({ pollIds, votingSettings: settings }) => {
      const parsed = rosterVotingSettingsSchema.safeParse(settings).data;
      return pollIds.includes(pollId) && parsed?.approveKeys?.[pollId] !== undefined;
    });
  }

  async function loadArchivedNotices(voteTable: string) {
    archivedReadFailed = false;
    try {
      const { rows } = await readRosterArchive(getSurreal(), meeting.id, voteTable, "vote");
      if (disposed) return;
      archivedNotices = new Map([...archivedTallyNotices(rows)].map(([id, { notice }]) => [id, notice]));
      archivedResults = archivedEvaluations(rows);
    } catch { if (!disposed) archivedReadFailed = true; }
  }

  function errorText(cause: unknown, fallback: string) {
    return $meetingCatalog.language === "zh" && cause instanceof Error ? cause.message : fallback;
  }

  async function refreshPolls() {
    if (creating || disposed) return;
    const requested = revision;
    try {
      const next = await api.polls(meeting.id);
      if (!disposed && requested === revision) { localPolls = next; localError = ""; }
    } catch (cause) {
      if (!disposed && requested === revision) {
        localError = errorText(cause, copy.loadPollsFailed);
        if (isTerminalPollingError(cause)) localPolls = undefined;
      }
      throw cause;
    }
  }

  function applyAgenda(value: string) {
    const item = value ? defaults?.agenda?.[Number(value)] : undefined;
    if (!item) return;
    title = item.title;
    matterType = item.matterType ?? "other";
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
    if (isPollClosed(deadlineAt, Date.now())) { createError = copy.deadlineInvalid; return; }
    const trimmed = options.map(({ key, label }) => ({ key, label: label.trim() }));
    if (!title.trim() || trimmed.length < 2 || trimmed.some(({ label }) => !label)
        || new Set(trimmed.map(({ label }) => label)).size !== trimmed.length) {
      createError = copy.pollInvalid;
      return;
    }
    creating = true;
    createError = "";
    revision++;
    try {
      await api.createPoll(meeting.id, { title: title.trim(), deadline: new Date(deadlineAt).toISOString(), options: trimmed, allowChange, matterType });
      title = deadline = agendaIndex = "";
      matterType = "other";
      allowChange = false;
      options = [{ key: "option_1", label: "" }, { key: "option_2", label: "" }];
      nextOption = 3;
    } catch (cause) { createError = errorText(cause, copy.createPollFailed); }
    finally {
      creating = false;
      if (!disposed) {
        if (onrefresh) onrefresh();
        else poller?.nudge();
      }
    }
  }

  function exportBallots(poll: RosterPollResult) {
    const assessment = evaluations.get(poll.id);
    const ballotAnnotations = assessment && assessment.threshold !== "reorganization_grouped"
      ? assessment.ballotAnnotations
      : undefined;
    const csv = new Blob([
      buildRosterBallotsCsv(poll.ballots, exportCopy, ballotAnnotations),
    ], { type: "text/csv;charset=utf-8" });
    downloadMeetingFile(csv, copy.ballotFilename(poll.title));
  }

  async function loadConfig() {
    archiveLoading = true;
    archiveError = "";
    archiveReady = false;
    try {
      const config = await api.archiveConfig(meeting.id);
      if (disposed) return;
      defaults = config.defaults;
      archivedNotices = config.archived ? new Map() : undefined;
      if (config.archived && config.voteSheet) void loadArchivedNotices(config.voteSheet);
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
    } catch (cause) { archiveError = errorText(cause, copy.archiveLoadFailed); }
    finally { archiveLoading = false; }
  }

  async function runArchive(action: () => Promise<void>) {
    if (archiveBusy) return;
    archiveBusy = true;
    archiveError = archiveNotice = "";
    archiveCanRetry = false;
    try { await action(); }
    catch (cause) { archiveError = errorText(cause, copy.archiveActionFailed); }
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
    }, copy.archiveSettingsSaved));
  }

  async function performArchiveWrite() {
    const again = archived;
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
      // 会议进行中生成的是阶段归档，结束后还会再归档，此时不锁定设置。
      if (meeting.status === "closed") {
        archivedNotices ??= new Map();
        void loadArchivedNotices(written.voteSheet);
        void refreshRosterBasis(rosterSheet?.table_name, rosterWeightField, threshold === "reorganization_grouped");
      }
      archiveNotice = again ? copy.archiveRegenerated : written.ballotSheet
        ? copy.allArchivesSaved
        : copy.archiveSaved;
    }
  }

  /** 更正后或发现他人已更正时，重新读取依据与归档。 */
  function reloadResult() {
    if (saved) void loadArchivedNotices(saved.voteSheet);
    void refreshRosterBasis(rosterSheet?.table_name, rosterWeightField, threshold === "reorganization_grouped");
  }

  function generateArchive() {
    if (!saved || dirty) return;
    void runArchive(performArchiveWrite);
  }

  function oneClickCreateAndBind() {
    if (archiveBusy) return;
    if (!rosterSheet?.workbook || !rosterSheet?.id) {
      archiveError = copy.workbookUnknown;
      return;
    }
    void runArchive(async () => {
      const selectedWeight = weightField || defaultRosterWeightField(weightColumns, defaults?.weightField);
      const created = await api.provisionArchive(meeting.id, selectedWeight, $meetingCatalog.language);
      await onSheetsCreated?.();
      if (disposed) return;
      attendanceSheet = created.attendanceSheet ?? "";
      voteSheet = created.voteSheet ?? "";
      ballotSheet = created.ballotSheet ?? "";
      saved = attendanceSheet && voteSheet ? { attendanceSheet, voteSheet, ballotSheet: ballotSheet || null } : undefined;
      savedWeightField = created.weightField ?? "";
      weightField = savedWeightField;
      archiveNeedsBindPrompt = false;
      archiveNotice = created.createdCount > 0
        ? copy.archiveTablesCreated(created.createdCount)
        : copy.archiveTablesReused;
    });
  }

  /** 收尾完成由服务端确认。这里只刷新归档配置，不发起第二次写入。 */
  export async function refreshArchiveAfterSettlement(): Promise<void> {
    await loadConfig();
    void refreshRosterBasis(rosterSheet?.table_name, rosterWeightField, threshold === "reorganization_grouped");
    if (!disposed && saved && !dirty) {
      archiveError = "";
      archiveCanRetry = false;
      archiveNotice = "";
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
    if (format === "pdf" && !printable) { archiveError = copy.popupBlocked; return; }
    if (printable) {
      printable.opener = null;
      printable.document.body.textContent = copy.readingArchive;
    }
    void runArchive(async () => {
      try {
        const archive = await readRosterArchive(getSurreal(), meeting.id, sheet, kind);
        if (disposed) { printable?.close(); return; }
        const language = $meetingCatalog.language;
        const table = localizeRosterArchive(archive, kind, language, $meetingCatalog.messages);
        if (printable) printRosterArchive(printable, meeting.title, table, language);
        else downloadMeetingFile(new Blob([buildRosterArchiveCsv(table)], { type: "text/csv;charset=utf-8" }),
          `${meeting.title}-${table.label}.csv`);
        if (!table.rows.length) archiveNotice = copy.noArchiveRows;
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
    return () => { disposed = true; poller?.destroy(); leaveGuard.dispose(); };
  });
</script>

<section class="ui-native records" aria-label={copy.votingAndArchive}
  data-refresh-busy={refreshBusyAttribute(archiveBusy || offlineSaving)} data-unsaved={recordsUnsaved ? "true" : undefined}>
  <h3>{copy.voting}</h3>
  {#if meeting.status === "open"}
    <form onsubmit={createPoll}>
      {#if defaults?.agenda?.length}
        <label>{copy.presetAgenda}
          <select bind:value={agendaIndex} onchange={(event) => applyAgenda(event.currentTarget.value)} disabled={creating}>
            <option value="">{copy.customItem}</option>
            {#each defaults.agenda as item, index}<option value={String(index)}>{item.title}</option>{/each}
          </select>
        </label>
      {/if}
      <label>{copy.pollItem} <input required bind:value={title} disabled={creating} /></label>
      <label>{copy.matterType}
        <select bind:value={matterType} disabled={creating}>
          {#each POLL_MATTER_TYPES as kind (kind)}
            <option value={kind}>{copy.matterTypeOptions[kind]}</option>
          {/each}
        </select>
      </label>
      <label>{copy.deadline}<input type="datetime-local" required bind:value={deadline} disabled={creating} /></label>
      {#each options as option, index (option.key)}
        <div class="actions">
          <label>{copy.option} {index + 1} <input required bind:value={option.label} disabled={creating} /></label>
          <button type="button" disabled={creating || options.length <= 2}
            onclick={() => { options = options.filter(({ key }) => key !== option.key); }}>{copy.removeOption} {index + 1}</button>
        </div>
      {/each}
      <div class="actions">
        <button type="button" disabled={creating} onclick={addOption}>{copy.addOption}</button>
        <label><input type="checkbox" bind:checked={allowChange} disabled={creating} /> {copy.allowRevote}</label>
        <button class="primary" disabled={creating}>{copy.startVoting}</button>
      </div>
    </form>
    {#if createError}<p role="alert">{createError}</p>{/if}
  {/if}

  <div class="voting-panel">
    <div class="actions">
      {#if threshold === "reorganization_grouped"}
        <strong>{copy.reorganizationVoting}</strong>
      {:else}
        <strong>{copy.legalTally}</strong>
      {/if}
      <label>{copy.votingThreshold}
        <select value={threshold} disabled={archived} onchange={(event) => { votingSettings.threshold = event.currentTarget.value as ResolutionThresholdKind; }}>
          {#each RESOLUTION_THRESHOLD_KINDS as kind (kind)}
            <option value={kind}>{votingCopy.thresholds[kind]}</option>
          {/each}
        </select>
      </label>
    </div>
    {#if threshold === "reorganization_grouped"}
      <p class="hint">{copy.tallyExplanation}</p>
      <details>
        <summary>{copy.adjustBasis}</summary>
        <div class="ballot-table">
          <table aria-label={copy.groupBasis}>
            <thead><tr><th scope="col">{copy.votingGroup}</th><th scope="col">{copy.attendance}</th><th scope="col">{copy.totalAmount}</th></tr></thead>
            <tbody>
              {#each REORG_VOTING_GROUP_KEYS as key (key)}
                {@const label = votingCopy.groups[key]}
                {@const basis = voting.defaultGroups[key]}
                <tr>
                  <th scope="row">{label}</th>
                  <td><input type="number" min="0" step="1" aria-label={copy.groupAttendance(label)} disabled={archived}
                    value={shownSettings.groups?.[key]?.totalAttendees} placeholder={String(basis?.totalAttendees ?? 0)}
                    oninput={(event) => setGroupBasis(key, "totalAttendees", event.currentTarget.valueAsNumber)} /></td>
                  <td><input type="number" min="0" step="0.0001" aria-label={copy.groupTotal(label)} disabled={archived}
                    value={shownSettings.groups?.[key]?.totalAmount} placeholder={String(basis?.totalAmount ?? 0)}
                    oninput={(event) => setGroupBasis(key, "totalAmount", event.currentTarget.valueAsNumber)} /></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </details>
    {:else}
      <div class="actions">
        <label>{copy.attendanceWithRights}
          <input type="number" min="0" step="1" disabled={archived} value={shownSettings.totalAttendees}
            placeholder={String(voting.defaultUnsecured.totalAttendees)}
            oninput={(event) => { votingSettings.totalAttendees = inputBasis(event.currentTarget.valueAsNumber, true); }} />
        </label>
        <label>{copy.unsecuredTotal}
          <input type="number" min="0" step="0.0001" disabled={archived} value={shownSettings.totalUnsecuredWeight}
            placeholder={String(voting.defaultUnsecured.totalUnsecuredWeight)}
            oninput={(event) => { votingSettings.totalUnsecuredWeight = inputBasis(event.currentTarget.valueAsNumber); }} />
        </label>
      </div>
      <p class="hint">
        <strong>{copy.weightBasisLabel}</strong>{$meetingCatalog.language === "zh" ? voting.weightBasisLabel : votingDetails.weightBases[voting.weightBasis]}
        {#if voting.weightBasis === "roster_column" && rosterWeightField}
          （{copy.rosterWeightBasis(rosterWeightField)}）
        {:else if voting.weightBasis === "unapproved_statutory"}
          —— {copy.unweightedAttendance}
        {/if}
      </p>
      <p class="hint">{copy.absentAbstainRule}</p>
    {/if}
    <p class="hint">{copy.attendanceRule}</p>
    {#if archivedHint}<p class="hint" role="note">{archivedHint}</p>{/if}
    {#if voting.frozenPolls.size && !archived}<p class="hint">{noticeCopy.frozenSettings}</p>{/if}
    {#if votingSourceLoading}<p role="status">{copy.loadingBasis}</p>{/if}
    {#if votingSourceError}<p role="alert">{votingSourceError}</p>{/if}
    <div class="actions">
      <button type="button" disabled={votingSourceLoading || !rosterSheet?.table_name}
        onclick={() => void refreshRosterBasis(rosterSheet?.table_name, rosterWeightField, threshold === "reorganization_grouped")}>
        {copy.refreshBasis}
      </button>
      <button type="button" disabled={archived || archiveBusy || JSON.stringify(votingSettings) === savedVotingSettings}
        onclick={() => void runArchive(async () => { await persistVotingSettings(); archiveNotice = copy.settingsSaved; })}>
        {copy.saveSettings}
      </button>
      <button type="button" disabled={polls === undefined || votingSourceLoading || (archived && !archivedBasis && !archivedResults)} onclick={openResolutionAnnouncement}>
        {copy.generateNotice}
      </button>
    </div>
  </div>

  {#if !polls && !pollsError}<p role="status">{copy.loadingResults}</p>{/if}
  {#if pollsError}<p role="alert">{pollsError}</p>{/if}
  {#each polls ?? [] as poll (poll.id)}
    {@const assessment = evaluations.get(poll.id)!}
    {@const grouped = assessment.threshold === "reorganization_grouped" ? assessment.reorganizationGroups : undefined}
    {@const evaluation = assessment.threshold === "reorganization_grouped" ? undefined : assessment.evaluation}
    {@const pending = votingSourceLoading || grouped?.status === "basis_insufficient" || evaluation?.basisInsufficient}
    {@const passed = grouped ? grouped.status === "all_passed" : evaluation?.passed}
    {@const notice = votingSourceLoading ? undefined : archivedNotices ? archivedNotices.get(poll.id) : voting.notices.get(poll.id)}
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
            {copy.calculating}
          {:else if grouped}
            {groupedVerdicts[grouped.status]}
          {:else if pending}
            {copy.basisPending}
          {:else if passed}
            {copy.dualMajorityPassed}
          {:else}
            {copy.dualMajorityFailed}
          {/if}
        </span>
      </div>
      <p>{meeting.status === "closed" || isPollClosed(poll.deadline, now) ? copy.closed : copy.open}
        · {poll.allowChange ? copy.canRevote : copy.cannotRevote}</p>
      <p>{copy.deadline}{" "}<time datetime={poll.deadline}>{formatBeijingTime(poll.deadline)}</time></p>
      <div class="actions">
        <label>{copy.yesOption}
          <select value={assessment.approveKey} disabled={archived || approveKeyFrozen(poll.id)} onchange={(event) => {
            votingSettings.approveKeys = { ...votingSettings.approveKeys, [poll.id]: event.currentTarget.value };
          }}>
            {#each poll.results as result (result.key)}
              <option value={result.key}>{result.label}</option>
            {/each}
          </select>
        </label>
        {#if !votingSourceLoading}<span class="hint">{tallyText(grouped, evaluation, $meetingCatalog.language, votingCopy)}</span>{/if}
      </div>
      {#if notice}
        <div class="tally-notice" role="note">
          <strong>{tallyNoticeLabel(notice, noticeCopy)}</strong>
          {#if notice.capturedAt}<p class="hint">{noticeCopy.capturedAt(withBeijingZone(formatBeijingTime(notice.capturedAt)))}</p>{/if}
          {#if notice.differences.length}
            <details ontoggle={(event) => { if (event.currentTarget.open) openedNotices[poll.id] = true; }}>
              <summary>{noticeCopy.differences(notice.differenceTotal ?? notice.differences.length)}</summary>
              <p class="hint">{noticeCopy.sensitive}</p>
              {#if notice.differenceTotal}<p class="hint">{noticeCopy.partial(notice.differences.length, notice.differenceTotal)}</p>{/if}
              <div class="ballot-table">
                <table aria-label={noticeCopy.tableLabel(poll.title)}>
                  <thead><tr>
                    <th scope="col">{copy.name}</th><th scope="col">{noticeCopy.recorded}</th>
                    <th scope="col">{noticeCopy.counted}</th><th scope="col">{noticeCopy.current}</th>
                  </tr></thead>
                  <tbody>
                    {#each openedNotices[poll.id] ? notice.differences : [] as entry (entry.subject)}
                      <tr>
                        <th scope="row">{entry.name}</th>
                        <td>{entry.recorded === undefined ? "—" : formatVotingAmount(entry.recorded)}</td>
                        <td>{weightText(entry.counted)}</td>
                        <td>{weightText(entry.current)}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            </details>
          {:else if !notice.correctedAt}
            <p class="hint">{noticeCopy.noDifference}</p>
          {/if}
        </div>
      {/if}
      {#if !votingSourceLoading && evaluation}
        {@const basis = $meetingCatalog.language === "zh" ? evaluation : basisCopy.describe(evaluation.matterType)}
        <div class="hint">
          <p><strong>{copy.matterTypeLabel}</strong>{votingDetails.matterType(evaluation)}</p>
          <p>{basis.headcountBasisText}</p>
          {#if evaluation.headcountBasisMembers.length > 0}
            <p>{formatVotingBasisList("headcount", evaluation.headcountBasisMembers, basisCopy)}</p>
          {/if}
          <p>{basis.amountBasisText}</p>
          {#if evaluation.amountBasisMembers.length > 0}
            <p>{formatVotingBasisList("amount", evaluation.amountBasisMembers, basisCopy)}</p>
          {/if}
          <p>{votingDetails.countCondition(evaluation)}</p>
          <p>{votingDetails.weightCondition(evaluation)}</p>
          {#if evaluation.abstainCount > 0 || evaluation.unvotedAttendeeCount > 0}
            <p>
              {#if evaluation.abstainCount > 0}
                {copy.abstainSummary(evaluation.abstainCount, formatVotingAmount(evaluation.abstainWeight))}
              {/if}
              {#if evaluation.abstainCount > 0 && evaluation.unvotedAttendeeCount > 0}{$meetingCatalog.messages.resolutionNotice.listSeparator}{/if}
              {#if evaluation.unvotedAttendeeCount > 0}
                {copy.unvotedSummary(evaluation.unvotedAttendeeCount, formatVotingAmount(evaluation.unvotedAttendeeWeight))}
              {/if}
            </p>
          {/if}
        </div>
      {/if}
      {#if assessment.threshold === "reorganization_grouped"}
        {@const offline = assessment.employeeOfflineBallot}
        <section class="offline-ballot" aria-label={copy.offlineRecord}>
          <h5>{copy.offlineGroup}</h5>
          {#if offline}
            <p>{copy.inFavor} {offline.approveCount} {copy.amountSeparator}{formatVotingAmount(offline.approveAmount)}{copy.notInFavorPrefix} {offline.nonApproveCount} {copy.amountSeparator}{formatVotingAmount(offline.nonApproveAmount)}</p>
            <p>{copy.resolutionPrefix} {offline.reference}</p>
          {/if}
          {#if offlineForm?.pollId === poll.id}
            <p class="hint">{copy.offlineInstructions}</p>
            <form class="offline-ballot" onsubmit={saveEmployeeOfflineBallot}>
              <div class="actions">
                <label>{copy.yesCount}<input required type="number" min="0" step="1" bind:value={offlineForm.entries.approveCount} /></label>
                <label>{copy.yesAmount}<input required type="number" min="0" step="0.01" bind:value={offlineForm.entries.approveAmount} /></label>
                <label>{copy.noCount}<input required type="number" min="0" step="1" bind:value={offlineForm.entries.nonApproveCount} /></label>
                <label>{copy.noAmount}<input required type="number" min="0" step="0.01" bind:value={offlineForm.entries.nonApproveAmount} /></label>
              </div>
              <label>{copy.resolutionNotes}<input required maxlength="1000" bind:value={offlineForm.entries.reference} /></label>
              {#if offlineError}<p class="error" role="alert">{offlineError}</p>{/if}
              <div class="actions">
                <button type="submit" disabled={offlineSaving || archiveBusy}>{copy.saveOffline}</button>
                <button type="button" disabled={offlineSaving} onclick={() => { offlineForm = null; }}>{copy.cancel}</button>
              </div>
            </form>
          {:else}
            <button type="button" disabled={archived || offlineSaving || archiveBusy} onclick={() => editEmployeeOfflineBallot(poll.id)}>
              {offline ? copy.editOffline : copy.addOffline}
            </button>
          {/if}
        </section>
      {/if}
      <details><summary>{copy.revision}</summary><code>{poll.version}</code></details>
      {#if grouped?.groups.length}
        <div class="ballot-table">
          <table aria-label={copy.groupResults(poll.title)}>
            <thead><tr>
              <th scope="col">{copy.votingGroup}</th><th scope="col">{copy.attendanceTotal}</th><th scope="col">{copy.yesRatio}</th>
              <th scope="col">{copy.yesAmountRatio}</th><th scope="col">{copy.groupOutcome}</th>
            </tr></thead>
            <tbody>
              {#each grouped.groups as group (group.key)}
                <tr>
                  <th scope="row">{votingCopy.groups[group.key]}</th>
                  <td>{group.totalAttendees} / {group.totalMembers ?? "—"}</td>
                  <td>{$meetingCatalog.messages.resolutionNotice.withPercent(group.approveCount, group.countPercentText)}</td>
                  <td>{$meetingCatalog.messages.resolutionNotice.withPercent(`${formatVotingAmount(group.approveAmount)} / ${formatVotingAmount(group.totalAmount)}`, group.amountPercentText)}</td>
                  <td>{votingCopy.outcomes[group.status]}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else if evaluation}
        <table aria-label={copy.pollResults(poll.title)}>
          <thead><tr><th scope="col">{copy.option}</th><th scope="col">{copy.validVoters}</th><th scope="col">{copy.totalWeight}</th></tr></thead>
          <tbody>
            {#each assessment.results as result (result.key)}
              <tr><th scope="row">{result.label}</th><td>{result.count}</td><td>{formatVotingAmount(result.weight)}</td></tr>
            {/each}
          </tbody>
        </table>
      {/if}
      <details ontoggle={(event) => { expandedBallots[poll.id] = event.currentTarget.open; }}>
        <summary>{copy.ballotCount(poll.ballots.length)}</summary>
        {#if expandedBallots[poll.id]}
          {#if poll.ballots.length}
            <div class="ballot-table">
              <table aria-label={copy.ballotDetails(poll.title)}>
                <thead>
                  <tr>
                    <th scope="col">{copy.name}</th><th scope="col">{copy.option}</th><th scope="col">{copy.weight}</th><th scope="col">{copy.writtenComment}</th>
                    <th scope="col">{copy.submissionTime}</th><th scope="col">{copy.revision}</th><th scope="col">{copy.submissionSequence}</th><th scope="col">{copy.receiptNumber}</th>
                  </tr>
                </thead>
                <tbody>
                  {#each poll.ballots as ballot (ballot.receiptNo)}
                    {@const annotation = assessment.threshold !== "reorganization_grouped" ? assessment.ballotAnnotations?.[ballot.subject] : undefined}
                    <tr>
                      <th scope="row">{ballot.name}</th>
                      <td>{ballotChoiceText(ballot.label, annotation?.ineligibleReason, exportCopy)}</td>
                      <td>{annotation ? formatVotingAmount(annotation.effectiveWeight) : ballot.weight}</td>
                      <td class="ballot-note">{ballot.note || "—"}</td>
                      <td><time datetime={ballot.at}>{formatBeijingTime(ballot.at)}</time></td>
                      <td><code>{ballot.version}</code></td><td>{ballot.revision}</td><td>{ballot.receiptNo}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {:else}
            <p>{copy.noBallots}</p>
          {/if}
        {/if}
      </details>
      <button disabled={!poll.ballots.length} onclick={() => exportBallots(poll)}>{copy.exportBallots}</button>
    </article>
  {:else}
    {#if polls && !pollsError}<p>{copy.noPolls}</p>{/if}
  {/each}

  {#if archivedBasis}
    <RosterResultCorrection {api} {slug} {meeting} polls={polls ?? []} basis={archivedBasis} frozen={frozenBases} tally={voting}
      onchanged={reloadResult} bind:editing={correcting} />
  {:else if archived && !votingSourceLoading && !votingSourceError}<p class="hint">{$meetingCatalog.messages.resultCorrection.unsupported}</p>{/if}

  <h3>{copy.archive}</h3>
  <p>{copy.archiveIntro}</p>
  {#if archiveNeedsBindPrompt}
    <p role="alert">
      {copy.archiveIncomplete}
    </p>
  {/if}
  {#if archiveLoading}
    <p role="status">{copy.loadingArchiveConfig}</p>
  {:else if !archiveReady}
    <button onclick={() => void loadConfig()}>{copy.reloadArchive}</button>
  {:else}
    <div class="actions">
      <button type="button" disabled={archiveBusy || !rosterSheet?.workbook} onclick={oneClickCreateAndBind}>
        {copy.createArchiveTables}
      </button>
      <span class="hint">{copy.createArchiveHint}</span>
    </div>
    <form onsubmit={saveConfig}>
      <label>{copy.attendanceTable}
        <select required bind:value={attendanceSheet} disabled={archiveBusy}>
          <option value="" disabled>{copy.select}</option>
          {#if attendanceSheet && !attendanceSheets.some((entry) => String(entry.id) === attendanceSheet)}
            <option value={attendanceSheet} disabled>{copy.oldAttendanceUnavailable}</option>
          {/if}
          {#each attendanceSheets as entry (String(entry.id))}
            <option value={String(entry.id)}>{entry.workbook_name ? `${entry.workbook_name} / ` : ""}{entry.label}</option>
          {/each}
        </select>
      </label>
      {#if !attendanceSheets.length}<p class="hint">{copy.attendanceMissing}{Object.keys(archiveFields.attendance).join("、")}。</p>{/if}
      <label>{copy.voteTable}
        <select required bind:value={voteSheet} disabled={archiveBusy}>
          <option value="" disabled>{copy.select}</option>
          {#if voteSheet && !voteSheets.some((entry) => String(entry.id) === voteSheet)}
            <option value={voteSheet} disabled>{copy.oldVoteUnavailable}</option>
          {/if}
          {#each voteSheets as entry (String(entry.id))}
            <option value={String(entry.id)}>{entry.workbook_name ? `${entry.workbook_name} / ` : ""}{entry.label}</option>
          {/each}
        </select>
      </label>
      {#if !voteSheets.length}<p class="hint">{copy.voteMissing}{Object.keys(archiveFields.vote).join("、")}。</p>{/if}
      <label>{copy.ballotTable}
        <select bind:value={ballotSheet} disabled={archiveBusy}>
          <option value="">{copy.noBallotTable}</option>
          {#if ballotSheet && !ballotSheets.some((entry) => String(entry.id) === ballotSheet)}
            <option value={ballotSheet} disabled>{copy.oldBallotUnavailable}</option>
          {/if}
          {#each ballotSheets as entry (String(entry.id))}
            <option value={String(entry.id)}>{entry.workbook_name ? `${entry.workbook_name} / ` : ""}{entry.label}</option>
          {/each}
        </select>
      </label>
      {#if !ballotSheets.length}<p class="hint">{copy.ballotMissing}</p>{/if}
      <label>{copy.weightField}
        <select bind:value={weightField} disabled={archiveBusy}>
          <option value="">{copy.noWeightField}</option>
          {#if weightField && !weightColumns.some(({ key }) => key === weightField)}
            <option value={weightField} disabled>{weightField}{copy.previousField}</option>
          {/if}
          {#each weightColumns as column (column.key)}<option value={column.key}>{column.label || column.key}</option>{/each}
        </select>
      </label>
      {#if attendanceSheet && (attendanceSheet === voteSheet || (ballotSheet && (ballotSheet === attendanceSheet || ballotSheet === voteSheet)))}
        <p role="alert">{copy.archiveTablesDistinct}</p>
      {/if}
      <button class="primary" disabled={archiveBusy || !dirty || !targetsAvailable}>{copy.saveArchive}</button>
    </form>
    {#if saved && !dirty}
      <div class="actions">
        <button disabled={archiveBusy || !targetsAvailable} onclick={generateArchive}>
          {archiveCanRetry ? copy.retryArchive : archived ? copy.regenerateArchive : copy.generateArchive}
        </button>
        <button disabled={archiveBusy} onclick={() => exportArchive("attendance", "csv")}>{copy.attendanceCsv}</button>
        <button disabled={archiveBusy} onclick={() => exportArchive("attendance", "pdf")}>{copy.attendancePdf}</button>
        <button disabled={archiveBusy} onclick={() => exportArchive("vote", "csv")}>{copy.summaryCsv}</button>
        <button disabled={archiveBusy} onclick={() => exportArchive("vote", "pdf")}>{copy.summaryPdf}</button>
        {#if saved.ballotSheet}
          <button disabled={archiveBusy} onclick={() => exportArchive("ballot", "csv")}>{copy.ballotsCsv}</button>
          <button disabled={archiveBusy} onclick={() => exportArchive("ballot", "pdf")}>{copy.ballotsPdf}</button>
        {/if}
      </div>
      {#if archivedHint}<p class="hint">{archivedHint}</p>{/if}
      <p class="hint">{copy.pdfHint}</p>
    {/if}
  {/if}
  {#if archiveBusy}<p role="status">{copy.archiving}</p>{/if}
  {#if archiveError}
    <div class="actions" role="alert">
      <span>{archiveError}</span>
      {#if archiveCanRetry && saved && !dirty}
        <button type="button" disabled={archiveBusy || !targetsAvailable} onclick={generateArchive}>{copy.retryArchive}</button>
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
  .voting-panel { display: grid; gap: 0.5rem; min-width: 0; max-width: 100%; box-sizing: border-box; border-radius: var(--radius-control); background: var(--surface); }
  .voting-panel > * { min-width: 0; max-width: 100%; }
  .voting-panel .actions { min-width: 0; max-width: 100%; }
  .voting-panel .actions > label { flex: 1 1 12rem; min-width: 0; max-width: 100%; }
  .voting-panel select,
  .voting-panel .actions input { width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; }
  .voting-panel .hint { overflow-wrap: anywhere; }
  .voting-panel td input { width: 8rem; max-width: 100%; box-sizing: border-box; }
  .tally-notice { display: grid; gap: 0.35rem; padding: 0.6rem 0.75rem; border: 1px solid color-mix(in srgb, var(--warning) 25%, transparent); border-radius: var(--radius-control); background: var(--warning-bg); }
  .tally-notice p { margin: 0; }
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
