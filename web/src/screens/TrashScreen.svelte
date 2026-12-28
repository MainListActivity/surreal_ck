<script lang="ts">
  import { untrack } from "svelte";
  import { ArchiveRestore, Lock, RefreshCw } from "@lucide/svelte";
  import { shellCatalog } from "../lib/i18n/shell";
  import { workbooksStore } from "../lib/workbooks.svelte";
  import { isWorkspaceAdmin } from "../lib/permissions.svelte";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";

  let loading = $state(true);
  let restoring = $state<string | null>(null);
  let loadedForDb = $state("");
  const admin = $derived(isWorkspaceAdmin());
  const copy = $derived($shellCatalog.messages.pages);
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");

  async function refreshTrash() {
    if (!admin) {
      loading = false;
      return;
    }
    const targetDb = workspaceDb;
    loading = true;
    try {
      await workbooksStore.listTrash();
      if (workspaceDb === targetDb && !workbooksStore.error) loadedForDb = targetDb;
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (!admin) {
      loading = false;
      return;
    }
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      if (loadedForDb === db) return;
      void refreshTrash();
    });
  });

  async function restore(id: string) {
    restoring = id;
    const ok = await workbooksStore.restore(id);
    restoring = null;
    if (!ok) window.alert(workbooksStore.error ?? copy.trashRestoreFailed);
  }

  function formatExpiry(value?: string) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? value : date.toLocaleDateString();
  }
</script>

<section class="trash-screen" aria-labelledby="trash-title">
  <header>
    <div>
      <h1 id="trash-title">{copy.trashTitle}</h1>
      <p>{copy.trashDesc}</p>
    </div>
    {#if admin}<button class="refresh" type="button" disabled={loading} onclick={() => void refreshTrash()} aria-label={$shellCatalog.messages.refreshNotifications}><RefreshCw size={16} /></button>{/if}
  </header>

  {#if !admin}
    <div class="empty"><Lock size={20} /><p>{copy.trashAdminOnly}</p></div>
  {:else if loading}
    <div class="empty"><RefreshCw class="spin" size={20} /><p>{$shellCatalog.messages.loadingPage}</p></div>
  {:else if workbooksStore.error}
    <div class="empty error" role="alert">
      <p>{workbooksStore.error}</p>
      <button class="refresh" type="button" onclick={() => void refreshTrash()}>{$shellCatalog.messages.retry}</button>
    </div>
  {:else if workbooksStore.trashWorkbooks.length === 0}
    <div class="empty"><ArchiveRestore size={20} /><p>{copy.trashEmpty}</p></div>
  {:else}
    <ul>
      {#each workbooksStore.trashWorkbooks as workbook (workbook.id)}
        <li>
          <div><strong>{workbook.name}</strong><small>{workbook.trashExpiresAt ? `${copy.trashDesc} ${formatExpiry(workbook.trashExpiresAt)}` : copy.trashDesc}</small></div>
          <button type="button" disabled={restoring === workbook.id} onclick={() => void restore(workbook.id)}>
            {#if restoring === workbook.id}<RefreshCw class="spin" size={15} />{:else}<ArchiveRestore size={15} />{/if}
            {copy.trashRestore}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .trash-screen { flex: 1; min-width: 0; overflow: auto; padding: 32px; background: var(--bg); color: var(--text-1); }
  :global(.dark) .trash-screen {
    --bg: var(--ink);
    --surface: var(--ink-2);
    --text-1: var(--ink-foreground);
    --text-2: var(--soft);
    --border: var(--text-3);
  }
  header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 24px; }
  h1 { margin: 0 0 8px; font-size: 24px; color: var(--text-1); }
  p { margin: 0; max-width: 720px; color: var(--text-2); line-height: 1.5; }
  .refresh, li button { display: inline-flex; align-items: center; gap: 7px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text-1); padding: 8px 12px; cursor: pointer; }
  .empty { display: flex; align-items: center; gap: 10px; padding: 48px 0; color: var(--text-2); }
  ul { display: grid; gap: 10px; max-width: 800px; padding: 0; margin: 0; list-style: none; }
  li { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); }
  li strong, li small { display: block; }
  li small { margin-top: 4px; color: var(--text-2); }
  button:disabled { opacity: .6; cursor: wait; }
  :global(.spin) { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (max-width: 600px) { .trash-screen { padding: 20px 16px; } li { align-items: flex-start; flex-direction: column; overflow-wrap: anywhere; } .refresh { min-height: 44px; min-width: 44px; justify-content: center; } }
</style>
