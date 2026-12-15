<script lang="ts">
  import { onDestroy } from "svelte";
  import { authFetch } from "../lib/api";
  import { saveBusinessArchive } from "../lib/save-business-archive";

  let { slug, english }: { slug: string; english: boolean } = $props();
  let busy = $state(false);
  let failed = $state(false);
  const abort = new AbortController();
  onDestroy(() => abort.abort());
  async function download() {
    if (busy) return;
    busy = true;
    failed = false;
    try {
      await saveBusinessArchive(() => authFetch(`/api/workspaces/${encodeURIComponent(slug)}/business-export`, {
        credentials: "omit", cache: "no-store", signal: abort.signal,
      }), abort.signal);
    } catch { failed = true; } finally { busy = false; }
  }
</script>

<p>{english
  ? "Shared business records, worksheet data, registered claim files and SHA-256 manifest (TAR). Excludes meetings, private chats and external files. Save securely."
  : "包含共享业务记录、工作表数据、申报附件原件和 SHA-256 清单（TAR）。不含会议、私人对话及外链文件。请安全保管。"}</p>
<button class="ghost-btn" type="button" disabled={busy} onclick={download}>
  {busy ? (english ? "Exporting…" : "导出中…") : (english ? "Export business data" : "导出业务数据")}
</button>
{#if failed}<p role="alert">{english
  ? "Export did not finish. Pause edits and retry in a desktop browser. Contact support to preserve access if it still fails."
  : "导出未完成。请暂停编辑并用桌面浏览器重试；如仍失败，请联系支持保留导出权限。"}</p>{/if}
