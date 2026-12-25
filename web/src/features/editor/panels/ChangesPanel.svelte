<script lang="ts">
  import { History } from "@lucide/svelte";
  import { tracksRecordHistory } from "@surreal-ck/shared/workbook-system-specs";
  import EmptyState from "../../../components/EmptyState.svelte";
  import { downloadFile } from "../../../lib/download-file";
  import { editorStore, isDraftRowId } from "../../../lib/editor-store.svelte";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import {
    buildRecordHistoryCsv, historyActor, historyColumn, historyValue, loadFullRecordHistory, loadRecordHistory,
    type RecordHistoryEntry,
  } from "../../../lib/record-history";
  import { getSurreal } from "../../../lib/surreal";
  import { editorUi } from "../lib/editor-ui.svelte";

  const PAGE = 20;
  const copy = $derived($editorCatalog.messages.history);
  const labels = $derived(new Map(editorStore.columns.map((column) => [column.key, column.label])));
  const row = $derived(editorStore.rows.find((item) => item.id === editorUi.selectedRowId) ?? null);
  const recordId = $derived(row && !isDraftRowId(row.id) ? row.id : null);
  const tracked = $derived(recordId !== null && tracksRecordHistory(recordId.split(":")[0] ?? ""));
  const formatTime = $derived(new Intl.DateTimeFormat($editorCatalog.language === "zh" ? "zh-CN" : "en-US",
    { dateStyle: "medium", timeStyle: "medium" }));

  let entries = $state<RecordHistoryEntry[]>([]);
  let shown = $state<string | null>(null);
  let more = $state(false);
  let phase = $state<"loading" | "ready" | "failed">("loading");
  let exporting = $state(false);
  let exportFailed = $state(false);
  let request = 0;

  async function load(id: string, limit: number) {
    const current = ++request;
    phase = "loading";
    try {
      const rows = await loadRecordHistory(getSurreal(), id, { limit: limit + 1 });
      if (current !== request) return;
      entries = rows.slice(0, limit);
      more = rows.length > limit;
      shown = id;
      phase = "ready";
    } catch {
      if (current === request) phase = "failed";
    }
  }

  // 换行、本人保存或他人的实时更新都会替换行对象，随之重新读取历史。
  $effect(() => {
    void row;
    const id = recordId;
    exportFailed = false;
    if (id && tracked) void load(id, PAGE);
    else request += 1;
  });

  async function exportHistory() {
    const id = recordId;
    if (!id || exporting) return;
    exporting = true;
    exportFailed = false;
    try {
      const all = await loadFullRecordHistory(getSurreal(), id);
      downloadFile(new Blob([buildRecordHistoryCsv(id, all, labels, copy)], { type: "text/csv;charset=utf-8" }),
        `${copy.fileName}-${id}.csv`);
    } catch {
      exportFailed = true;
    } finally {
      exporting = false;
    }
  }
</script>

{#if !recordId}
  <EmptyState icon={History} title={$editorCatalog.messages.recentChanges} desc={copy.selectRow} />
{:else if !tracked}
  <EmptyState icon={History} title={$editorCatalog.messages.recentChanges} desc={copy.unsupported} />
{:else if phase === "failed"}
  <p class="note" role="alert">{copy.failed}</p>
  <button class="ghost-btn" onclick={() => load(recordId, PAGE)}>{copy.retry}</button>
{:else if shown !== recordId}
  <p class="note" role="status">{copy.loading}</p>
{:else if !entries.length}
  <EmptyState icon={History} title={$editorCatalog.messages.recentChanges} desc={copy.empty} />
{:else}
  <button class="ghost-btn" onclick={exportHistory} disabled={exporting}>{exporting ? copy.exporting : copy.export}</button>
  {#if exportFailed}<p class="note" role="alert">{copy.exportFailed}</p>{/if}
  <ol class="history">
    {#each entries as entry (entry.id)}
      <li>
        <strong>{historyActor(entry, copy)}</strong>
        <span>{copy.kinds[entry.kind]}</span>
        <small><time datetime={entry.at}>{formatTime.format(new Date(entry.at))}</time> · {copy.sources[entry.source]}</small>
        {#if entry.changes.length}
          <dl>
            {#each entry.changes as change (change.field)}
              <dt>{historyColumn(change.field, labels, copy)}</dt>
              <dd>
                <del>{historyValue(change.before, copy)}</del>
                {#if entry.kind !== "delete"}<span aria-hidden="true">→</span> <ins>{historyValue(change.after, copy)}</ins>{/if}
              </dd>
            {/each}
          </dl>
        {:else if entry.kind === "update"}
          <small>{copy.otherColumns}</small>
        {/if}
      </li>
    {/each}
  </ol>
  {#if more}
    <button class="ghost-btn" onclick={() => load(recordId, entries.length + PAGE)} disabled={phase === "loading"}>{copy.more}</button>
  {/if}
{/if}

<style>
  .history { display: grid; gap: 12px; margin: 12px 0; padding: 0; list-style: none; }
  .history li { padding-bottom: 12px; border-bottom: 1px solid var(--border); color: var(--text-1); font-size: 13px; }
  .history small { display: block; margin-top: 2px; color: var(--text-3); font-size: 12px; }
  .history dl { display: grid; gap: 4px; margin: 8px 0 0; }
  .history dt { color: var(--text-3); font-size: 12px; }
  .history dd { margin: 0 0 4px; overflow-wrap: anywhere; }
  .history del { color: var(--text-3); }
  .history ins { font-weight: 600; text-decoration: none; }
  .note { color: var(--text-3); font-size: 12px; }
</style>
