<script lang="ts">
  import { professionalOptionLabel } from "../../../lib/professional-field-label";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import { referenceCache } from "../../../lib/reference-cache.svelte";
  import { editorUi } from "../lib/editor-ui.svelte";
  import type { RecordIdString } from "@surreal-ck/shared/dto";
  import { cardAccent, cardPillStyle } from "../lib/cell-style";
  import { formatAmountValue, formatColumnValue, preloadReferenceFields } from "../lib/field-display";

  const copy = $derived($editorCatalog.messages);
  const tableName = $derived(editorStore.sheets.find((s) => s.id === editorStore.activeSheetId)?.tableName);

  const tableView = $derived(editorStore.tableViewAdapter);
  const cols = $derived(tableView.renderers);
  const cardRows = $derived(tableView.visibleRows.slice(0, 80));

  $effect(() => {
    preloadReferenceFields(cardRows, [cols.title, cols.secondary], referenceCache);
  });

  function openRecordDetail(rowId: RecordIdString) {
    editorUi.selectRow(rowId);
    editorUi.panelOpen = true;
  }
</script>

<div class="gallery">
  {#each cardRows as row}
    <button class="gallery-card" onclick={() => openRecordDetail(row.id as RecordIdString)}>
      <span
        class="gallery-strip"
        style={`background:${cardAccent(cols.status ? row.values[cols.status.key] : "")}`}
      ></span>
      <strong>{cols.title ? formatColumnValue(row.values[cols.title.key], cols.title, referenceCache, { tableName, locale: $editorCatalog.language }) : row.id}</strong>
      {#if cols.amount}
        <span class="money">{formatAmountValue(row.values[cols.amount.key])}</span>
      {/if}
      <div class="gallery-tags">
        {#if cols.status}
          <span class="pill" style={cardPillStyle(row.values[cols.status.key])}>
            {professionalOptionLabel(tableName, cols.status.key, String(row.values[cols.status.key] ?? copy.uncategorized), $editorCatalog.language)}
          </span>
        {/if}
        {#if cols.secondary}
          <span>{formatColumnValue(row.values[cols.secondary.key], cols.secondary, referenceCache, { tableName, locale: $editorCatalog.language })}</span>
        {/if}
      </div>
      {#if cols.date}
        <small>{formatColumnValue(row.values[cols.date.key], cols.date, referenceCache, { tableName, locale: $editorCatalog.language })}</small>
      {/if}
    </button>
  {/each}
</div>

<style>
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    align-content: start;
    gap: 12px;
    flex: 1;
    overflow: auto;
    padding: 20px 24px;
    background: var(--bg);
  }

  .gallery-card {
    position: relative;
    padding: 14px 16px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    text-align: left;
    overflow: hidden;
    box-shadow: 0 1px 4px rgba(0, 0, 0, .05);
    transition: box-shadow .15s ease, transform .15s ease;
  }

  .gallery-card:hover {
    box-shadow: 0 8px 24px rgba(0, 0, 0, .1);
    transform: translateY(-1px);
  }

  .gallery-card strong {
    display: block;
    margin-bottom: 6px;
    color: var(--text-1);
    font-size: 13px;
    font-weight: 700;
    line-height: 1.4;
  }

  .gallery-strip {
    position: absolute;
    top: 0;
    right: 0;
    left: 0;
    height: 4px;
  }

  .gallery-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }

  .gallery span {
    display: inline-flex;
    color: var(--text-2);
    font-size: 12px;
  }

  .gallery small {
    display: block;
    margin-top: 8px;
    color: var(--text-3);
    font-size: 11px;
  }

  .money {
    display: block;
    margin-bottom: 8px;
    color: var(--seed-strong);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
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
</style>
