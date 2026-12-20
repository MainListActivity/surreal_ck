<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { getConnectionState, getCurrentWorkspace } from "../../lib/workspace-store.svelte";
  import {
    OBSERVER_ROLES, OBSERVER_TIME_ZONE, observerPortalPath, type ObserverPublishResult, type ObserverRole,
  } from "@surreal-ck/shared/observer-portal";
  import { formatFor } from "../../lib/i18n/format";
  import { localeTag } from "../../lib/i18n/locale";
  import { observerCatalog } from "../../lib/i18n/observer";
  import { getSurreal } from "../../lib/surreal";
  import {
    ObserverRequestError, issueObserverLink, listObserverAudit, listObserverLinks, loadObserverGeneratedAt,
    publishObserverAggregate, revokeObserverLink, type ManagedObserverLink, type ObserverAuditEvent,
  } from "./observer-api";

  let { slug }: { slug: string } = $props();
  const copy = $derived($observerCatalog.messages);
  const language = $derived($observerCatalog.language);
  const format = $derived(formatFor(language));
  const pageSize = 30;
  let active = false;
  let rows = $state<ManagedObserverLink[]>([]);
  let audit = $state<ObserverAuditEvent[]>([]);
  let auditFor = $state<string | null>(null);
  let auditOffset = $state(0);
  let auditLoading = $state(false);
  let auditError = $state(false);
  let hasMoreAudit = $state(false);
  let generatedAt = $state<string | null>(null);
  let loading = $state(true);
  let loadError = $state(false);
  let loadedForDb = $state("");
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  let asOf = $state(Date.now());
  let action = $state<"issue" | "revoke" | "publish" | null>(null);
  let actionError = $state<"issueUnconfirmed" | "invalidExpiry" | "manageError" | null>(null);
  let publishStatus = $state<ObserverPublishResult["status"] | null>(null);
  let label = $state("");
  let role = $state<ObserverRole>("committee");
  let expires = $state(new Date(Date.now() + 7 * 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 16));
  let issued = $state<{ link: string; code: string } | null>(null);
  let copyStatus = $state<"copied" | "copyFailed" | null>(null);

  onMount(() => {
    active = true;
    return () => { active = false; };
  });

  $effect(() => {
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      if (loadedForDb === db) return;
      void reload();
    });
  });

  async function reload() {
    const targetDb = workspaceDb;
    loading = true;
    loadError = false;
    try {
      const db = getSurreal();
      const [links, timestamp] = await Promise.all([listObserverLinks(db), loadObserverGeneratedAt(db)]);
      if (!active) return;
      rows = links;
      generatedAt = timestamp;
      asOf = Date.now();
      if (workspaceDb === targetDb) loadedForDb = targetDb;
      if (auditFor && !auditLoading) await readHistory(auditFor, 0);
    } catch {
      if (active) loadError = true;
    } finally {
      if (active) loading = false;
    }
  }

  async function readHistory(id: string, offset: number) {
    auditFor = id;
    auditOffset = offset;
    audit = [];
    auditError = false;
    auditLoading = true;
    try {
      const events = await listObserverAudit(getSurreal(), id, offset, pageSize + 1);
      if (!active) return;
      hasMoreAudit = events.length > pageSize;
      audit = events.slice(0, pageSize);
    } catch {
      if (active) auditError = true;
    } finally {
      if (active) auditLoading = false;
    }
  }

  async function issue() {
    if (action || issued) return;
    actionError = null;
    const expiry = new Date(`${expires}:00+08:00`);
    if (!(expiry.getTime() > Date.now())) {
      actionError = "invalidExpiry";
      return;
    }
    action = "issue";
    try {
      const result = await issueObserverLink(slug, { label, role, expires_at: expiry.toISOString() });
      if (!active) return;
      issued = { link: new URL(observerPortalPath(slug, result.token), window.location.origin).href, code: result.access_code };
      label = "";
      await reload();
    } catch (error) {
      if (active) actionError = error instanceof ObserverRequestError && error.code === "observer-invalid-expiry"
        ? "invalidExpiry" : "issueUnconfirmed";
    } finally {
      if (active) action = null;
    }
  }

  async function revoke(id: string) {
    if (action || !window.confirm(copy.revokeConfirm)) return;
    action = "revoke";
    actionError = null;
    try {
      await revokeObserverLink(slug, id);
      if (active) await reload();
    } catch {
      if (active) actionError = "manageError";
    } finally {
      if (active) action = null;
    }
  }

  async function publish() {
    if (action) return;
    action = "publish";
    actionError = null;
    publishStatus = null;
    try {
      const result = await publishObserverAggregate(slug);
      if (!active) return;
      publishStatus = result.status;
      await reload();
    } catch {
      if (active) actionError = "manageError";
    } finally {
      if (active) action = null;
    }
  }

  async function copyValue(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      copyStatus = "copied";
    } catch {
      copyStatus = "copyFailed";
    }
  }
