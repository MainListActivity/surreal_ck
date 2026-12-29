<script lang="ts">
  import { ChevronRight, RefreshCw, Search } from "@lucide/svelte";
  import { onDestroy, untrack } from "svelte";
  import * as Dialog from "$lib/components/ui/dialog";
  import { collaborationCatalog } from "../../lib/i18n/collaboration";
  import { loadMembers, type WorkspaceMember } from "../../lib/members-data";
  import { getSurreal } from "../../lib/surreal";
  import { getConnectionState, getCurrentUser, getCurrentWorkspace } from "../../lib/workspace-store.svelte";
  import { contactInitial, contactName, matchingContacts } from "./contacts";

  // WorkspaceScreen keys this screen to the current workspace AND signed-in subject.
  // Results from an old connection or an unmounted screen must never populate the directory.
  const copy = $derived($collaborationCatalog.messages);
  let members = $state<WorkspaceMember[]>([]);
  let confirmed = $state(false);
  let status = $state<"loading" | "ready" | "error" | "offline">("loading");
  let search = $state("");
  let selectedId = $state<string | null>(null);
  let revision = 0;
  const visible = $derived(matchingContacts(members, search));
  const selected = $derived(members.find(member => member.id === selectedId));

  function invalidate() { ++revision; selectedId = null; }

  async function refresh() {
    if (getConnectionState() !== "open") return;
    const workspace = getCurrentWorkspace()?.dbName;
    const subject = getCurrentUser()?.subject;
    if (!workspace || !subject) return;
    const current = ++revision;
    status = "loading";
    selectedId = null;
    try {
      const conn = getSurreal();
      const next = await loadMembers(conn);
      if (current !== revision || getCurrentWorkspace()?.dbName !== workspace
        || getCurrentUser()?.subject !== subject || getConnectionState() !== "open" || getSurreal() !== conn) return;
      members = next;
      confirmed = true;
      status = "ready";
    } catch {
      if (current !== revision || getCurrentWorkspace()?.dbName !== workspace || getCurrentUser()?.subject !== subject) return;
      status = "error";
    }
  }

  $effect(() => {
    const connected = getConnectionState() === "open";
    untrack(() => {
      invalidate();
      if (connected) void refresh();
      else status = "offline";
    });
  });

  onDestroy(invalidate);
</script>

<section class="contacts-page" aria-label={copy.title}>
  <div class="directory">
    <header>
      <h1>{copy.title}</h1>
      <button type="button" class="refresh icon-button" title={copy.refresh} aria-label={copy.refresh}
        disabled={status === "loading" || status === "offline"} onclick={() => void refresh()}>
        <RefreshCw size={18} />
      </button>
    </header>

    <label class="search">
      <Search size={17} />
      <input type="search" aria-label={copy.search} placeholder={copy.search} bind:value={search} />
    </label>

    {#if status === "loading"}
      <p class="notice" role="status">{copy.loading}</p>
    {:else if status === "error"}
      <div class="notice failed" role="alert">
        <span>{copy.failed}</span>
        <button type="button" class="retry" onclick={() => void refresh()}>{copy.retry}</button>
      </div>
    {:else if status === "offline"}
      <p class="notice" role="status">{copy.offline}</p>
    {/if}
    {#if confirmed && status !== "ready"}
      <p class="notice">{copy.previous}</p>
    {/if}

    {#each visible as member (member.id)}
      <button type="button" class="entry" onclick={() => { selectedId = member.id; }}>
        <span class="avatar" aria-hidden="true">{contactInitial(member)}</span>
        <span class="summary">
          <strong>{contactName(member)}</strong>
          <small>{member.isAdmin ? copy.admin : copy.member}{#if member.pending} · {copy.pending}{/if} · {member.email}</small>
        </span>
        <ChevronRight size={17} />
      </button>
    {:else}
      {#if status === "ready"}<p class="empty">{members.length === 0 ? copy.empty : copy.noMatches}</p>{/if}
    {/each}
  </div>
</section>

<Dialog.Root open={selected !== undefined} onOpenChange={(open) => { if (!open) selectedId = null; }}>
  <Dialog.Content closeLabel={copy.close}
    class="max-w-[calc(100%-32px)] sm:max-w-[440px] rounded-[18px] bg-white text-[#202127] p-[22px]">
    {#if selected}
      <Dialog.Header>
        <Dialog.Title>{copy.profile}</Dialog.Title>
      </Dialog.Header>
      <div class="profile">
        <span class="avatar large" aria-hidden="true">{contactInitial(selected)}</span>
        <h2>{contactName(selected)}</h2>
        <small>{selected.isAdmin ? copy.admin : copy.member}{#if selected.pending} · {copy.pending}{/if}</small>
        <dl>
          <dt>{copy.email}</dt><dd>{selected.email}</dd>
        </dl>
        <Dialog.Description>{copy.actionsUnavailable}</Dialog.Description>
      </div>
      {#if status !== "ready"}<p class="notice">{copy.previous}</p>{/if}
      <button type="button" class="retry close" onclick={() => { selectedId = null; }}>{copy.close}</button>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<style>
  .contacts-page {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: min(5vw, 64px);
    background: white;
    color: #202127;
    font-size: 14px;
  }
  .directory { max-width: 720px; margin: auto; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 24px; }
  h1 { font-size: 24px; font-weight: 700; margin: 0; }
  button { font: inherit; cursor: pointer; }
  button:disabled { cursor: default; opacity: .5; }
  button:focus-visible, input:focus-visible { outline: 2px solid #b17d00; outline-offset: 2px; }
  .icon-button { display: grid; place-items: center; width: 40px; height: 40px; border: 0; background: none; border-radius: 9px; }
  .icon-button:hover:not(:disabled), .entry:hover { background: #f5f6f8; }
  .search { display: flex; align-items: center; gap: 9px; padding: 10px 12px; margin-bottom: 24px; border-radius: 9px; background: #f5f6f8; color: #484c55; }
  .search input { flex: 1; min-width: 0; border: 0; background: transparent; color: #202127; font: inherit; }
  .entry { display: flex; align-items: center; width: 100%; min-height: 62px; text-align: left; gap: 12px; padding: 10px; border: 0; background: none; border-radius: 9px; }
  .entry > :global(svg) { flex: none; margin-left: auto; color: #484c55; }
  .summary { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  strong { display: block; font-weight: 550; }
  small { display: block; color: #666b75; font-size: 13px; }
  .avatar { display: grid; place-items: center; flex: none; width: 42px; height: 42px; border-radius: 32%; color: #624400; background: #fff6d3; font-weight: 650; font-size: 18px; }
  .avatar.large { width: 86px; height: 86px; font-size: 34px; }
  .empty, .notice { margin: 0 0 16px; color: #666b75; overflow-wrap: anywhere; }
  .empty { text-align: center; }
  .failed { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; color: #812c2c; }
  .retry { min-height: 40px; border-radius: 10px; padding: 10px 16px; border: 0; color: #202127; background: #ffda46; }
  .close { width: 100%; }
  .profile { text-align: center; display: flex; flex-direction: column; align-items: center; gap: 12px; overflow-wrap: anywhere; min-width: 0; }
  .profile h2 { font-size: 19px; font-weight: 650; margin: 0; }
  .profile dl, .profile dd { margin: 0; max-width: 100%; }
  .profile dt { color: #666b75; font-size: 13px; }
  @media (prefers-reduced-motion: reduce) { button { transition: none; animation: none; } }
</style>
