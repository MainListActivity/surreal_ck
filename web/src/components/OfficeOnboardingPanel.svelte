<script lang="ts">
  import { officeCatalog, officeError } from "../lib/i18n/office";
  import { onDestroy } from "svelte";
  import { CircleAlert, FileSpreadsheet, Rocket, SkipForward, UserPlus } from "@lucide/svelte";
  import CsvImportDialog from "./CsvImportDialog.svelte";
  import XlsxImportDialog from "./XlsxImportDialog.svelte";
  import { getSurreal, type SurrealConn } from "../lib/surreal";
  import { parseCsvImport, type ParsedCsvImport } from "../lib/csv-import";
  import { createXlsxParseTask } from "../lib/xlsx-parse-task";
  import type { ParsedXlsxImport } from "../lib/xlsx-import";
  import { api } from "../lib/api";
  import {
    createAssignedTask,
    diagnoseStall,
    dispatchTask,
    loadBootstrapTrigger,
    loadEmployeeStatusByRole,
    loadOnboardingState,
    officeApiFrom,
    provisionOfficeEmployee,
    resolveImport,
    saveOnboardingGoal,
    submitBootstrap,
    type ApiLike,
    type OnboardingState,
    type StallDiagnosis,
  } from "../lib/office-onboarding";

  /**
   * VO06 onboarding 面板：目标保存 → 导入/skip → 幂等 bootstrap → 进度/首报
   * 监视 → 分析师开岗与分析任务派发。状态完全从 db 推导（loadOnboardingState），
   * 刷新/断线/换 workspace 后回到同一进度；重复提交由稳定幂等键兜底。
   */
  let {
    slug,
    hasReport,
    hasInitialTask,
    analystId,
    isAdmin,
  }: {
    slug: string;
    hasReport: boolean;
    hasInitialTask: boolean;
    analystId: string | null;
    isAdmin: boolean;
  } = $props();

  const conn: SurrealConn = getSurreal();
  const officeApi: ApiLike = officeApiFrom(api);

  let onboard = $state<OnboardingState | null>(null);
  let goalDraft = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let stall = $state<StallDiagnosis | null>(null);
  let bootstrappedAt = $state<number | null>(null);
  let csvImport = $state<ParsedCsvImport | null>(null);
  let xlsxImport = $state<ParsedXlsxImport | null>(null);
  let importNotice = $state<string | null>(null);
  let analysisGoal = $state("");
  let analysisTable = $state("");
  let fileInput = $state<HTMLInputElement | null>(null);

  const phase = $derived(onboard?.phase ?? "meta");
  const showOnboarding = $derived(isAdmin && phase !== "active");

  async function refresh(): Promise<void> {
    try {
      onboard = await loadOnboardingState(conn);
      if (onboard.meta?.goal && !goalDraft) goalDraft = onboard.meta.goal;
    } catch (cause) {
      error = officeError($officeCatalog.language, copy.setupLoadFailed, cause);
    }
  }

  $effect(() => {
    void slug;
    goalDraft = "";
    error = null;
    stall = null;
    bootstrappedAt = null;
    importNotice = null;
    void refresh();
  });

  // 进度/报告监视：bootstrap 提交后 30s 无活动 → 诊断停滞根因；
  // 5min 无报告 → 同一诊断通道给"报告超时"分级。快照驱动的 effect 在
  // hasInitialTask / hasReport 变化时自然复位。
  $effect(() => {
    if (phase !== "active" || !isAdmin) return;
    if (hasReport) {
      stall = null;
      return;
    }
    const started = bootstrappedAt ?? Date.now();
    const timers = [
      setTimeout(() => void checkStall(started), 30_000),
      setTimeout(() => void checkStall(started), 300_000),
    ];
    return () => timers.forEach(clearTimeout);
  });

  async function checkStall(since: number): Promise<void> {
    try {
      const [trigger, managerStatus] = await Promise.all([
        loadBootstrapTrigger(conn),
        loadEmployeeStatusByRole(conn, "project-manager"),
      ]);
      stall = diagnoseStall({
        trigger,
        employeeStatus: managerStatus,
        elapsedMs: Date.now() - since,
      });
    } catch {
      stall = { cause: "database", detail: copy.statusUnavailable };
    }
  }

  async function run(action: () => Promise<void>): Promise<void> {
    busy = true;
    error = null;
    try {
      await action();
    } catch (cause) {
      error = officeError($officeCatalog.language, copy.setupSaveFailed, cause);
    } finally {
      busy = false;
      await refresh();
    }
  }

  const saveGoal = () =>
    run(async () => {
      if (!goalDraft.trim()) {
        error = copy.goalRequired;
        return;
      }
      await saveOnboardingGoal(conn, goalDraft);
    });

  const skipImport = () => run(() => resolveImport(conn, "skipped"));

  async function pickImportFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (!/\.(?:csv|xls|xlsx)$/iu.test(file.name)) {
      importNotice = copy.fileType;
      return;
    }
    importNotice = null;
    try {
      if (/\.(?:xlsx|xls)$/iu.test(file.name)) {
        xlsxImport = await createXlsxParseTask(file, undefined, $officeCatalog.language).promise;
        return;
      }
      csvImport = parseCsvImport(
        new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()), file.name, copy.importNaming,
      );
    } catch (cause) {
      if (cause instanceof Error && cause.name === "AbortError") return;
      importNotice = officeError($officeCatalog.language, copy.parseFailed, cause);
      await resolveImport(conn, "failed");
      await refresh();
    }
  }

  /**
   * 导入对话框关闭后按最新 import_batch 决议：completed/partial_failure →
   * imported（部分成功数据仍可用）；failed → failed（可重试）；processing /
   * 无批 → 保持未决议，不推进门禁也不误显示开岗成功。
   */
  async function settleImport(): Promise<void> {
    const rows = await conn.query<{ status?: unknown }>(
      "SELECT status FROM import_batch ORDER BY created_at DESC LIMIT 1;",
    );
    const status = rows[0]?.status;
    if (status === "completed" || status === "partial_failure") {
      await resolveImport(conn, "imported");
      importNotice = status === "partial_failure" ? copy.partialImport : copy.importComplete;
    } else if (status === "failed" || status === "outcome_unknown") {
      await resolveImport(conn, "failed");
      importNotice = copy.importIncomplete;
    }
    await refresh();
  }

  const submitOffice = () =>
    run(async () => {
      const outcome = await submitBootstrap(officeApi, slug);
      if (!outcome.ok) {
        error = outcome.missing?.length
          ? copy.withHint(officeError($officeCatalog.language, copy.launchFailed, outcome.message), copy.prerequisitesMissing)
          : officeError($officeCatalog.language, copy.launchFailed, outcome.message);
        return;
      }
      bootstrappedAt = Date.now();
      stall = null;
    });

  const hireAnalyst = () =>
    run(async () => {
      const outcome = await provisionOfficeEmployee(officeApi, slug, "data-analyst", copy.analyst);
      if (!outcome.ok) error = officeError($officeCatalog.language, copy.hireFailed, outcome.message);
    });

  const assignAnalysis = () =>
    run(async () => {
      if (!analystId || !analysisGoal.trim() || !analysisTable.trim()) {
        error = copy.analysisRequired;
        return;
      }
      // 表名先在浏览器侧按服务端同一正则校验：不合规时就在建行前拦住，
      // 避免留下永远无法执行的 open 任务行。
      if (!/^ent_[a-z0-9_]+$/.test(analysisTable.trim())) {
        error = copy.analysisTableInvalid;
        return;
      }
      const taskId = await createAssignedTask(conn, {
        assigneeId: analystId,
        goal: analysisGoal.trim(),
        brief: { analysis: { table: analysisTable.trim() } },
      });
      const dispatched = await dispatchTask(officeApi, slug, taskId);
      if (!dispatched.ok) error = officeError($officeCatalog.language, copy.dispatchFailed, dispatched.message);
      analysisGoal = "";
      analysisTable = "";
    });

  onDestroy(() => undefined);

  const copy = $derived($officeCatalog.messages);
