<script lang="ts">
  import { onDestroy } from "svelte";
  import { authFetch } from "../lib/api";
  import { saveBusinessArchive } from "../lib/save-business-archive";

  let { slug, english }: { slug: string; english: boolean } = $props();
  let busy = $state(false);
  let failed = $state(false);
  let needsPicker = $state(false);
  const abort = new AbortController();
  onDestroy(() => abort.abort());
  async function download() {
    if (busy) return;
    busy = true;
    failed = false;
    needsPicker = false;
    try {
      await saveBusinessArchive(() => authFetch(`/api/workspaces/${encodeURIComponent(slug)}/business-export`, {
        credentials: "omit", cache: "no-store", signal: abort.signal,
      }), abort.signal);
    } catch (error) {
      needsPicker = error instanceof Error && error.message === "export-needs-file-picker";
      failed = true;
    } finally { busy = false; }
  }
</script>

<p>{english
  ? "Shared business records, worksheet data, registered claim files and SHA-256 manifest (TAR). Excludes meetings, private chats and external files. Save securely."
  : "包含共享业务记录、工作表数据、申报附件原件和 SHA-256 清单（TAR）。不含会议、私人对话及外链文件。请安全保管。"}</p>
<button class="ghost-btn" type="button" disabled={busy} onclick={download}>
  {busy ? (english ? "Exporting…" : "导出中…") : (english ? "Export business data" : "导出业务数据")}
</button>
{#if needsPicker}
  <p role="alert">{english
    ? "This archive exceeds the 128 MiB browser limit. Open this workspace in desktop Chrome or Edge with streaming file saving enabled, select Export business data and choose a save location. If unavailable, contact support to preserve access and arrange a secure export."
    : "导出包超过当前浏览器的 128 MiB 上限。请用支持流式保存的桌面版 Chrome 或 Edge 打开此工作区，点击「导出业务数据」并选择保存位置。如无法使用，请联系支持保留导出权限并安排安全交付。"}</p>
{:else if failed}<p role="alert">{english
  ? "Export did not finish. Pause edits and retry in a desktop browser. Contact support to preserve access if it still fails."
  : "导出未完成。请暂停编辑并用桌面浏览器重试；如仍失败，请联系支持保留导出权限。"}</p>{/if}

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
