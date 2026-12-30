<script lang="ts">
  import { getWebRuntimeConfig } from "../runtime-config";
  import PaperAssignments from "./PaperAssignments.svelte";
  import PaperClaim from "./PaperClaim.svelte";
  import { apiNotice, notifyQuota } from "../lib/quota/rejection";
  import { localeTag } from "../lib/i18n/locale";
  import { claimsTokensCatalog } from "../lib/i18n/claims-tokens";
  import { shellCatalog } from "../lib/i18n/shell";
  import { handleOverlayClick, modalDialog } from "../lib/modal-dialog";
  import { Copy, Download, Link2, X } from "@lucide/svelte";
  import { untrack } from "svelte";
  import { getToken } from "../lib/auth";
  import { getSurreal } from "../lib/surreal";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import { claimsPortalPath } from "../lib/route";

  const tokenCopy = $derived($claimsTokensCatalog.messages);
  const language = $derived($claimsTokensCatalog.language);

  let { onclose, onupdated, layout = "modal" }: { onclose?: () => void; onupdated?: () => void; layout?: "modal" | "page" } = $props();

  type RosterRow = {
    id: string;
    name: string;
    identity_code: string;
  };

  type TokenRow = {
    id: string;
    rosterId: string;
    status: string;
    openedAt: string | null;
    createdAt: string | null;
  };

  let paperRow = $state("");
  let busy = $state(false);
  let loadingList = $state(false);
  let error = $state<string | null>(null);
  let loadedForDb = $state("");
  let roster = $state<RosterRow[]>([]);
  let tokens = $state<TokenRow[]>([]);
  let lastPlaintext = $state<string | null>(null);
  let lastPath = $state<string | null>(null);
  let lastRosterId = $state<string | null>(null);
  let selectedIds = $state<string[]>([]);
  let status = $state("");
  let refreshSeq = 0;
  let activeRefreshDb = "";

  const workspace = $derived(getCurrentWorkspace());
  const currentDb = $derived(workspace?.dbName ?? "");
  const connectionState = $derived(getConnectionState());
  const tokenEndpoint = $derived(workspace?.slug
    ? `${apiBase()}/api/workspaces/${encodeURIComponent(workspace.slug)}/claims-portal/tokens`
    : "");
  const isInitialLoading = $derived(
    !error && roster.length === 0 && (loadingList || !currentDb || loadedForDb !== currentDb),
  );

  class LinkRequestError extends Error {}

  function apiBase(): string {
    return getWebRuntimeConfig()?.apiBaseUrl?.replace(/\/+$/, "") ?? "";
  }

  function recordId(value: unknown): string {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "toString" in value) return String(value);
    return "";
  }

  async function loadRoster(): Promise<RosterRow[]> {
    const db = getSurreal();
    const rows = await db.query<{ id: unknown; name?: unknown; identity_code?: unknown }>(
      `SELECT id, name, identity_code FROM creditor_roster
        WHERE employee_claim_id = NONE AND transfer_identity_pending != true ORDER BY name ASC;`,
    );
    return (rows ?? []).flatMap((row) => {
      const id = recordId(row.id);
      if (!id || typeof row.name !== "string" || typeof row.identity_code !== "string") return [];
      return [{ id, name: row.name, identity_code: row.identity_code }];
    });
  }

  async function loadTokens(): Promise<TokenRow[]> {
    const bearer = getToken();
    if (!tokenEndpoint || !bearer) return [];
    const res = await fetch(tokenEndpoint, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      throw new LinkRequestError((language === "zh" && body?.error?.message) || tokenCopy.apiFailure(tokenCopy.loadFailed, res.status));
    }
    const body = await res.json() as { tokens?: TokenRow[] };
    return body.tokens ?? [];
  }

  async function refresh() {
    const targetDb = workspace?.dbName ?? "";
    if (!targetDb) return;
    const seq = ++refreshSeq;
    activeRefreshDb = targetDb;
    busy = true;
    loadingList = true;
    error = null;
    try {
      const [nextRoster, nextTokens] = await Promise.all([loadRoster(), loadTokens()]);
      if (seq === refreshSeq && (workspace?.dbName ?? "") === targetDb) {
        roster = nextRoster;
        tokens = nextTokens;
        loadedForDb = targetDb;
      }
    } catch (cause) {
      if (seq === refreshSeq && (workspace?.dbName ?? "") === targetDb) {
        error = cause instanceof Error && (language === "zh" || cause instanceof LinkRequestError) ? cause.message : tokenCopy.loadError;
      }
    } finally {
      if (seq === refreshSeq) {
        activeRefreshDb = "";
        loadingList = false;
        busy = false;
      }
    }
  }

  async function mint(rosterId: string) {
    const slug = workspace?.slug;
    const targetDb = workspace?.dbName ?? "";
    const bearer = getToken();
    if (!slug || !tokenEndpoint || !bearer || busy) return;
    busy = true;
    error = null;
    lastPlaintext = null;
    lastPath = null;
    lastRosterId = rosterId;
    try {
      const res = await fetch(tokenEndpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ rosterId }),
      });
      const body = await res.json() as {
        tokenPlaintext?: string;
        portalPath?: string;
        error?: { message?: string; code?: string };
      };
      if (!res.ok) {
        notifyQuota(apiNotice(body));
        error = (language === "zh" && body.error?.message) || tokenCopy.apiFailure(tokenCopy.issueFailed, res.status);
        return;
      }
      lastPlaintext = body.tokenPlaintext ?? null;
      lastPath = body.portalPath ?? (body.tokenPlaintext ? claimsPortalPath(slug, body.tokenPlaintext) : null);
      const nextTokens = await loadTokens();
      if ((workspace?.dbName ?? "") === targetDb) tokens = nextTokens;
    } catch (cause) {
      error = cause instanceof Error && (language === "zh" || cause instanceof LinkRequestError) ? cause.message : tokenCopy.issueError;
    } finally {
      busy = false;
    }
  }

  async function downloadBatch() {
    const targetDb = workspace?.dbName ?? "";
    const bearer = getToken();
    if (busy || !tokenEndpoint || !bearer || selectedIds.length === 0 || selectedIds.length > 500) return;
    busy = true;
    error = null;
    status = "";
    lastPlaintext = null;
    lastPath = null;
    try {
      const res = await fetch(`${tokenEndpoint}:batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ rosterIds: selectedIds }),
        cache: "no-store",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        notifyQuota(apiNotice(body));
        throw new LinkRequestError((language === "zh" && body?.error?.message) || tokenCopy.apiFailure(tokenCopy.batchFailed, res.status));
      }
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "claims-portal-links.csv";
      link.click();
      URL.revokeObjectURL(url);
      selectedIds = [];
      status = tokenCopy.downloadStarted;
      const nextTokens = await loadTokens();
      if ((workspace?.dbName ?? "") === targetDb) tokens = nextTokens;
    } catch (cause) {
      error = cause instanceof Error && (language === "zh" || cause instanceof LinkRequestError) ? cause.message : tokenCopy.batchError;
    } finally {
      busy = false;
    }
  }

  async function revoke(existing: TokenRow) {
    const targetDb = workspace?.dbName ?? "";
    const bearer = getToken();
    if (busy || !tokenEndpoint || !bearer || !window.confirm(tokenCopy.confirmRevoke)) return;
    busy = true;
    error = null;
    status = "";
    if (lastRosterId === existing.rosterId) {
      lastPlaintext = null;
      lastPath = null;
    }
    try {
      const res = await fetch(`${tokenEndpoint}/${encodeURIComponent(existing.id)}`, {
        method: "DELETE", headers: { Authorization: `Bearer ${bearer}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        notifyQuota(apiNotice(body));
        throw new LinkRequestError((language === "zh" && body?.error?.message) || tokenCopy.apiFailure(tokenCopy.revokeFailed, res.status));
      }
      status = tokenCopy.revoked;
      const nextTokens = await loadTokens();
      if ((workspace?.dbName ?? "") === targetDb) tokens = nextTokens;
    } catch (cause) {
      error = cause instanceof Error && (language === "zh" || cause instanceof LinkRequestError) ? cause.message : tokenCopy.revokeError;
    } finally {
      busy = false;
    }
  }

  async function copyText(value: string) {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      error = tokenCopy.copyFailed;
    }
  }

  function tokenForRoster(rosterId: string): TokenRow | undefined {
    return tokens.find((item) => item.rosterId === rosterId);
  }

  $effect(() => {
    const db = workspace?.dbName ?? "";
    const connected = connectionState === "open";
    untrack(() => {
      if (loadedForDb && loadedForDb !== db) {
        paperRow = "";
        roster = [];
        tokens = [];
        selectedIds = [];
        lastPlaintext = null;
        lastPath = null;
        lastRosterId = null;
        status = "";
        error = null;
        loadedForDb = "";
      }
      if (activeRefreshDb && activeRefreshDb !== db) {
        refreshSeq += 1;
        activeRefreshDb = "";
        loadingList = false;
        busy = false;
      }
      if (!db || !connected) return;
      if (loadedForDb === db || busy) return;
      void refresh();
    });
  });