</script>

{#if showOnboarding}
  <section class="onboarding" data-testid="office-onboarding">
    <header>
      <Rocket size={16} />
      <strong>{copy.setup}</strong>
      <span class="step">
        {#if phase === "meta"}{copy.setupGoal}{:else if phase === "import"}{copy.setupImport}{:else}{copy.setupLaunch}{/if}
      </span>
    </header>

    {#if phase === "meta"}
      <label class="field">
        <span>{copy.goalLabel}</span>
        <input bind:value={goalDraft} placeholder={copy.goalPlaceholder} disabled={busy} />
      </label>
      <button type="button" class="primary" disabled={busy || !goalDraft.trim()} onclick={() => void saveGoal()}>
        {copy.saveGoal}
      </button>
    {:else if phase === "import"}
      <p class="hint">{copy.importHint}</p>
      {#if onboard?.meta?.importState === "failed"}
        <p class="warn"><CircleAlert size={14} /> {copy.previousImportFailed}</p>
      {/if}
      {#if importNotice}<p class="hint">{importNotice}</p>{/if}
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => fileInput?.click()}>
          <FileSpreadsheet size={14} /> {copy.chooseFile}
        </button>
        <button type="button" disabled={busy} onclick={() => void skipImport()}>
          <SkipForward size={14} /> {copy.skipImport}
        </button>
      </div>
      <input
        bind:this={fileInput}
        type="file"
        accept=".csv,.xls,.xlsx"
        hidden
        onchange={(event) => void pickImportFile(event)}
      />
    {:else}
      <p class="hint">{copy.launchHint}</p>
      <button type="button" class="primary" disabled={busy} onclick={() => void submitOffice()}>
        <Rocket size={14} /> {copy.launch}
      </button>
    {/if}

    {#if error}<p class="error">{error}</p>{/if}
  </section>
{/if}

{#if isAdmin && phase === "active" && !hasReport && stall}
  <p class="error stall" data-testid="onboarding-stall">
    {$officeCatalog.language === "zh"
      ? copy.withDetail(copy.stallHint(copy.stallCause[stall.cause]), stall.detail)
      : copy.stallHint(copy.stallCause[stall.cause])}
  </p>
{/if}

{#if isAdmin && phase === "active" && hasReport}
  <section class="onboarding analyst" data-testid="analyst-continuation">
    <header><UserPlus size={16} /><strong>{copy.expandOffice}</strong></header>
    {#if !analystId}
      <button type="button" disabled={busy} onclick={() => void hireAnalyst()}>
        <UserPlus size={14} /> {copy.hireAnalyst}
      </button>
    {:else}
      <div class="fields">
        <input bind:value={analysisGoal} placeholder={copy.analysisGoal} disabled={busy} />
        <input bind:value={analysisTable} placeholder={copy.analysisTable} disabled={busy} />
        <button
          type="button"
          class="primary"
          disabled={busy || !analysisGoal.trim() || !analysisTable.trim()}
          onclick={() => void assignAnalysis()}
        >{copy.dispatchAnalysis}</button>
      </div>
    {/if}
    {#if error}<p class="error">{error}</p>{/if}
  </section>
{/if}

{#if csvImport}
  <CsvImportDialog parsed={csvImport} onclose={() => { csvImport = null; void settleImport(); }} />
{/if}
{#if xlsxImport}
  <XlsxImportDialog parsed={xlsxImport} onclose={() => { xlsxImport = null; void settleImport(); }} />
{/if}

<style>
  .onboarding {
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px;
    margin-bottom: 14px;
    display: grid;
    gap: 10px;
  }
  .onboarding header { display: flex; align-items: center; gap: 8px; }
  .step { margin-left: auto; font-size: 12px; opacity: 0.6; }
  .field { display: grid; gap: 6px; font-size: 13px; }
  .field input, .fields input {
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: transparent;
    color: inherit;
  }
  .actions { display: flex; gap: 10px; }
  .fields { display: flex; gap: 8px; flex-wrap: wrap; }
  button {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 8px 14px; border-radius: 8px;
    border: 1px solid var(--border);
    background: transparent; color: inherit; cursor: pointer;
  }
  button.primary { background: var(--primary); border-color: transparent; color: #fff; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .hint { font-size: 13px; opacity: 0.7; margin: 0; }
  .warn { font-size: 13px; color: #e0a33e; margin: 0; display: flex; gap: 6px; align-items: center; }
  .error { font-size: 13px; color: #e06c6c; margin: 0; }
  .stall { padding: 8px 0; }
</style>
