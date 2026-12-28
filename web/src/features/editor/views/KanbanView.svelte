<script lang="ts">
  import { professionalOptionLabel } from "../../../lib/professional-field-label";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import { referenceCache } from "../../../lib/reference-cache.svelte";
  import { editorUi } from "../lib/editor-ui.svelte";
  import type { GridRow, RecordIdString } from "@surreal-ck/shared/dto";
  import { cardAccent } from "../lib/cell-style";
  import { formatAmountValue, formatColumnValue, preloadReferenceFields } from "../lib/field-display";

  const copy = $derived($editorCatalog.messages);
  const tableName = $derived(editorStore.sheets.find((s) => s.id === editorStore.activeSheetId)?.tableName);

  const tableView = $derived(editorStore.tableViewAdapter);
  const cols = $derived(tableView.renderers);

  function openRecordDetail(rowId: RecordIdString) {
    editorUi.selectRow(rowId);
    editorUi.panelOpen = true;
  }

  const groups = $derived.by(() => {
    const rowsByStatus = new Map<string, GridRow[]>();
    const statusColumn = cols.status;
    for (const row of tableView.visibleRows) {
      const status = String(statusColumn ? row.values[statusColumn.key] ?? copy.uncategorized : copy.all);
      const rows = rowsByStatus.get(status);
      if (rows) rows.push(row);
      else rowsByStatus.set(status, [row]);
    }
    return Array.from(rowsByStatus).slice(0, 4).map(([status, rows]) => ({
      status,
      count: rows.length,
      rows: rows.slice(0, 40),
    }));
  });

  $effect(() => {
    preloadReferenceFields(groups.flatMap((group) => group.rows), [cols.title, cols.secondary], referenceCache);
  });
</script>

<div class="kanban">
  {#each groups as { status, count, rows }}
    <section class="kanban-col">
      <header>
        <span class="dot" style={`background:${cardAccent(status)}`}></span>
        <strong>{professionalOptionLabel(tableName, cols.status?.key, status, $editorCatalog.language)}</strong>
        <span>({count})</span>
      </header>
      <div class="kanban-list">
        {#each rows as row}
          <button class="kanban-card" onclick={() => openRecordDetail(row.id as RecordIdString)}>
            <strong>{cols.title ? formatColumnValue(row.values[cols.title.key], cols.title, referenceCache, { tableName, locale: $editorCatalog.language }) : row.id}</strong>
            {#if cols.amount}
              <span class="money">{formatAmountValue(row.values[cols.amount.key])}</span>
            {/if}
            <div class="kanban-meta">
              {#if cols.secondary}
                <span>{formatColumnValue(row.values[cols.secondary.key], cols.secondary, referenceCache, { tableName, locale: $editorCatalog.language })}</span>
              {/if}
              {#if cols.date}<span>{formatColumnValue(row.values[cols.date.key], cols.date, referenceCache, { tableName, locale: $editorCatalog.language })}</span>{/if}
            </div>
          </button>
        {/each}
      </div>
    </section>
  {/each}
</div>

<style>
  .kanban {
    display: flex;
    gap: 14px;
    flex: 1;
    align-items: flex-start;
    overflow: auto;
    padding: 16px 20px;
    background: var(--bg);
  }

  .kanban-col {
    width: 240px;
    flex-shrink: 0;
  }

  .kanban-col header {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 10px;
  }

  .kanban-col header strong {
    color: var(--text-1);
    font-size: 13px;
  }

  .kanban-col header span:last-child {
    color: var(--text-3);
    font-size: 11px;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .kanban-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .kanban-card {
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    text-align: left;
    box-shadow: 0 1px 4px rgba(0, 0, 0, .05);
  }

  .kanban-card:hover {
    box-shadow: 0 8px 24px rgba(0, 0, 0, .1);
    transform: translateY(-1px);
  }

  .kanban-card strong {
    display: block;
    margin-bottom: 6px;
    color: var(--text-1);
    font-size: 13px;
    font-weight: 700;
    line-height: 1.4;
  }

  .money {
    display: block;
    margin-bottom: 8px;
    color: var(--seed-strong);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .kanban-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    color: var(--text-3);
    font-size: 11px;
  }
</style>