</script>

{#snippet content()}
    <header class="header">
      <div class="title-wrap">
        <Link2 size={18} />
        <h2 id="claims-token-title">{tokenCopy.title}</h2>
      </div>
      {#if layout !== "page"}
        <button type="button" class="icon-btn" aria-label="{tokenCopy.close}" disabled={busy} onclick={() => onclose?.()}>
          <X size={16} />
        </button>
      {/if}
    </header>

    <p class="hint">
      {tokenCopy.help}
    </p>

    {#if lastPlaintext && lastPath}
      <div class="once" role="status">
        <strong>{tokenCopy.copyNow}</strong>
        <code>{typeof window !== "undefined" ? `${window.location.origin}${lastPath}` : lastPath}</code>
        <button
          type="button"
          class="secondary"
          onclick={() => void copyText(`${window.location.origin}${lastPath}`)}
        >
          <Copy size={14} />{tokenCopy.copyLink}
        </button>
      </div>
    {/if}

    {#if error}
      <div class="status error" role="alert">
        <span>{error}</span>
        <button type="button" class="secondary" disabled={busy} onclick={() => void refresh()}>{$shellCatalog.messages.retry}</button>
      </div>
    {/if}
    {#if status}<p role="status">{status}</p>{/if}
    <button type="button" class="secondary" disabled={busy || selectedIds.length === 0 || selectedIds.length > 500} onclick={() => void downloadBatch()}>
      <Download size={14} />{tokenCopy.batchCount(selectedIds.length, 500)}
    </button>

    {#if workspace?.slug && workspace.role==="admin" && layout==="page" && loadedForDb===currentDb}
      {#key currentDb}
        <PaperAssignments slug={workspace.slug} selected={selectedIds} onassigned={()=>selectedIds=[]} />
      {/key}
    {/if}
    <div class="list" aria-busy={loadingList || busy}>
      {#if isInitialLoading}
        <p class="loading" role="status">{tokenCopy.loadingRoster}</p>
      {:else if roster.length > 0}
        {#each roster as row (row.id)}
          {@const existing = tokenForRoster(row.id)}
          <div class="row">
            <div>
              <label>
                <input type="checkbox" bind:group={selectedIds} value={row.id} disabled={busy} />
                <strong>{row.name}</strong>
              </label>
              <small>{row.identity_code}</small>
              {#if existing}
                <span class="badge">{existing.status}{existing.openedAt ? tokenCopy.opened : ""}</span>
              {/if}
            </div>
            <div class="actions">
              {#if existing?.status === "active"}
                <button type="button" class="secondary" disabled={busy} onclick={() => void revoke(existing)}>{tokenCopy.revoke}</button>
              {/if}
              <button type="button" class="primary" disabled={busy} onclick={() => void mint(row.id)}>
                {existing?.status === "active" ? tokenCopy.reissue : tokenCopy.issue}
              </button>
              {#if workspace?.role === "admin" && layout === "page" && loadedForDb === currentDb}
                <button type="button" class="secondary" disabled={busy} aria-expanded={paperRow === row.id}
                  onclick={() => { paperRow = paperRow === row.id ? "" : row.id; }}>{tokenCopy.paper}</button>
              {/if}
            </div>
          </div>
          {#if paperRow === row.id && workspace?.role === "admin" && loadedForDb === currentDb && layout === "page"}
            {#key currentDb}
              <PaperClaim {row} slug={workspace.slug} endpoint={tokenEndpoint.replace(/tokens$/, "paper")} onsubmitted={onupdated} />
            {/key}
          {/if}
        {/each}
      {:else if !error}
        <p class="empty">{tokenCopy.emptyRoster}</p>
      {/if}
    </div>
{/snippet}

{#if layout === "page"}
  <section class="dialog page-layout" aria-labelledby="claims-token-title" lang={localeTag(language)}>
    {@render content()}
  </section>
{:else}
<div class="overlay" role="presentation" onclick={(event) => handleOverlayClick(event, busy, onclose)}>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    use:modalDialog={{ onescape: () => !busy && onclose?.() }}
    aria-labelledby="claims-token-title" lang={localeTag(language)}
  >
    {@render content()}
  </div>
</div>
{/if}

<style>
  .dialog.page-layout {
    width: 100%;
    max-width: none;
    max-height: none;
    overflow: visible;
    box-shadow: none;
    border: 1px solid var(--border);
  }

  .overlay {
    position: fixed;
    inset: 0;
    background: rgba(15, 23, 42, 0.45);
    display: grid;
    place-items: center;
    z-index: 80;
    padding: 24px;
  }
  .dialog {
    width: min(640px, 100%);
    max-height: min(80vh, 720px);
    overflow: auto;
    background: var(--surface);
    color: var(--text-1);
    border-radius: 16px;
    box-shadow: 0 24px 64px rgba(15, 23, 42, 0.28);
    padding: 20px 22px 22px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h2 {
    margin: 0;
    font-size: 1.1rem;
  }
  .hint {
    color: var(--text-2);
    font-size: 0.9rem;
  }
  .once {
    display: grid;
    gap: 8px;
    padding: 12px;
    border-radius: 12px;
    background: var(--success-bg);
    border: 1px solid #a7f3d0;
  }
  code {
    word-break: break-all;
    font-size: 0.85rem;
  }
  .list {
    display: grid;
    gap: 10px;
    margin-top: 12px;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    overflow-wrap: anywhere;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .row small {
    display: block;
    color: var(--text-2);
  }
  .actions {
    flex-wrap: wrap;
    display: flex;
    gap: 6px;
  }
  .badge {
    display: inline-block;
    margin-top: 4px;
    font-size: 0.75rem;
    color: var(--primary);
  }
  .loading,
  .empty {
    color: var(--text-2);
  }
  .status.error {
    background: var(--error-bg);
    color: var(--error);
    padding: 10px 12px;
    border-radius: 10px;
  }
  button {
    border: 0;
    border-radius: 10px;
    padding: 8px 12px;
    font: inherit;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .primary {
    background: var(--primary);
    color: #fff;
  }
  .secondary {
    background: var(--border);
  }
  .icon-btn {
    background: transparent;
    padding: 6px;
  }
  button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
</style>
