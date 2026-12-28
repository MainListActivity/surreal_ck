<script lang="ts">
  import { dateImportHasTime, dateImportTimeHint } from "../lib/date-import-preview";
  import { officeCatalog, officeError } from "../lib/i18n/office";
  import { FileSpreadsheet, X } from "@lucide/svelte";
  import { untrack } from "svelte";
  import type { CsvImportCheck, CsvWorkbookImportResult } from "../lib/workbooks";
  import {
    type CsvImportField,
    type CsvImportFieldType,
    type ParsedCsvImport,
  } from "../lib/csv-import";
  import { workbooksStore } from "../lib/workbooks.svelte";

  let { parsed, onclose, onopen }: {
    parsed: ParsedCsvImport;
    onclose?: () => void;
    onopen?: (workbookId: string) => void;
  } = $props();

  const copy = $derived($officeCatalog.messages);
  const typeOptions = $derived<Array<{ value: CsvImportFieldType; label: string }>>([
    { value: "text", label: copy.fieldText },
    { value: "number", label: copy.fieldNumber },
    { value: "decimal", label: copy.fieldDecimal },
    { value: "date", label: copy.fieldDate },
  ]);

  let workbookName = $state(untrack(() => parsed.workbookName));
  let fields = $state<CsvImportField[]>(untrack(() => parsed.fields.map((field) => ({ ...field }))));
  let importing = $state(false);
  let error = $state<string | null>(null);
  let verify = $state<CsvImportCheck | null>(null);

  async function recheckImport(): Promise<void> {
    if (importing || !verify) return;
    importing = true;
    try { result = await verify(); } finally { importing = false; }
  }
  let result = $state<CsvWorkbookImportResult | null>(null);

  function updateField(index: number, patch: Partial<CsvImportField>): void {
    fields = fields.map((field, fieldIndex) => fieldIndex === index ? { ...field, ...patch } : field);
  }

  async function confirmImport(): Promise<void> {
    if (importing || verify) return;
    error = null;
    if (!workbookName.trim()) {
      error = copy.workbookNameRequired;
      return;
    }
    if (fields.some((field) => !field.label.trim())) {
      error = copy.fieldNameRequired;
      return;
    }
    importing = true;
    try {
      result = await workbooksStore.importCsvWorkbook({
        workbookName,
        sheetLabel: workbookName,
        fields,
        rows: parsed.rows,
        onChecking: (check) => { verify = check; },
      });
      if (!result && !verify) error = officeError($officeCatalog.language, copy.importFailed, workbooksStore.importError);
    } finally {
      importing = false;
    }
  }

  function openImportedWorkbook(): void {
    if (result) onopen?.(result.workbook.id);
  }
</script>

