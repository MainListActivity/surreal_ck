<script lang="ts">
  import { listClaimFiles, getClaimFile } from "./retention-claim-files";
  import { onDestroy } from "svelte";
  import { authFetch } from "../../lib/api";
  import { downloadFile } from "../../lib/download-file";
  import { caseWorkbenchCatalog } from "../../lib/i18n/case-workbench";
  import { getSurreal } from "../../lib/surreal";
  let { slug }: { slug: string } = $props();
  const copy = $derived($caseWorkbenchCatalog.messages);
  let files = $state<{ id: string; name: string }[] | null>(null);
  let more = $state(false);
  let failed = $state(false);
  let busy = $state(false);
  const abort = new AbortController();
  onDestroy(() => abort.abort());

  async function load(next = false) {
    if (busy) return;
    busy = true;
    failed = false;
    if (!next) { files = null; more = false; }
    try {
      const page = await listClaimFiles(getSurreal(), next ? files?.at(-1)?.id : undefined);
      if (!abort.signal.aborted) {
        files = next ? [...(files ?? []), ...page.files] : page.files;
        more = page.more;
      }
    } catch { failed = true; } finally { busy = false; }
  }

  async function save(file: { id: string; name: string }) {
    if (busy) return;
    failed = false;
    busy = true;
    try {
      const blob = await getClaimFile(slug, file.id, abort.signal, authFetch);
      if (!abort.signal.aborted) downloadFile(blob, file.name);
    } catch { failed = true; } finally { busy = false; }
  }
</script>

<section aria-label={copy.claimFiles}>
  <h2>{copy.claimFiles}</h2>
  <p>{copy.claimFilesHint}</p>
  <button type="button" disabled={busy} onclick={() => load()}>{copy.loadClaimFiles}</button>
  {#if failed}<p role="alert">{copy.claimFilesFailed}</p>{/if}
  {#if files}
    {#if files.length}
      <ul>{#each files as file (file.id)}
        <li><button type="button" disabled={busy} onclick={() => save(file)}>{file.name}</button></li>
      {/each}</ul>
      {#if more}<button type="button" disabled={busy} onclick={() => load(true)}>{copy.moreClaimFiles}</button>{/if}
    {:else}<p>{copy.noClaimFiles}</p>{/if}
  {/if}
</section>
