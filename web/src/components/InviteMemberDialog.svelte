<script lang="ts">
  import { localeTag } from "../lib/i18n/locale";
  import { meetingCatalog } from "../lib/i18n/meeting";
  import { onMount } from "svelte";
  import { Copy, ShieldCheck, UserPlus, X } from "@lucide/svelte";
  import { deriveDisplayName } from "../lib/display-name";
  import {
    createInviteMemberController,
    initialInviteMemberState,
  } from "../lib/invite-member";
  import { isWorkspaceAdmin } from "../lib/permissions.svelte";
  import { getSurreal } from "../lib/surreal";
  import { getCurrentWorkspace } from "../lib/workspace-store.svelte";

  const copy = $derived($meetingCatalog.messages.inviteMemberDialog);

  let { onclose }: { onclose?: () => void } = $props();

  const controller = createInviteMemberController({}, () => $meetingCatalog);
  const workspace = $derived(getCurrentWorkspace());
  const workspaceSlug = $derived(workspace?.slug ?? "");
  const canInviteMembers = $derived(isWorkspaceAdmin());

  let form = $state(initialInviteMemberState());
  let linkCopied = $state(false);
  let copyFailed = $state(false);

  let dialog: HTMLDivElement | undefined = $state();
  onMount(() => {
    const previous = document.activeElement;
    dialog?.focus();
    void loadMembers();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  });

  async function loadMembers() {
    form.membersLoading = true;
    const { members, membersLoading, membersError } = await controller.reloadMembers(form, getSurreal());
    Object.assign(form, { members, membersLoading, membersError });
  }

  async function submit() {
    if (!canInviteMembers || form.writing || form.membersLoading || !workspaceSlug || !form.email.trim()) return;
    const pending = controller.submit(form, workspace, getSurreal());
    form.writing = true;
    form.error = null;
    form.notice = null;
    linkCopied = false;
    copyFailed = false;
    form = await pending;
  }

  async function copyInvitationLink() {
    if (!form.invitationLink) return;
    try {
      await navigator.clipboard.writeText(form.invitationLink);
      linkCopied = true;
      copyFailed = false;
    } catch {
      copyFailed = true;
    }
  }

  function roleLabel(isAdmin: boolean): string {
    return isAdmin ? copy.admin : copy.member;
  }
</script>

