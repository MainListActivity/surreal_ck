<script lang="ts">
  import { onDestroy } from "svelte";
  import { prepareBusinessExportSession } from "../lib/business-export-session";
  import { getToken, refresh } from "../lib/auth";
  import { authFetch } from "../lib/api";
  import { ArchiveSaveError, archiveSaveMessage, saveBusinessArchive } from "../lib/save-business-archive";

  let { slug, dbName, name, english, currentWorkspace }: {
    slug: string; dbName: string; name: string; english: boolean;
    currentWorkspace: () => { slug?: string; dbName?: string } | null;
  } = $props();
  let busy = $state(false);
  let result = $state<Awaited<ReturnType<typeof saveBusinessArchive>> | ArchiveSaveError["kind"] | null>(null);
  const abort = new AbortController();
  onDestroy(() => abort.abort());
  async function download() {
    if (busy) return;
    busy = true;
    result = null;
    try {
      const target = slug;
      const prepare = prepareBusinessExportSession({ slug: target, dbName, signal: abort.signal,
        current: currentWorkspace, getToken, renew: () => refresh({ force: true }) });
      result = await saveBusinessArchive(() => prepare(() => authFetch(`/api/workspaces/${encodeURIComponent(target)}/business-export`, {
          credentials: "omit", cache: "no-store", signal: abort.signal,
          headers: { "x-workspace-export-format": "2" },
        })), abort.signal, name || target);
    } catch (error) {
      if (abort.signal.aborted) return;
      result = error instanceof ArchiveSaveError ? error.kind : "interrupted";
    } finally { busy = false; }
  }
</script>

<p>{english
  ? "Shared business records, worksheet data, registered claim files and SHA-256 manifest (TAR). Excludes meetings, private chats and external files. Save securely."
  : "包含共享业务记录、工作表数据、申报附件原件和 SHA-256 清单（TAR）。不含会议、私人对话及外链文件。请安全保管。"}</p>
<button class="ghost-btn" type="button" disabled={busy} onclick={() => download()}>
  {busy ? (english ? "Exporting…" : "导出中…") : (english ? "Export business data" : "导出业务数据")}
</button>
<p>{english
  ? "Leaving this page stops an unfinished export. Return here to start again."
  : "离开本页会中断尚未完成的导出，返回后需重新导出。"}</p>
{#if result}
  <p role={result === "download" || result === "saved" || result === "cancelled" ? "status" : "alert"}>{archiveSaveMessage(result, english)}</p>
{/if}

<style>
  .ghost-btn {
    box-sizing: border-box;
    min-width: 44px;
    min-height: 44px;
    max-width: 100%;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    color: var(--text-2);
    font-size: 13px;
    font-weight: 600;
    white-space: normal;
    cursor: pointer;
  }
  .ghost-btn:disabled {
    cursor: not-allowed;
    opacity: .55;
  }
</style>
