<script lang="ts">
  import { dateImportHasTime, dateImportTimeHint } from "../../../lib/date-import-preview";
  import { modalDialog } from "../../../lib/modal-dialog";
  import { writeIssueText } from "../../../lib/write-issue";
  import { localeTag } from "../../../lib/i18n/locale";
  import { creditorSubjectTypeIssue } from "../../../lib/i18n/claims-import";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { FileUp, X } from "@lucide/svelte";
  import { onMount } from "svelte";
  import type { ParsedCsvImport } from "../../../lib/csv-import";
  import { parseCsvImport } from "../../../lib/csv-import";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import {
    templateSheetKeyForInstance,
  } from "../../../lib/workbook-templates";
  import { workbookTemplatesStore } from "../../../lib/workbook-templates.svelte";
  import {
    createTemplateSheetImportController,
    type TemplateImportTarget,
    type TemplateSheetImportControllerSnapshot,
  } from "../../../lib/template-sheet-import";
  import { editorUi } from "../lib/editor-ui.svelte";
  import { dashboardStore } from "../../dashboard/lib/dashboard-store.svelte";
  import XlsxImportDialog from "../../../components/XlsxImportDialog.svelte";
  import type { ParsedXlsxImport, ParsedXlsxSheet } from "../../../lib/xlsx-import";
  import { createXlsxParseTask } from "../../../lib/xlsx-parse-task";
  import { importXlsxSheetIntoTemplate } from "../../../lib/xlsx-template-import";
  import { createImportBatchService, importFingerprint, type ImportBatchSnapshot, type ImportBatchStatus } from "../../../lib/import-batch";
  import { createImportBatchUndoService, type ImportUndoPreview } from "../../../lib/import-batch-undo";
  import { getSurreal } from "../../../lib/surreal";
  import { isWorkspaceWriteLocked } from "../../../lib/workspace-store.svelte";

  const copy = $derived($editorCatalog.messages);

  type Controller = ReturnType<typeof createTemplateSheetImportController>;

  let parsed = $state<ParsedCsvImport | null>(null);
  let controller = $state<Controller | null>(null);
  let view = $state<TemplateSheetImportControllerSnapshot | null>(null);
  let fileError = $state<string | null>(null);
  let xlsxParsed = $state<ParsedXlsxImport | null>(null);
  let xlsxParseTask = $state<ReturnType<typeof createXlsxParseTask> | null>(null);
  let csvBatchId = $state<string | null>(null);
  let csvBatchStatus = $state<ImportBatchStatus | null>(null);
  const batchService = createImportBatchService(getSurreal());
  const undoService = createImportBatchUndoService(getSurreal());
  let recentBatches = $state<ImportBatchSnapshot[]>([]);
  let selectedBatch = $state<ImportBatchSnapshot | null>(null);
  let undoPreview = $state<ImportUndoPreview | null>(null);
  let undoing = $state(false);
  const undoDisabled = $derived(undoing || isWorkspaceWriteLocked());

  onMount(() => {
    void loadRecentBatches();
  });

  async function loadRecentBatches(): Promise<void> {
    try {
      recentBatches = await batchService.listRecent(8);
      if (selectedBatch) selectedBatch = recentBatches.find((batch) => batch.id === selectedBatch?.id) ?? null;
    } catch {
      recentBatches = [];
    }
  }

  async function inspectBatch(id: string): Promise<void> {
    selectedBatch = await batchService.load(id);
    undoPreview = null;
  }

  function close(): void {
    editorUi.showTemplateImport = false;
    parsed = null;
    controller = null;
    view = null;
    fileError = null;
    xlsxParsed = null;
    xlsxParseTask?.cancel();
    xlsxParseTask = null;
    csvBatchId = null;
    csvBatchStatus = null;
    undoPreview = null;
  }

  function xlsxTargets() {
    return editorStore.sheets.map((target) => {
      const targets = importTargetsFor(target);
      return {
        id: target.id,
        label: target.label,
        targets,
        importSheet: async (
          sheet: ParsedXlsxSheet,
          batch?: { id: string; sheetName: string },
          mappings?: import("../../../lib/template-sheet-import").TemplateImportMapping[],
        ) => {
          await editorStore.switchSheet(target.id);
          return importXlsxSheetIntoTemplate({
            sheet,
            targets,
            mappings,
            importRows: (input) => editorStore.importCsvRows({ ...input, batch }),
          });
        },
      };
    });
  }

  function importTargetsFor(target: (typeof editorStore.sheets)[number]): TemplateImportTarget[] {
    const workbook = editorStore.workbook;
    const template = workbook?.templateRef
      ? workbookTemplatesStore.templates.find((candidate) => candidate.id === workbook.templateRef)
      : undefined;
    const sheetKey = templateSheetKeyForInstance(template, target, editorStore.sheets);
    const templateFields = sheetKey
      ? template?.sheets.find((sheet) => sheet.key === sheetKey)?.columnDefs
      : undefined;
    const aliasesByKey = new Map((templateFields ?? []).map((field) => [field.key, field.aliases]));
    return target.columns.filter((column) => column.fieldType !== "formula")
      .map((column) => ({ column, aliases: aliasesByKey.get(column.key), tableName: target.tableName }));
  }

  function activeTargets(): TemplateImportTarget[] {
    const currentSheet = editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId);
    return currentSheet ? importTargetsFor(currentSheet) : [];
  }

  async function openImportedDataTable(sheetId: string): Promise<void> {
    close();
    await editorStore.switchSheet(sheetId);
    editorUi.pageKind = "sheet";
  }

  async function openImportedDashboard(): Promise<void> {
    close();
    editorUi.pageKind = "dashboard";
    await dashboardStore.refresh();
  }

  async function chooseFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    fileError = null;
    try {
      if (!/\.(?:csv|xls|xlsx)$/i.test(file.name)) throw new Error(copy.chooseImportFile);
      if (editorStore.workbook?.templateRef && workbookTemplatesStore.templates.length === 0) {
        await workbookTemplatesStore.load();
      }
      if (/\.(?:xlsx|xls)$/i.test(file.name)) {
        xlsxParseTask = createXlsxParseTask(file);
        xlsxParsed = await xlsxParseTask.promise;
        return;
      }
      parsed = parseCsvImport(await file.text(), file.name);
      controller = createTemplateSheetImportController({
        parsed,
        targets: activeTargets(),
        importRows: async (importInput) => {
          const activeSheet = editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId);
          if (!activeSheet) throw new Error(copy.tableUnavailable);
          if (!csvBatchId) {
            const started = await batchService.start({
              fileName: parsed!.fileName,
              fileDigest: importFingerprint({ fields: parsed!.fields, rows: parsed!.rows }),
              mappingVersion: importFingerprint(importInput.mappings),
              mode: "existing_tables",
              workbookId: editorStore.workbook?.id,
              sheets: [{
                sheetName: activeSheet.label,
                targetSheetId: activeSheet.id,
                mappings: importInput.mappings,
              }],
            });
            csvBatchId = started.id;
            csvBatchStatus = "processing";
          }
          const result = await editorStore.importCsvRows({
            ...importInput,
            batch: { id: csvBatchId, sheetName: activeSheet.label },
          });
          try {
            csvBatchStatus = await batchService.finishCsvAttempt(csvBatchId, activeSheet.label, activeSheet.id, result);
            return result;
          } catch {
            // Keep the actual row receipts shown even if the batch summary
            // could not be updated. Never resubmit those rows.
            csvBatchStatus = "outcome_unknown";
            return { ...result, writeIssue: { code: "unconfirmed" } };
          }
        },
      });
      view = controller.snapshot;
    } catch (cause) {
      fileError = cause instanceof Error ? cause.message : String(cause);
    } finally {
      xlsxParseTask = null;
      input.value = "";
    }
  }

  function setMapping(sourceIndex: number, targetKey: string | null): void {
    controller?.setMapping(sourceIndex, targetKey);
    if (controller) view = controller.snapshot;
  }

  async function importAll(): Promise<void> {
    await controller?.importAll();
    if (controller) view = controller.snapshot;
  }

  function updateRejectedCell(rowNumber: number, sourceIndex: number, value: string): void {
    controller?.updateRejectedCell(rowNumber, sourceIndex, value);
    if (controller) view = controller.snapshot;
  }

  async function retryRejected(): Promise<void> {
    if (csvBatchStatus === "outcome_unknown") return;
    await controller?.retryRejected();
    if (controller) view = controller.snapshot;
  }

  async function previewBatchUndo(batchId = csvBatchId ?? selectedBatch?.id ?? null): Promise<void> {
    if (!batchId) return;
    fileError = null;
    try {
      undoPreview = await undoService.preview(batchId);
    } catch (cause) {
      fileError = $editorCatalog.language === "zh" && cause instanceof Error ? cause.message : copy.undoPreviewFailed;
    }
  }

  async function confirmBatchUndo(batchId = csvBatchId ?? selectedBatch?.id ?? null): Promise<void> {
    if (undoDisabled || !batchId || undoPreview?.status !== "ready") return;
    undoing = true;
    try {
      const result = await undoService.undo(batchId, undoPreview.token);
      if (result.status === "conflict" && result.conflict) {
        undoPreview = result.conflict;
        fileError = copy.undoConflict;
        return;
      }
      csvBatchStatus = csvBatchId === batchId ? "undone" : csvBatchStatus;
      undoPreview = await undoService.preview(batchId);
      await loadRecentBatches();
    } catch (cause) {
      fileError = $editorCatalog.language === "zh" && cause instanceof Error ? cause.message : copy.undoFailed;
    } finally {
      undoing = false;
    }
  }
