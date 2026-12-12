<script lang="ts">
  import { modalDialog } from "../../../lib/modal-dialog";
  import { localeTag } from "../../../lib/i18n/locale";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { onDestroy, onMount } from "svelte";
  import { X } from "@lucide/svelte";
  import { createDataCheckService, dataCheckStatusLabel, type DataCheckRunSnapshot } from "../../../lib/data-check-runtime";
  import { getSurreal } from "../../../lib/surreal";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import { editorUi } from "../lib/editor-ui.svelte";
  import { openDataTableRuntime, type DataTableRuntime, type RecordFieldRepairPlan } from "../../../lib/data-table-runtime";
  import { markFindingNotApplicable, startFindingProcessing } from "../../../lib/finding-repair";
  import type { DataCheckFinding } from "../../../lib/data-check-runtime";
  import {
    createFindingAssignment,
    loadActiveFindingAssignment,
    reviewFindingAssignment,
    submitFindingAssignment,
    type FindingAssignment,
  } from "../../../lib/finding-assignment";

  const copy = $derived($editorCatalog.messages);

  const service = createDataCheckService(getSurreal());
  let result = $state<DataCheckRunSnapshot | null>(null);
  let running = $state(false);
  let abortController = $state<AbortController | null>(null);
  let loadedWorkbookId = $state<string | null>(null);
  let activeFinding = $state<DataCheckFinding | null>(null);
  let repairValue = $state("");
  let repairPlan = $state<RecordFieldRepairPlan | null>(null);
  let repairRuntime = $state<DataTableRuntime | null>(null);
  let repairKey = $state("");
  let dispositionReason = $state("");
  let actionError = $state("");
  let actionBusy = $state(false);
  let assignment = $state<FindingAssignment | null>(null);
  let assigneeId = $state("");
  let reviewerId = $state("");
  let dueAt = $state("");
  let completionCondition = $state("");
  let assignmentNote = $state("");
  let assignmentReason = $state("");
  let assignmentResources = $state("");

  onMount(() => {
    void restoreLatest();
  });
  onDestroy(() => {
    abortController?.abort();
    void repairRuntime?.close();
    editorUi.showDataCheck = false;
  });
  $effect(() => {
    const workbookId = editorStore.workbook?.id ?? null;
    if (workbookId === loadedWorkbookId) return;
    loadedWorkbookId = workbookId;
    result = null;
    abortController?.abort();
    if (workbookId) void restoreLatest();
  });

  async function restoreLatest(): Promise<void> {
    const workbookId = editorStore.workbook?.id;
    if (!workbookId) return;
    result = await service.loadLatest(workbookId).catch(() => null);
  }

  async function startCheck(): Promise<void> {
    const workbookId = editorStore.workbook?.id;
    if (!workbookId || running) return;
    abortController = new AbortController();
    running = true;
    try {
      result = await service.start({
        workbookId,
        signal: abortController.signal,
        onProgress: (progress) => { result = progress; },
      });
    } finally {
      running = false;
      abortController = null;
    }
  }

  async function locate(sheetId: string, recordId: string): Promise<void> {
    await editorStore.switchSheet(sheetId);
    editorUi.selectRow(recordId as import("@surreal-ck/shared").RecordIdString);
    editorUi.openPanel("detail");
    editorUi.showDataCheck = false;
  }

  async function chooseFinding(finding: DataCheckFinding): Promise<void> {
    await repairRuntime?.close();
    repairRuntime = null;
    activeFinding = finding;
    repairValue = "";
    repairPlan = null;
    repairKey = crypto.randomUUID();
    dispositionReason = "";
    assignment = await loadActiveFindingAssignment(getSurreal(), finding.id).catch(() => null);
    actionError = "";
    try {
      await startFindingProcessing(getSurreal(), {
        findingId: finding.id,
        idempotencyKey: `processing:${finding.id}:${finding.evidenceFingerprint}`,
      });
      finding.status = "processing";
    } catch (cause) {
      actionError = cause instanceof Error ? cause.message : String(cause);
    }
  }

  async function createAssignment(): Promise<void> {
    if (!activeFinding) return;
    actionBusy = true; actionError = "";
    try {
      assignment = await createFindingAssignment(getSurreal(), {
        findingIds: [activeFinding.id], assigneeId, reviewerId, dueAt,
        completionCondition, idempotencyKey: `assignment:${activeFinding.id}:${repairKey}`,
      });
    } catch (cause) { actionError = cause instanceof Error ? cause.message : String(cause); }
    finally { actionBusy = false; }
  }

  async function submitAssignment(): Promise<void> {
    if (!assignment) return;
    actionBusy = true; actionError = "";
    try {
      assignment = await submitFindingAssignment(getSurreal(), {
        assignmentId: assignment.id, expectedVersion: assignment.version, note: assignmentNote,
        resourceIds: assignmentResources.split(/[\s,]+/).filter(Boolean), idempotencyKey: `submit:${assignment.id}:${assignment.version}`,
      });
    } catch (cause) { actionError = cause instanceof Error ? cause.message : String(cause); }
    finally { actionBusy = false; }
  }

  async function reviewAssignment(decision: "approve" | "return"): Promise<void> {
    if (!assignment) return;
    actionBusy = true; actionError = "";
    try {
      assignment = await reviewFindingAssignment(getSurreal(), {
        assignmentId: assignment.id, expectedVersion: assignment.version, decision,
        reason: assignmentReason, idempotencyKey: `${decision}:${assignment.id}:${assignment.version}`,
      });
      if (result) result = await service.load(result.id);
    } catch (cause) { actionError = cause instanceof Error ? cause.message : String(cause); }
    finally { actionBusy = false; }
  }

  async function previewRepair(): Promise<void> {
    const finding = activeFinding;
    const workbookId = editorStore.workbook?.id;
    if (!finding || !workbookId || finding.field.includes(",")) return;
    actionBusy = true;
    actionError = "";
    try {
      repairRuntime ??= await openDataTableRuntime({
        conn: getSurreal(), workbookId, dataTableId: finding.sheetId,
        query: { filters: [], filterMode: "and", sorts: [], hiddenFields: [], groupBy: null },
      });
      const planned = await repairRuntime.planRecordFieldRepair({
        recordId: finding.recordId as import("@surreal-ck/shared").RecordIdString,
        fieldKey: finding.field,
        value: repairValue,
      });
      if (!planned.ok) throw new Error(planned.error.message);
      repairPlan = planned.value;
    } catch (cause) {
      actionError = cause instanceof Error ? cause.message : String(cause);
    } finally {
      actionBusy = false;
    }
  }

  async function confirmRepair(): Promise<void> {
    if (!activeFinding || !repairPlan || !repairRuntime) return;
    actionBusy = true;
    actionError = "";
    try {
      const confirmed = await repairRuntime.confirmRecordFieldRepair({
        token: repairPlan.token, findingId: activeFinding.id,
        idempotencyKey: `repair:${activeFinding.id}:${repairKey}`,
      });
      if (!confirmed.ok) throw new Error(confirmed.error.message);
      if (result) result = await service.load(result.id);
      activeFinding = null;
      repairPlan = null;
      await repairRuntime.close();
      repairRuntime = null;
    } catch (cause) {
      actionError = cause instanceof Error ? cause.message : String(cause);
    } finally {
      actionBusy = false;
    }
  }

  async function markNotApplicable(): Promise<void> {
    if (!activeFinding) return;
    actionBusy = true;
    actionError = "";
    try {
      await markFindingNotApplicable(getSurreal(), {
        findingId: activeFinding.id, reason: dispositionReason,
        idempotencyKey: `not-applicable:${activeFinding.id}:${repairKey}`,
      });
      if (result) result = await service.load(result.id);
      activeFinding = null;
    } catch (cause) {
      actionError = cause instanceof Error ? cause.message : String(cause);
    } finally {
      actionBusy = false;
    }
  }

  const categoryLabel = (category: DataCheckRunSnapshot["findings"][number]["category"]): string => ({
    required: copy.required,
    format: copy.format,
    duplicate_candidate: copy.possibleDuplicate,
    reference_missing: copy.missingReference,
    reference_unverifiable: copy.unverifiedReference,
    consistency: copy.fieldConsistency,
  })[category];
  const statusLabel = (status: DataCheckFinding["status"]): string => ({ pending: copy.pending, processing: copy.inProgress, pending_review: copy.awaitingReview, closed: copy.closed, not_applicable: copy.notApplicable })[status];