<div class="overlay" role="presentation" onclick={(event) => { if (event.target === event.currentTarget && !form.writing) onclose?.(); }}>
  <div
    class="dialog"
    role="dialog"
    lang={localeTag($meetingCatalog.language)}
    aria-modal="true"
    aria-labelledby="invite-member-title"
    bind:this={dialog}
    tabindex="-1"
    onkeydown={(event) => { if (event.key === "Escape" && !form.writing) onclose?.(); }}
  >
    <header class="header">
      <div class="title-wrap">
        <UserPlus size={18} />
        <h2 id="invite-member-title">{canInviteMembers ? copy.inviteCollaborators : copy.workspaceMembers}</h2>
      </div>
      <button type="button" class="icon-btn" aria-label={copy.close} disabled={form.writing} onclick={() => onclose?.()}>
        <X size={16} />
      </button>
    </header>

    {#if canInviteMembers}
      <p class="hint">
        {copy.inviteInstructions(workspace?.name ?? workspaceSlug)}
      </p>

      <form class="invite-form" onsubmit={(event) => { event.preventDefault(); void submit(); }}>
        <label>
          <span>{copy.email}</span>
          <input
            type="email"
            bind:value={form.email}
            placeholder="name@example.com"
            autocomplete="off"
            disabled={form.writing}
            oninput={() => {
              form.error = null;
              form.notice = null;
            }}
          />
        </label>
        <label>
          <span>{copy.displayName}</span>
          <input
            type="text"
            bind:value={form.displayName}
            placeholder={copy.optional}
            maxlength="120"
            disabled={form.writing}
          />
        </label>
        <label>
          <span>{copy.role}</span>
          <select bind:value={form.role} disabled={form.writing}>
            <option value="participant">{copy.member}</option>
            <option value="admin">{copy.admin}</option>
          </select>
        </label>
        <button
          type="submit"
          class="primary"
          disabled={form.writing || form.membersLoading || !form.email.trim() || !workspaceSlug}
        >
          <UserPlus size={15} />{form.writing ? copy.working : copy.addMember}
        </button>
      </form>

      {#if form.error}
        <div class="status error" role="alert">{form.error}</div>
      {:else if form.notice}
        <div class="status ok" role="status">{form.notice}</div>
      {/if}

      {#if form.invitationLink && form.invitationEmail}
        <section class="invite-link" aria-label={copy.inviteLinkTitle}>
          <h3>{copy.inviteLinkTitle}</h3>
          <p>{copy.inviteLinkHint(form.invitationEmail)}</p>
          <div class="copy-row">
            <input readonly value={form.invitationLink} aria-label={copy.inviteLinkTitle} onclick={(event) => event.currentTarget.select()} />
            <button type="button" class="secondary" onclick={() => void copyInvitationLink()}>
              <Copy size={14} />{linkCopied ? copy.copied : copy.copyLink}
            </button>
          </div>
          {#if copyFailed}
            <small class="copy-error">{copy.copyFailed}</small>
          {/if}
        </section>
      {/if}
    {:else}
      <p class="hint">{copy.adminOnly}</p>
    {/if}

    <section class="members" aria-label={copy.currentMembers}>
      <h3>{copy.currentMembers}</h3>
      {#if form.membersError}
        <p class="status error" role="alert">{form.membersError}</p>
      {:else if form.membersLoading}
        <p class="empty">{copy.loading}</p>
      {:else}
        <div class="list">
          {#each form.members as member (member.id)}
            <div class="row">
              <div>
                <strong>{deriveDisplayName(member, copy.unnamedMember)}</strong>
                <small>{member.email}</small>
              </div>
              <span class="badge">
                <ShieldCheck size={12} />{roleLabel(member.isAdmin)}{member.pending ? copy.pending : ""}
              </span>
            </div>
          {:else}
            <p class="empty">{copy.noMembers}</p>
          {/each}
        </div>
      {/if}
    </section>
  </div>
</div>

<style>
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
    width: min(560px, 100%);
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
  h3 {
    margin: 0;
    font-size: 0.9rem;
    color: var(--text-2);
  }
  .hint {
    color: var(--text-2);
    font-size: 0.9rem;
  }
  .invite-form {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    align-items: end;
    margin-top: 8px;
  }
  label {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 6px;
  }
  label span {
    color: var(--text-2);
    font-size: 0.75rem;
    font-weight: 600;
  }
  input,
  select {
    width: 100%;
    height: 36px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
    color: var(--text-1);
    font-size: 0.85rem;
  }
  input:focus,
  select:focus {
    border-color: var(--primary);
    outline: none;
  }
  .invite-link {
    display: grid;
    gap: 7px;
    margin-top: 12px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: color-mix(in srgb, var(--surface), var(--bg) 45%);
  }
  .invite-link p {
    margin: 0;
    color: var(--text-2);
    font-size: 0.8rem;
  }
  .copy-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 8px;
  }
  .secondary {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 36px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    color: var(--text-1);
    cursor: pointer;
  }
  .copy-error {
    color: var(--danger);
  }
  .members {
    display: grid;
    gap: 10px;
    margin-top: 16px;
  }
  .list {
    display: grid;
    gap: 8px;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .row small {
    display: block;
    color: var(--text-2);
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.75rem;
    color: var(--primary);
    white-space: nowrap;
  }
  .empty {
    color: var(--text-2);
    margin: 0;
  }
  .status {
    margin-top: 12px;
    padding: 10px 12px;
    border-radius: 10px;
    font-size: 0.85rem;
  }
  .status.error {
    background: var(--error-bg);
    color: var(--error);
  }
  .status.ok {
    background: var(--success-bg);
    color: var(--success);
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
    justify-self: start;
    max-width: 100%;
    background: var(--primary);
    color: #fff;
  }
  @media (max-width: 480px) {
    .invite-form { grid-template-columns: minmax(0, 1fr); }
  }
  .icon-btn {
    background: transparent;
    padding: 6px;
  }
  button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  @media (max-width: 960px) {
    :is(button, input, select) { min-height: 40px; min-width: 40px; }
  }
</style>
