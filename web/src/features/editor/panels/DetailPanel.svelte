<script lang="ts">
  import { professionalOptionLabel } from "../../../lib/professional-field-label";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import EmptyState from "../../../components/EmptyState.svelte";
  import { Info } from "@lucide/svelte";
  import { editorStore, isDraftRowId } from "../../../lib/editor-store.svelte";
  import { referenceCache } from "../../../lib/reference-cache.svelte";
  import { editorUi } from "../lib/editor-ui.svelte";
  import { cardPillStyle } from "../lib/cell-style";
  import RecordForm from "../components/RecordForm.svelte";
  import { deriveColumns } from "../lib/derived-columns";
  import { formatColumnValue, preloadReferenceFields } from "../lib/field-display";
  import { runEditorMutation } from "../lib/editor-structure.svelte";
  import { coerceGridFieldValue, validateGridFieldValue } from "@surreal-ck/shared/field-schema";

  const copy = $derived($editorCatalog.messages);
  const tableName = $derived(editorStore.sheets.find((s) => s.id === editorStore.activeSheetId)?.tableName);

  const cols = $derived(deriveColumns(editorStore.columns));
  const selectedRow = $derived(
    editorUi.selectedRowId
      ? editorStore.rows.find((r) => r.id === editorUi.selectedRowId) ?? null
      : null,
  );

  $effect(() => {
    if (selectedRow) preloadReferenceFields([selectedRow], [cols.title], referenceCache);
  });

  let draft = $state<Record<string, unknown>>({});
  let fieldErrors = $state<Record<string, string>>({});

  $effect(() => {
    draft = Object.fromEntries(
      editorStore.columns.map((col) => [
        col.key,
        selectedRow?.values[col.key] ?? (col.fieldType === "checkbox" ? false : null),
      ]),
    );
    fieldErrors = {};
  });

  async function submit() {
    if (!selectedRow) return;
    const values: Record<string, unknown> = {};
    const nextErrors: Record<string, string> = {};
    for (const col of editorStore.columns) {
      const coerced = coerceGridFieldValue(draft[col.key], col);
      const errors = validateGridFieldValue(coerced, col);
      values[col.key] = coerced;
      if (errors.length) nextErrors[col.key] = errors[0];
    }
    fieldErrors = nextErrors;
    if (Object.keys(nextErrors).length) return;

    if (isDraftRowId(selectedRow.id)) {
      const result = await runEditorMutation(() => editorStore.commitDraftEdit(selectedRow.id, values));
      if (result.promoted && result.newId) {
        editorUi.selectRow(result.newId);
      }
    } else {
      await runEditorMutation(() => editorStore.saveRows([{ id: selectedRow.id, values }]));
    }
  }
</script>

{#if selectedRow}
  <div class="panel-hero">
    <strong>
      {cols.title ? formatColumnValue(selectedRow.values[cols.title.key], cols.title, referenceCache, { tableName, locale: $editorCatalog.language }) : selectedRow.id}
    </strong>
    {#if cols.status}
      <span class="pill" style={cardPillStyle(selectedRow.values[cols.status.key])}>
        {professionalOptionLabel(tableName, cols.status.key, String(selectedRow.values[cols.status.key] ?? copy.uncategorized), $editorCatalog.language)}
      </span>
    {/if}
  </div>
  <RecordForm tableName={editorStore.sheets.find((s) => s.id === editorStore.activeSheetId)?.tableName} columns={editorStore.columns} values={draft} errors={fieldErrors} dense={true} />
  <div class="panel-actions">
    {#if editorStore.saveError}
      <span class="panel-error">{$editorCatalog.language === "zh" ? editorStore.saveError : copy.saveFailed}</span>
    {/if}
    <button class="primary-btn" onclick={submit} disabled={editorStore.saving}>{copy.saveCurrentRecord}</button>
  </div>
{:else}
  <EmptyState
    icon={Info}
    title={copy.noRecordSelected}
    desc={copy.selectRecordHint}
  />
{/if}

<style>
  .panel-hero {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 14px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--border);
  }

  .panel-hero strong {
    color: var(--text-1);
    font-size: 14px;
    font-weight: 700;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 20px;
    background: var(--pill-bg, var(--bg));
    color: var(--pill-color, var(--text-3));
    font-size: 11px;
    font-weight: 600;
  }

  .panel-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 14px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }

  .panel-error {
    margin-right: auto;
    color: var(--error);
    font-size: 12px;
  }
</style>