</script>

{#if editorUi.showDataCheck}
  <div class="overlay" role="presentation"><div class="dialog" lang={localeTag($editorCatalog.language)} role="dialog" use:modalDialog={{ onescape: () => { editorUi.showDataCheck = false; } }} aria-modal="true" aria-labelledby="data-check-title">
    <header><div><h2 id="data-check-title">{copy.fullDataCheck}</h2><p>{copy.fullDataCheckHint}</p></div><button class="icon" aria-label={copy.close} onclick={() => (editorUi.showDataCheck = false)}><X size={18} /></button></header>
    <div class="body">
      {#if result}
        <div class="summary"><strong>{result.scannedCount}</strong><span>{copy.recordsScanned}</span><strong>{result.findingCount}</strong><span>{copy.issuesFound}</span><strong>{$editorCatalog.language === "zh" ? dataCheckStatusLabel(result.status) : ({ processing: copy.inProgress, completed: copy.completed, partial: copy.partial, failed: copy.failed, cancelled: copy.cancelled })[result.status]}</strong><span>{copy.runStatus}</span></div>
        {#if result.stale}<p class="warning">{copy.scanStale}</p>{/if}
        {#if result.error}<p class="error">{$editorCatalog.language === "zh" ? result.error : copy.checkFailed}</p>{/if}
        {#if result.status === "completed" && !result.stale && result.findingCount === 0}<p class="clean">{copy.noIssues}</p>{/if}
        <section class="breakdown">
          <div class="section-head"><strong>{copy.tableScanDetails}</strong><span>{copy.tableScanHint}</span></div>
          {#if result.sheetBreakdown.length}
            <table class="breakdown-table">
              <thead><tr><th>{copy.smartTable}</th><th>{copy.scanned}</th><th>{copy.issuesFound}</th><th>{copy.result}</th></tr></thead>
              <tbody>
                {#each result.sheetBreakdown as item (item.sheetId)}
                  <tr>
                    <td>{item.sheetLabel}</td>
                    <td>{item.scannedCount}</td>
                    <td>{item.findingCount}</td>
                    <td>{item.status === "completed" ? copy.completed : copy.incomplete($editorCatalog.language === "zh" ? item.error ?? copy.readFailed : copy.readFailed)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          {:else}
            <p class="breakdown-empty">{copy.historicalRun}</p>
          {/if}
        </section>
        <details class="version"><summary>{copy.diagnostics}</summary><p>{copy.ruleVersion}{result.rulesVersion}</p><p>{copy.runId}{result.id}</p></details>
        {#if result.findings.length}<ul class="findings">{#each result.findings as finding}<li><div><strong>{categoryLabel(finding.category)} · {finding.field}</strong><span>{finding.explanation} {copy.ruleSuffix} {finding.ruleKey}@{finding.ruleVersion}</span><small>{statusLabel(finding.status)} · {finding.sheetId} / {finding.recordId}</small></div><div class="finding-actions"><button onclick={() => void locate(finding.sheetId, finding.recordId)}>{copy.locateRecord}</button><button disabled={finding.status === "closed" || finding.status === "not_applicable"} onclick={() => void chooseFinding(finding)}>{copy.resolve}</button></div></li>{/each}</ul>{/if}
        {#if activeFinding}<section class="repair"><h3>{copy.resolveIssue}</h3><p>{activeFinding.recordId} · {activeFinding.field}</p><small>{copy.resolveHint}</small>
          {#if !activeFinding.field.includes(",") && activeFinding.category !== "duplicate_candidate"}
            <label>{copy.correctedValue}<input bind:value={repairValue} disabled={!!repairPlan || actionBusy} /></label>
            {#if repairPlan}<div class="diff"><span>{copy.beforeCorrection}{String(repairPlan.before ?? copy.emptyValue)}</span><strong>→</strong><span>{copy.afterCorrection}{String(repairPlan.after ?? copy.emptyValue)}</span></div><button class="primary" disabled={actionBusy} onclick={() => void confirmRepair()}>{copy.confirmCorrection}</button>{:else}<button disabled={actionBusy} onclick={() => void previewRepair()}>{copy.previewFieldDiff}</button>{/if}
          {/if}
          <label>{copy.notApplicableReason}<textarea bind:value={dispositionReason} maxlength="500"></textarea></label><button disabled={actionBusy} onclick={() => void markNotApplicable()}>{copy.markNotApplicable}</button>
          <div class="assignment"><h4>{copy.humanAssignment}</h4>{#if assignment}
            <p>{copy.assignmentStatus[assignment.status]} {copy.assigneeSuffix} {assignment.assigneeId} {copy.reviewerSuffix} {assignment.reviewerId} {copy.deadlineSuffix} {assignment.dueAt}</p>
            {#if assignment.status === "active" || assignment.status === "returned"}<label>{copy.resolutionNotes}<textarea bind:value={assignmentNote}></textarea></label><label>{copy.evidenceRecords}<input bind:value={assignmentResources} placeholder="resource:..." /></label><button disabled={actionBusy} onclick={() => void submitAssignment()}>{copy.submitForReview}</button>{/if}
            {#if assignment.status === "submitted"}<label>{copy.reviewNotes}<textarea bind:value={assignmentReason}></textarea></label><div><button disabled={actionBusy} onclick={() => void reviewAssignment("return")}>{copy.sendBack}</button><button class="primary" disabled={actionBusy} onclick={() => void reviewAssignment("approve")}>{copy.approveReview}</button></div>{/if}
          {:else}
            <label>{copy.assigneeId}<input bind:value={assigneeId} placeholder="user:..." /></label><label>{copy.reviewerId}<input bind:value={reviewerId} placeholder="user:..." /></label><label>{copy.deadline}<input type="datetime-local" bind:value={dueAt} /></label><label>{copy.completionCriteria}<textarea bind:value={completionCondition}></textarea></label><button disabled={actionBusy} onclick={() => void createAssignment()}>{copy.createAssignment}</button>
          {/if}</div>
          {#if actionError}<p class="error">{$editorCatalog.language === "zh" ? actionError : copy.resolutionFailed}</p>{/if}<button onclick={() => (activeFinding = null)}>{copy.cancelResolution}</button>
        </section>{/if}
      {:else}<p class="empty">{copy.noCheckRun}</p>{/if}
    </div>
    <footer><button class="secondary" onclick={() => (editorUi.showDataCheck = false)}>{copy.close}</button>{#if running}<button class="danger" onclick={() => abortController?.abort()}>{copy.cancelCheck}</button>{:else}<button class="primary" onclick={() => void startCheck()}>{result ? copy.rerunCheck : copy.startCheck}</button>{/if}</footer>
  </div></div>
{/if}

<style>
  .overlay { position: fixed; z-index: 95; inset: 0; display: grid; place-items: center; padding: 24px; background: rgb(20 28 24 / 48%); }
  .dialog { display: flex; width: min(880px, 100%); max-height: calc(100vh - 48px); flex-direction: column; overflow: hidden; border: 1px solid var(--border); border-radius: 16px; background: var(--surface); }
  header, footer { display: flex; align-items: center; justify-content: space-between; padding: 18px 22px; border-bottom: 1px solid var(--border); } footer { justify-content: flex-end; gap: 8px; border-top: 1px solid var(--border); border-bottom: 0; }
  h2, p { margin: 0; } header p { margin-top: 4px; color: var(--text-3); font-size: 12px; } .icon { border: 0; background: transparent; }
  .body { overflow: auto; padding: 20px 22px; } .summary { display: grid; grid-template-columns: repeat(3, auto 1fr); gap: 8px; align-items: baseline; padding: 12px; border-radius: 10px; background: var(--surface-2); } .summary strong { color: var(--primary); }
  .warning, .error, .clean, .empty { margin-top: 12px; padding: 10px; border-radius: 8px; font-size: 12px; } .warning { color: #8a4b00; background: #fff4df; } .error { color: var(--error); } .clean { color: var(--success); background: var(--surface-2); }
  .version { margin-top: 10px; color: var(--text-3); font-size: 11px; }
  .version summary { cursor: pointer; color: var(--text-3); font-size: 11px; }
  .breakdown { display: grid; gap: 8px; margin-top: 12px; padding: 12px; border: 1px solid var(--border); border-radius: 10px; }
  .breakdown .section-head { display: grid; gap: 3px; }
  .breakdown .section-head span { color: var(--text-3); font-size: 12px; }
  .breakdown-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .breakdown-table th, .breakdown-table td { padding: 6px 8px; border-bottom: 1px solid var(--border); text-align: left; }
  .breakdown-table th { color: var(--text-3); font-weight: 600; }
  .breakdown-empty { color: var(--text-3); font-size: 12px; }
  .findings { display: grid; gap: 8px; padding: 0; list-style: none; } .findings li { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px; border: 1px solid var(--border); border-radius: 8px; } .findings div { display: grid; gap: 3px; } .findings span, .findings small { color: var(--text-3); font-size: 12px; }
  .finding-actions { display: flex !important; grid-auto-flow: column; } .repair { display: grid; gap: 10px; margin-top: 14px; padding: 14px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-2); } .repair h3 { margin: 0; } .repair label { display: grid; gap: 5px; font-size: 12px; } .repair input, .repair textarea { padding: 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); } .diff { display: grid; grid-template-columns: 1fr auto 1fr; gap: 8px; align-items: center; }
  .assignment { display: grid; gap: 8px; margin-top: 8px; padding-top: 10px; border-top: 1px solid var(--border); } .assignment h4 { margin: 0; }
  button { border-radius: 8px; padding: 8px 12px; border: 1px solid var(--border); background: transparent; } .primary { color: white; border-color: var(--primary); background: var(--primary); } .danger { color: white; border-color: var(--error); background: var(--error); }
</style>