</script>

{#if editorUi.showTemplateImport}
  {#if xlsxParsed}
    <XlsxImportDialog
      parsed={xlsxParsed}
      existingTargets={xlsxTargets()}
      newWorkbookAllowed={false}
      onclose={close}
      onopenDataTable={openImportedDataTable}
      onopenDashboard={openImportedDashboard}
    />
  {:else}
  <div class="overlay" role="presentation">
    <div class="dialog" lang={localeTag($editorCatalog.language)} role="dialog" use:modalDialog={{ onescape: close }} aria-modal="true" aria-labelledby="template-import-title">
      <header>
        <div><h2 id="template-import-title">{copy.importIntoCurrentTable}</h2><p>{copy.importNoNewStructure}</p></div>
        <button class="icon" type="button" aria-label={copy.closeImport} onclick={close}><X size={18} /></button>
      </header>

      <div class="body">
        {#if !parsed || !controller || !view}
          <label class="file-picker">
            <FileUp size={28} />
            <strong>{copy.selectImportFile}</strong>
            <span>{copy.acceptedImportFiles}</span>
            <input type="file" accept=".csv,.xls,.xlsx,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onchange={(event) => void chooseFile(event)} />
          </label>
          {#if recentBatches.length > 0}
            <section class="recent-batches">
              <div class="section-title"><h3>{copy.recentImportBatches}</h3><button type="button" onclick={() => void loadRecentBatches()}>{copy.refresh}</button></div>
              {#each recentBatches as batch}
                <button class="batch-row" type="button" onclick={() => void inspectBatch(batch.id)}>
                  <strong>{batch.fileName}</strong>
                  <span>{batch.status === "outcome_unknown" ? copy.outcomeUnknown : batch.status === "undone" ? copy.undone : batch.status} · {batch.updatedAt}</span>
                </button>
              {/each}
              {#if selectedBatch}
                <p class="batch-detail">
                  {copy.successfulPrefix} {selectedBatch.sheets.reduce((sum, sheet) => sum + sheet.importedCount, 0)} {copy.rejectedPrefix} {selectedBatch.sheets.reduce((sum, sheet) => sum + sheet.rejectedCount, 0)} {copy.batchSummarySuffix}
                  {selectedBatch.status === "outcome_unknown" ? copy.verifyReceipt : copy.recoveredResult}
                </p>
                {#if selectedBatch.status !== "undone"}<button type="button" onclick={() => void previewBatchUndo(selectedBatch!.id)}>{copy.previewUndo}</button>{/if}
              {/if}
            </section>
          {/if}
          {#if undoPreview}<section class="undo-preview"><h3>{copy.previewUndo}</h3>{#if undoPreview.status === "ready"}<p>{copy.undoCountPrefix} {undoPreview.deletableCount} {copy.undoCountSuffix}</p><button class="danger" type="button" disabled={undoDisabled} onclick={() => void confirmBatchUndo()}>{undoing ? copy.undoing : copy.confirmUndo}</button>{:else if undoPreview.status === "already_undone"}<p>{copy.batchUndone}</p>{:else}<ul>{#each undoPreview.blockers as blocker}<li>{$editorCatalog.language === "zh" ? blocker.message : copy.undoPreviewFailed}</li>{/each}</ul>{/if}</section>{/if}
          {#if fileError}<p class="error" role="alert">{fileError}</p>{/if}
        {:else if view.importedCount > 0 || view.rejected.length > 0 || view.writeIssue}
          {#if csvBatchId}<p class="batch-result">{copy.batch} {csvBatchId} · {csvBatchStatus === "outcome_unknown" ? copy.verifyReceipt : csvBatchStatus === "partial_failure" ? copy.partialFailure : csvBatchStatus === "undone" ? copy.undone : copy.resultSaved} {#if csvBatchStatus === "outcome_unknown"}<button type="button" onclick={() => void inspectBatch(csvBatchId!)}>{copy.xlsxRefreshBatch}</button>{:else if csvBatchStatus !== "undone"}<button type="button" onclick={() => void previewBatchUndo(csvBatchId)}>{copy.previewUndo}</button>{/if}</p>{/if}
          {#if csvBatchStatus === "outcome_unknown" && selectedBatch?.id === csvBatchId}
            <p class="batch-result" role="status">
              {copy.successfulRecords} {selectedBatch.rows.filter((row) => row.status === "success").length}
              · {selectedBatch.status === "outcome_unknown" || selectedBatch.status === "processing" ? copy.verifyReceipt : copy.recoveredResult}
            </p>
          {/if}
          {#if undoPreview}<section class="undo-preview"><h3>{copy.previewUndo}</h3>{#if undoPreview.status === "ready"}<p>{copy.undoCountPrefix} {undoPreview.deletableCount} {copy.undoCountSuffix}</p><button class="danger" type="button" disabled={undoDisabled} onclick={() => void confirmBatchUndo(csvBatchId)}>{undoing ? copy.undoing : copy.confirmUndo}</button>{:else if undoPreview.status === "already_undone"}<p>{copy.batchUndone}</p>{:else}<ul>{#each undoPreview.blockers as blocker}<li>{$editorCatalog.language === "zh" ? blocker.message : copy.undoPreviewFailed}</li>{/each}</ul>{/if}</section>{/if}
          {#if fileError}<p class="error" role="alert">{fileError}</p>{/if}
          <div class="summary" aria-live="polite">
            <div><strong>{view.importedCount}</strong><span>{copy.successfulRecords}</span></div>
            <div><strong>{Math.max(0, view.rejected.length - (view.outcomeUnknownCount ?? 0))}</strong><span>{copy.failedRecords}</span></div>
            {#if view.outcomeUnknownCount}<div><strong>{view.outcomeUnknownCount}</strong><span>{copy.verifyReceipt}</span></div>{/if}
          </div>
          {#if view.writeIssue}<p class="error" role="alert">{writeIssueText(view.writeIssue, $editorCatalog.language)}</p>{/if}
          {#if view.rejected.length > 0}
            <section class="rejections">
              <h3>{copy.rejectionReport}</h3>
              {#each view.rejected as rejected}
                <article>
                  <div class="reject-head">
                    <strong>{copy.sourceRowPrefix} {rejected.rowNumber} {copy.sourceRowSuffix} {activeTargets().find((target) => target.column.key === rejected.field)?.column.label ?? rejected.field}</strong>
                    <span>{rejected.writeIssue ? writeIssueText(rejected.writeIssue, $editorCatalog.language) : creditorSubjectTypeIssue(rejected.reason, $editorCatalog.language) ?? ($editorCatalog.language === "zh" ? rejected.reason : copy.importFailed)}</span>
                  </div>
                  <div class="retry-fields">
                    {#each parsed.fields as field}
                      <label>
                        <span>{field.label}</span>
                        <input
                          value={rejected.sourceCells[field.sourceIndex] ?? ""}
                          oninput={(event) => updateRejectedCell(
                            rejected.rowNumber,
                            field.sourceIndex,
                            event.currentTarget.value,
                          )}
                        />
                      </label>
                    {/each}
                  </div>
                </article>
              {/each}
            </section>
          {:else if !view.writeIssue}
            <p class="done">{copy.allImported}</p>
          {/if}
          {#if view.error}<p class="error" role="alert">{$editorCatalog.language === "zh" ? view.error : copy.importFailed}</p>{/if}
        {:else}
          <section class="mapping">
            <div class="section-title"><h3>{copy.fieldMapping}</h3><span>{parsed.rows.length} {copy.recordSuffix}</span></div>
            {#each view.mappings as mapping}
              <label class="mapping-row">
                <span>{mapping.sourceLabel}</span>
                <select
                  value={mapping.targetKey ?? ""}
                  onchange={(event) => setMapping(mapping.sourceIndex, event.currentTarget.value || null)}
                >
                  <option value="">{copy.ignoreColumn}</option>
                  {#each editorStore.columns as column}
                    <option value={column.key}>{column.label}</option>
                  {/each}
                </select>
              </label>
            {/each}
          </section>
          <section class="preview">
            <div class="section-title"><h3>{copy.dataPreview}</h3><span>{copy.firstRowsPrefix} {parsed.previewRows.length} {copy.rowSuffix}</span></div>
            {#if dateImportHasTime(parsed.rows)}<p role="note">{dateImportTimeHint($editorCatalog.language)}</p>{/if}
            <div class="table-wrap"><table>
              <thead><tr>{#each parsed.fields as field}<th>{field.label}</th>{/each}</tr></thead>
              <tbody>{#each parsed.previewRows as row}<tr>{#each row as cell}<td>{cell}</td>{/each}</tr>{/each}</tbody>
            </table></div>
          </section>
        {/if}
      </div>

      <footer>
        <button class="secondary" type="button" onclick={close}>{copy.close}</button>
        {#if parsed && controller && view}
          {#if view.rejected.length > 0}
            <button class="primary" type="button" disabled={view.importing || csvBatchStatus === "outcome_unknown" || !!view.outcomeUnknownCount || view.writeIssue?.code === "unconfirmed"} onclick={() => void retryRejected()}>
              {view.importing ? copy.retrying : copy.retryFailedRecords}
            </button>
          {:else if view.importedCount === 0}
            <button
              class="primary"
              type="button"
              disabled={view.importing || view.writeIssue?.code === "unconfirmed" || view.mappings.every((mapping) => !mapping.targetKey)}
              onclick={() => void importAll()}
            >{view.importing ? copy.importing : copy.confirmImport}</button>
          {/if}
        {/if}
      </footer>
    </div>
  </div>
  {/if}
{/if}

<style>
  .overlay { position: fixed; z-index: 90; inset: 0; display: grid; place-items: center; padding: 24px; background: rgb(20 28 24 / 48%); }
  .dialog { display: flex; width: min(920px, 100%); max-height: min(820px, calc(100vh - 48px)); flex-direction: column; overflow: hidden; border: 1px solid var(--border); border-radius: 18px; background: var(--surface); box-shadow: 0 24px 70px rgb(20 40 30 / 24%); }
  header, footer { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; padding: 18px 22px; border-bottom: 1px solid var(--border); }
  footer { justify-content: flex-end; gap: 10px; border-top: 1px solid var(--border); border-bottom: 0; }
  h2, h3, p { margin: 0; } h2 { font-size: 18px; } h3 { font-size: 14px; }
  header p, .section-title span { margin-top: 3px; color: var(--text-3); font-size: 12px; }
  .icon { display: grid; width: 34px; height: 34px; place-items: center; border: 0; background: transparent; color: var(--text-2); }
  .body { overflow: auto; padding: 20px 22px; }
  .file-picker { display: grid; min-height: 260px; place-items: center; align-content: center; gap: 8px; border: 1px dashed var(--border); border-radius: 14px; color: var(--text-2); cursor: pointer; }
  .file-picker span { color: var(--text-3); font-size: 12px; } .file-picker input { display: none; }
  .mapping-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(220px, 1fr); align-items: center; gap: 14px; padding: 8px 0; border-bottom: 1px solid var(--border); }
  .mapping-row select, .retry-fields input { border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; background: var(--surface); color: var(--text-1); font: inherit; }
  .section-title { display: flex; align-items: end; justify-content: space-between; margin-bottom: 8px; }
  .preview, .rejections { margin-top: 20px; } .table-wrap { max-height: 280px; overflow: auto; border: 1px solid var(--border); border-radius: 10px; }
  table { width: 100%; border-collapse: collapse; white-space: nowrap; font-size: 12px; }
  th, td { padding: 8px 10px; border-right: 1px solid var(--border); border-bottom: 1px solid var(--border); text-align: left; }
  th { position: sticky; top: 0; background: var(--surface-2); }
  .summary { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
  .summary div { display: grid; gap: 4px; padding: 18px; border-radius: 12px; background: var(--surface-2); text-align: center; }
  .summary strong { color: var(--primary); font-size: 28px; } .summary span { color: var(--text-3); font-size: 12px; }
  .rejections article { margin-top: 10px; padding: 14px; border: 1px solid var(--border); border-radius: 10px; }
  .reject-head { display: flex; justify-content: space-between; gap: 12px; color: var(--error); font-size: 12px; }
  .retry-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
  .retry-fields label { display: grid; gap: 5px; color: var(--text-3); font-size: 11px; }
  .error { margin-top: 12px; color: var(--error); font-size: 13px; } .done { padding: 28px; text-align: center; color: var(--primary); }
  .undo-preview { margin-top: 12px; padding: 12px; border: 1px solid var(--border); border-radius: 10px; } .undo-preview p, .undo-preview li { font-size: 12px; } button.danger { border: 1px solid var(--error); border-radius: 9px; padding: 9px 16px; color: white; background: var(--error); font: inherit; font-weight: 600; }
  button.primary, button.secondary { border-radius: 9px; padding: 9px 16px; font: inherit; font-weight: 600; cursor: pointer; }
  button.primary { border: 1px solid var(--primary); background: var(--primary); color: white; }
  button.secondary { border: 1px solid var(--border); background: transparent; color: var(--text-2); }
  button:disabled { cursor: wait; opacity: .55; }
  @media (max-width: 680px) { .mapping-row, .retry-fields { grid-template-columns: 1fr; } }
</style>
