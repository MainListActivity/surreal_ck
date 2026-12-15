<script lang="ts">
  import { onDestroy } from "svelte";
  import { authFetch } from "../lib/api";
  import { saveBusinessArchive } from "../lib/save-business-archive";

  let { slug, name, english }: { slug: string; name: string; english: boolean } = $props();
  let busy = $state(false);
  let result = $state<"download" | "saved" | "cancelled" | "limit" | "needs-picker" | "failed" | null>(null);
  const abort = new AbortController();
  onDestroy(() => abort.abort());
  async function download(browserOnly = false) {
    if (busy) return;
    busy = true;
    result = null;
    try {
      result = await saveBusinessArchive(() => authFetch(`/api/workspaces/${encodeURIComponent(slug)}/business-export`, {
        credentials: "omit", cache: "no-store", signal: abort.signal,
      }), abort.signal, name || slug, browserOnly ? {} : undefined);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") result = "cancelled";
      else if (error instanceof Error && error.message === "export-needs-file-picker") result = "needs-picker";
      else if (error instanceof Error && error.message === "export-busy") result = "limit";
      else result = "failed";
    } finally { busy = false; }
  }
</script>

<p>{english
  ? "Shared business records, worksheet data, registered claim files and SHA-256 manifest (TAR). Excludes meetings, private chats and external files. Save securely."
  : "包含共享业务记录、工作表数据、申报附件原件和 SHA-256 清单（TAR）。不含会议、私人对话及外链文件。请安全保管。"}</p>
<button class="ghost-btn" type="button" disabled={busy} onclick={() => download()}>
  {busy ? (english ? "Exporting…" : "导出中…") : (english ? "Export business data" : "导出业务数据")}
</button>
{#if (result === "failed" || result === "cancelled") && "showSaveFilePicker" in window}
  <button class="ghost-btn" type="button" onclick={() => download(true)}>
    {english ? "Use browser downloads instead (128 MiB max)" : "改用浏览器下载（最多 128 MiB）"}
  </button>
{/if}
<p>{english
  ? "Leaving this page stops an unfinished export. Return here to start again."
  : "离开本页会中断尚未完成的导出，返回后需重新导出。"}</p>
{#if result === "download"}
  <p role="status">{english ? "Export complete. Check your browser’s downloads to confirm the file was saved." : "导出完成，已交给浏览器下载。请在下载列表中确认文件已保存。"}</p>
{:else if result === "saved"}
  <p role="status">{english ? "Export complete. File saved." : "导出完成，文件已保存。"}</p>
{:else if result === "cancelled"}
  <p role="status">{english ? "Export cancelled." : "导出已取消。"}</p>
{:else if result === "limit"}
  <p role="alert">{english ? "An export is running or was just requested. Wait a minute, then try again." : "正在导出或刚申请过导出，请稍候 1 分钟再试。"}</p>
{:else if result === "needs-picker"}
  <p role="alert">{english
    ? "This archive exceeds the 128 MiB browser limit. Open this workspace in desktop Chrome or Edge with streaming file saving enabled, select Export business data and choose a save location. If unavailable, contact support to preserve access and arrange a secure export."
    : "导出包超过当前浏览器的 128 MiB 上限。请用支持流式保存的桌面版 Chrome 或 Edge 打开此工作区，点击「导出业务数据」并选择保存位置。如无法使用，请联系支持保留导出权限并安排安全交付。"}</p>
{:else if result === "failed"}<p role="alert">{english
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