<div class="csv-overlay" role="presentation">
  <div class="csv-dialog" data-refresh-busy={importing} role="dialog" aria-modal="true" aria-labelledby="csv-import-title">
    <header>
      <div class="title-row">
        <span class="file-icon"><FileSpreadsheet size={20} /></span>
        <div>
          <h2 id="csv-import-title">{result ? copy.csvImported : copy.csvImport}</h2>
          <p>{result?.workbook.name ?? parsed.fileName}</p>
        </div>
      </div>
      <button class="icon-button" type="button" aria-label={copy.closeImport} disabled={importing} onclick={() => onclose?.()}>
        <X size={18} />
      </button>
    </header>

    {#if result}
      <div class="complete" aria-live="polite">
        <div class="result-counts">
          <div><strong>{result.importedCount}</strong><span>{copy.importedRows}</span></div>
          <div><strong>{result.skippedCount}</strong><span>{copy.skippedRows}</span></div>
          <div><strong>{result.fieldCount ?? result.fields.length}</strong><span>{copy.detectedFields}</span></div>
        </div>
        {#if result.fields.length}<div class="recognized-fields">
          <h3>{copy.fieldResults}</h3>
          <ul>
            {#each result.fields as field}
              <li>
                <span>{field.label}</span>
                <em>{typeOptions.find((option) => option.value === field.fieldType)?.label ?? field.fieldType}</em>
              </li>
            {/each}
          </ul>
        </div>{/if}
      </div>
      <footer>
        <button class="secondary" type="button" onclick={() => onclose?.()}>{copy.viewLater}</button>
        <button class="primary" type="button" onclick={openImportedWorkbook}>{copy.openDataTable}</button>
      </footer>
    {:else}
      <div class="body">
        <label class="workbook-name">
          <span>{copy.newWorkbookName}</span>
          <input bind:value={workbookName} maxlength="80" disabled={importing || !!verify} />
        </label>

        <section class="mapping" aria-labelledby="field-mapping-title">
          <div class="section-head">
            <h3 id="field-mapping-title">{copy.confirmFields}</h3>
            <span>{copy.fieldCounts(fields.length, parsed.rows.length)}</span>
          </div>
          <div class="field-list">
            {#each fields as field, index}
              <div class="field-row">
                <input
                  aria-label={copy.fieldName(index + 1)}
                  value={field.label}
                  maxlength="80"
                  disabled={importing || !!verify}
                  oninput={(event) => updateField(index, { label: event.currentTarget.value })}
                />
                <select
                  aria-label={copy.fieldTypeLabel(field.label)}
                  value={field.fieldType}
                  disabled={importing || !!verify}
                  onchange={(event) => updateField(index, { fieldType: event.currentTarget.value as CsvImportFieldType })}
                >
                  {#each typeOptions as option}<option value={option.value}>{option.label}</option>{/each}
                </select>
              </div>
            {/each}
          </div>
        </section>

        <section class="preview" aria-labelledby="csv-preview-title">
          <div class="section-head">
            <h3 id="csv-preview-title">{copy.preview}</h3>
            <span>{copy.previewRows(parsed.previewRows.length)}</span>
          </div>
          {#if dateImportHasTime(parsed.rows)}<p role="note">{dateImportTimeHint($officeCatalog.language)}</p>{/if}
          <div class="table-wrap">
            <table>
              <thead><tr>{#each fields as field}<th>{field.label || field.key}</th>{/each}</tr></thead>
              <tbody>
                {#each parsed.previewRows as row}
                  <tr>{#each fields as field}<td>{row[field.sourceIndex] ?? ""}</td>{/each}</tr>
                {/each}
              </tbody>
            </table>
          </div>
        </section>
        {#if error}<p class="error" role="alert">{error}</p>{/if}
      </div>
      <footer>
        {#if verify}<p class="import-check-status" role="status">{importing ? copy.checkingImport : copy.importUnconfirmed}</p>{/if}
        <button class="secondary" type="button" disabled={importing} onclick={() => onclose?.()}>{copy.cancel}</button>
        {#if verify}
          <button class="primary" type="button" disabled={importing} onclick={() => void recheckImport()}>{copy.recheckImport}</button>
        {:else}
          <button class="primary" type="button" disabled={importing} onclick={() => void confirmImport()}>
            {importing ? copy.importing : copy.confirmImport}
          </button>
        {/if}
      </footer>
    {/if}
  </div>
</div>

<style>
  .csv-overlay { position: fixed; z-index: 80; inset: 0; display: grid; place-items: center; padding: 24px; background: rgb(20 28 24 / 48%); }
  .csv-dialog { display: flex; width: min(920px, 100%); max-height: min(820px, calc(100vh - 48px)); flex-direction: column; overflow: hidden; border: 1px solid var(--border); border-radius: 18px; background: var(--surface); box-shadow: 0 24px 70px rgb(20 40 30 / 24%); }
  header, footer { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; padding: 18px 22px; border-bottom: 1px solid var(--border); }
  footer { justify-content: flex-end; flex-wrap: wrap; gap: 10px; border-top: 1px solid var(--border); border-bottom: 0; }
  .import-check-status { flex: 1 1 100%; font-size: 14px; color: var(--text-2); }
  .title-row { display: flex; align-items: center; gap: 12px; }
  .file-icon { display: grid; width: 40px; height: 40px; place-items: center; border-radius: 10px; color: var(--brand); background: var(--brand-soft); }
  h2, h3, p { margin: 0; }
  h2 { font-size: 18px; }
  header p, .section-head span { margin-top: 3px; color: var(--text-3); font-size: 12px; }
  .icon-button { display: grid; width: 34px; height: 34px; place-items: center; border: 0; border-radius: 8px; color: var(--text-2); background: transparent; cursor: pointer; }
  .body, .complete { overflow: auto; padding: 20px 22px; }
  .workbook-name { display: grid; gap: 7px; color: var(--text-2); font-size: 13px; font-weight: 600; }
  input, select { min-width: 0; border: 1px solid var(--border); border-radius: 8px; padding: 9px 10px; color: var(--text-1); background: var(--surface); font: inherit; }
  .mapping, .preview { margin-top: 20px; }
  .section-head { display: flex; align-items: end; justify-content: space-between; margin-bottom: 10px; }
  .section-head h3, .recognized-fields h3 { font-size: 14px; }
  .field-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .field-row { display: grid; grid-template-columns: minmax(0, 1fr) 132px; gap: 8px; }
  .table-wrap { max-height: 300px; overflow: auto; border: 1px solid var(--border); border-radius: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; white-space: nowrap; }
  th, td { max-width: 240px; overflow: hidden; padding: 8px 10px; border-right: 1px solid var(--border); border-bottom: 1px solid var(--border); text-align: left; text-overflow: ellipsis; }
  th { position: sticky; top: 0; color: var(--text-2); background: var(--surface-2); }
  .error { margin-top: 14px; color: var(--danger); font-size: 13px; }
  button.primary, button.secondary { border-radius: 9px; padding: 9px 16px; font: inherit; font-weight: 600; cursor: pointer; }
  button.primary { border: 1px solid var(--brand); color: #fff; background: var(--brand); }
  button.secondary { border: 1px solid var(--border); color: var(--text-2); background: transparent; }
  button:disabled { cursor: wait; opacity: .55; }
  .result-counts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
  .result-counts div { display: grid; gap: 4px; padding: 18px; border-radius: 12px; background: var(--surface-2); text-align: center; }
  .result-counts strong { color: var(--brand); font-size: 28px; }
  .result-counts span { color: var(--text-3); font-size: 12px; }
  .recognized-fields { margin-top: 22px; }
  .recognized-fields ul { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding: 0; list-style: none; }
  .recognized-fields li { display: flex; justify-content: space-between; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; }
  .recognized-fields em { color: var(--text-3); font-size: 12px; font-style: normal; }
  @media (max-width: 680px) {
    .field-list, .recognized-fields ul { grid-template-columns: 1fr; }
    .field-row { grid-template-columns: minmax(0, 1fr) 120px; }
  }
</style>