</script>

<section class="panel" lang={localeTag(language)} aria-label={copy.management}>
  <div class="publish">
    <div>
      <h3>{copy.management}</h3>
      <p>{copy.publishHelp}</p>
      {#if generatedAt}
        <p>{copy.generatedAt} <time datetime={generatedAt}>{format.datetime(generatedAt, OBSERVER_TIME_ZONE)}</time></p>
      {:else if !loading && !loadError}
        <p>{copy.noSnapshot}</p>
      {/if}
    </div>
    <button class="primary" type="button" disabled={action !== null} onclick={() => void publish()}>
      {action === "publish" ? copy.publishing : copy.publish}
    </button>
  </div>
  {#if publishStatus}<p class="feedback" role="status">{copy.publishStatus[publishStatus]}</p>{/if}
  {#if actionError}<p class="error" role="alert">{copy[actionError]}</p>{/if}

  {#if issued}
    <div class="credentials">
      <p>{copy.issuedInstructions}</p>
      <div class="fields">
        <label>{copy.link}<input readonly value={issued.link} /></label>
        <button type="button" aria-label={`${copy.copy} ${copy.link}`} onclick={() => void copyValue(issued!.link)}>{copy.copy}</button>
        <label>{copy.accessCode}<input readonly value={issued.code} /></label>
        <button type="button" aria-label={`${copy.copy} ${copy.accessCode}`} onclick={() => void copyValue(issued!.code)}>{copy.copy}</button>
      </div>
      {#if copyStatus}<p role="status">{copy[copyStatus]}</p>{/if}
      <button type="button" onclick={() => { issued = null; copyStatus = null; }}>{copy.done}</button>
    </div>
  {:else}
    <form class="issue" onsubmit={(event) => { event.preventDefault(); void issue(); }}>
      <label>{copy.visitor}<input required maxlength="120" bind:value={label} /></label>
      <label>
        {copy.role}
        <select bind:value={role}>
          {#each OBSERVER_ROLES as option (option)}<option value={option}>{copy.roles[option]}</option>{/each}
        </select>
      </label>
      <label>{copy.deadline}<input type="datetime-local" required bind:value={expires} /></label>
      <button class="primary" type="submit" disabled={action !== null || !label.trim()}>
        {action === "issue" ? copy.issuing : copy.issue}
      </button>
    </form>
  {/if}

  <div class="section-header">
    <h3>{copy.links}</h3>
    <button type="button" disabled={loading || action !== null} onclick={() => void reload()}>{loading ? copy.loading : copy.refresh}</button>
  </div>
  {#if loadError}<p class="error" role="alert">{copy.manageError}</p>{/if}
  {#if rows.length}
    <div class="table-wrap">
      <table aria-label={copy.links}>
        <thead><tr><th>{copy.visitor}</th><th>{copy.role}</th><th>{copy.status}</th><th>{copy.deadline}</th><th>{copy.lastVisit}</th><th>{copy.accessCount}</th><th>{copy.auditAction}</th></tr></thead>
        <tbody>
          {#each rows as row (row.token_id)}
            {@const status = row.status === "revoked" ? "revoked" : Date.parse(row.expires_at) <= asOf ? "expired" : "active"}
            <tr>
              <th scope="row">{row.label}</th><td>{copy.roles[row.role]}</td><td>{copy.linkStatus[status]}</td>
              <td><time datetime={row.expires_at}>{format.datetime(row.expires_at, OBSERVER_TIME_ZONE)}</time></td>
              <td>{row.last_access_at ? format.datetime(row.last_access_at, OBSERVER_TIME_ZONE) : "—"}</td>
              <td>{format.number(row.access_count)}</td>
              <td>
                <div class="actions">
                  <button type="button" disabled={auditLoading} aria-pressed={auditFor === row.token_id}
                    onclick={() => void readHistory(row.token_id, 0)}>{copy.audit}</button>
                  {#if status === "active"}
                    <button type="button" disabled={action !== null} onclick={() => void revoke(row.token_id)}>{copy.revoke}</button>
                  {/if}
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if !loading && !loadError}
    <p>{copy.noLinks}</p>
  {/if}

  {#if auditFor}
    <div class="section-header"><h3>{copy.audit}</h3></div>
    {#if auditLoading}
      <p role="status">{copy.loading}</p>
    {:else if auditError}
      <p class="error" role="alert">{copy.manageError}</p>
    {:else if audit.length}
      <div class="table-wrap">
        <table aria-label={copy.audit}>
          <thead><tr><th>{copy.auditTime}</th><th>{copy.auditAction}</th><th>{copy.auditTokenId}</th><th>{copy.role}</th><th>{copy.auditActor}</th></tr></thead>
          <tbody>
            {#each audit as event}
              <tr>
                <td><time datetime={event.occurred_at}>{format.datetime(event.occurred_at, OBSERVER_TIME_ZONE)}</time></td>
                <td>{copy.auditActions[event.action]}</td>
                <td><code>{event.token_id}</code></td>
                <td>{event.role ? copy.roles[event.role] : "—"}</td>
                <td>{event.actor ?? "—"}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p>{copy.noAudit}</p>
    {/if}
    {#if !auditLoading && (auditOffset > 0 || hasMoreAudit)}
      <div class="actions">
        <button type="button" disabled={auditOffset === 0} onclick={() => void readHistory(auditFor!, auditOffset - pageSize)}>{copy.prevPage}</button>
        <button type="button" disabled={!hasMoreAudit} onclick={() => void readHistory(auditFor!, auditOffset + pageSize)}>{copy.nextPage}</button>
      </div>
    {/if}
  {/if}
</section>

<style>
  .panel { display: grid; gap: 1rem; padding: 1rem; border: 1px solid var(--border); border-radius: .75rem; background: var(--card); min-width: 0; }
  .publish, .section-header, .issue { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; }
  .issue { justify-content: flex-start; align-items: end; }
  h3 { margin: 0; font-weight: 650; }
  p { margin: 0; color: var(--muted-foreground); font-size: .875rem; }
  .publish h3 { margin: 0 0 .25rem; }
  label { display: flex; flex-direction: column; gap: .2rem; font-size: .875rem; min-width: 0; }
  button, input, select { border: 1px solid var(--border); border-radius: .375rem; padding: .35rem .55rem; background: var(--background); }
  button { cursor: pointer; font-size: .875rem; white-space: nowrap; }
  button:disabled { opacity: .6; cursor: default; }
  .primary { background: var(--primary); color: var(--primary-foreground); }
  .error { color: var(--destructive); }
  .feedback, .credentials { background: var(--muted); border-radius: .5rem; padding: .75rem; }
  .credentials { display: grid; gap: .65rem; }
  .credentials > button { justify-self: end; }
  .fields { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: .55rem; }
  .table-wrap { overflow: auto; }
  table { width: 100%; border-collapse: collapse; font-size: .875rem; }
  th, td { padding: .45rem .55rem; text-align: start; border-bottom: 1px solid var(--border); }
  thead th, time { white-space: nowrap; }
  .actions { display: flex; gap: .4rem; }
</style>
