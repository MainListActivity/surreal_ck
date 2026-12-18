<script lang="ts">
  import type { Snippet } from "svelte";
  import type { WorkspaceListItem } from "@surreal-ck/shared/dto";

  let { workspaces, labels, current, switching = null, checking = null, onchoose, activeMark, loadingMark }: {
    workspaces: WorkspaceListItem[];
    labels: { admin: string; member: string; noWorkspace: string; unverifiable: string; notMember: string; pendingJoin: string };
    current?: { dbName: string; slug?: string } | null;
    switching?: string | null;
    checking?: string | null;
    onchoose: (slug: string) => void;
    activeMark?: Snippet;
    loadingMark?: Snippet;
  } = $props();
</script>

{#each workspaces as ws (ws.slug)}
  {@const active = ws.dbName === current?.dbName && ws.slug === current?.slug}
  {@const inactive = ws.availability === "inactive"}
  <button type="button" class="workspace-row" class:active class:inactive data-workspace-choice={ws.slug} data-available={!ws.availability} aria-current={active ? "true" : undefined}
    disabled={switching !== null || checking === ws.slug || inactive} aria-busy={checking === ws.slug} onclick={() => onchoose(ws.slug)}>
    <span class="check-mark" aria-hidden="true">{#if active}{@render activeMark?.()}{/if}</span>
    <span class="workspace-meta">
      <strong>{ws.name}</strong>
      {#if inactive}
        <small class="state-note">{labels.notMember}</small>
      {:else if ws.availability === "unverifiable"}
        <small class="state-note">{labels.unverifiable}</small>
      {:else if ws.pending}
        <small class="state-note state-pending">{labels.pendingJoin}</small>
      {:else}
        <small>{ws.role === "admin" ? labels.admin : labels.member}</small>
      {/if}
    </span>
    {#if switching === ws.slug}<span class="spin" aria-hidden="true">{@render loadingMark?.()}</span>{/if}
  </button>
{/each}

{#if workspaces.length === 0}<p class="empty">{labels.noWorkspace}</p>{/if}

<style>
  .workspace-row {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 7px;
    padding: 7px 8px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-2);
    text-align: left;
    cursor: pointer;
  }

  .workspace-row:hover:not(:disabled) { background: var(--bg); }
  .workspace-row.active { background: var(--primary-light); color: var(--primary); }
  .workspace-row:disabled { cursor: wait; opacity: .72; }
  .state-pending { color: var(--primary); }

  .check-mark {
    display: grid;
    width: 16px;
    flex-shrink: 0;
    place-items: center;
    color: var(--primary);
  }

  .workspace-meta {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    gap: 2px;
  }

  .workspace-meta strong {
    overflow: hidden;
    color: inherit;
    font-size: 12px;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .workspace-meta small, .empty { color: var(--text-3); }
  .workspace-row.inactive { cursor: default; opacity: .62; }
  .workspace-row.inactive:disabled { cursor: default; }
  .state-note { color: var(--text-3); }
  .workspace-meta small { font-size: 11px; }
  .empty { margin: 0; padding: 7px 8px; font-size: 12px; }

  .spin {
    display: grid;
    place-items: center;
    animation: spin .85s linear infinite;
  }

  @keyframes spin { to { transform: rotate(360deg); } }
</style>
