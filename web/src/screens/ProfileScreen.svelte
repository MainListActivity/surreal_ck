<script lang="ts">
  import { AlertCircle } from "@lucide/svelte";
  import { onDestroy, untrack } from "svelte";
  import ExitIntake from "../components/ExitIntake.svelte";
  import AccountActions from "../components/AccountActions.svelte";
  import Avatar from "../components/Avatar.svelte";
  import EmptyState from "../components/EmptyState.svelte";
  import { deriveDisplayName, editableDisplayName } from "../lib/display-name";
  import { loadCurrentUser, saveDisplayName, type CurrentUserProfile } from "../lib/profile-data";
  import { getSurreal } from "../lib/surreal";
  import { localeTag } from "../lib/i18n/locale";
  import { settingsCatalog, settingsIssueText, settingsRoleLabel, type SettingsIssue } from "../lib/i18n/settings";
  import { getConnectionState, getCurrentUser, getCurrentWorkspace, isWorkspaceWriteLocked, setCurrentUserDisplayName } from "../lib/workspace-store.svelte";

  // 个人中心身份卡：当前 workspace db 的个人账户页。唯一可写字段 display_name；
  // email / 角色只读，头像为字母头像（不上传）。读写直连 SurrealDB，db 为 SSOT。
  const language = $derived($settingsCatalog.language);
  const copy = $derived($settingsCatalog.messages);
  const connectionState = $derived(getConnectionState());
  const currentUser = $derived(getCurrentUser());
  const readOnly = $derived(isWorkspaceWriteLocked());

  let profile = $state<CurrentUserProfile | null>(null);
  let loading = $state(true);
  let loadIssue = $state<"missing" | "unavailable" | null>(null);
  // Display-only last successful read. Never used for the current permission
  // or the existing account/workspace action gates.
  let lastProfile = $state<CurrentUserProfile | null>(null);
  let lastProfileScope = $state("");
  let loadRevision = 0;
  const readScope = $derived(JSON.stringify([getCurrentWorkspace()?.dbName, currentUser?.subject]));
  let nameDraft = $state("");
  let saving = $state(false);
  let saveError = $state<SettingsIssue | null>(null);
  let savedFlash = $state(false);

  const role = $derived(settingsRoleLabel(profile?.isAdmin ? "admin" : "participant", copy));
  const defaultName = $derived(deriveDisplayName({
    oidcDisplayName: currentUser?.oidcDisplayName,
    name: currentUser?.name,
    email: profile?.email ?? currentUser?.email,
  }, copy.profile.defaultName));
  const avatarName = $derived(editableDisplayName(nameDraft) || defaultName);
  const dirty = $derived(profile !== null && nameDraft.trim() !== editableDisplayName(profile.displayName));

  $effect(() => {
    const scope = readScope;
    if (connectionState !== "open") return;
    untrack(() => void load(scope));
  });
  onDestroy(() => { loadRevision++; });

  async function load(scope = readScope) {
    const revision = ++loadRevision;
    const current = () => revision === loadRevision && scope === readScope && connectionState === "open";
    if (lastProfileScope !== scope) {
      lastProfile = null;
      profile = null;
    }
    loading = true;
    loadIssue = null;
    try {
      const next = await loadCurrentUser(getSurreal());
      if (!current()) return;
      if (!next) {
        loadIssue = "missing";
        profile = null;
        lastProfile = null;
        return;
      }
      profile = next;
      lastProfile = next;
      lastProfileScope = scope;
      nameDraft = editableDisplayName(next.displayName);
    } catch {
      if (!current()) return;
      loadIssue = "unavailable";
      profile = null;
    } finally {
      if (current()) loading = false;
    }
  }

  async function save() {
    if (!profile || !dirty || saving || readOnly) return;
    saveError = null;
    savedFlash = false;
    if (nameDraft.trim() && !editableDisplayName(nameDraft)) {
      saveError = { key: "emailAsName" };
      return;
    }

    saving = true;
    const workspaceDb = getCurrentWorkspace()?.dbName;
    const result = await saveDisplayName(getSurreal(), profile.id, nameDraft);
    saving = false;
    if (!result.ok) {
      saveError = { key: "profileSave", detail: result.message };
      return;
    }
    profile = { ...profile, displayName: result.displayName };
    nameDraft = result.displayName ?? "";
    if (getCurrentWorkspace()?.dbName === workspaceDb) {
      setCurrentUserDisplayName(result.displayName);
    }
    savedFlash = true;
  }
</script>

<section class="profile" lang={localeTag(language)}>
  <header class="profile-head">
    {#if profile && !loading && !loadIssue}
      <div class="identity">
        <Avatar name={avatarName} size={64} />
        <div class="head-meta">
          <h1>{avatarName}</h1>
          <span class="role-badge">{role}</span>
        </div>
      </div>
    {/if}
    <AccountActions />
  </header>

  {#if loadIssue === "missing"}
    <EmptyState
      icon={AlertCircle}
      title={copy.profile.notFoundTitle}
      desc={copy.profile.notFoundDesc}
    />
  {:else if loadIssue === "unavailable"}
    <EmptyState
      icon={AlertCircle}
      title={copy.profile.readFailedTitle}
      desc={copy.profile.readFailedDesc}
      action={copy.retry}
      onAction={() => void load()}
    />
    {#if lastProfile && lastProfileScope === readScope}
      <div class="card">
        <p role="status">{copy.profile.lastRead}</p>
        <div class="readonly-value">{lastProfile.displayName || copy.profile.defaultName}</div>
        <div class="readonly-value">{lastProfile.email}</div>
        <div class="readonly-value">{settingsRoleLabel(lastProfile.isAdmin ? "admin" : "participant", copy)}</div>
      </div>
    {/if}
  {:else if loading || !profile}
    <div class="loading">{copy.loading}</div>
  {:else}
    <div class="card">
      <label class="field">
        <span class="field-label">{copy.displayName}</span>
        <input
          type="text"
          bind:value={nameDraft}
          placeholder={defaultName}
          maxlength="120"
          disabled={saving || readOnly}
          oninput={() => {
            saveError = null;
            savedFlash = false;
          }}
        />
        <span class="field-hint">{copy.profile.displayNameHint}</span>
      </label>

      <div class="field">
        <span class="field-label">{copy.email}</span>
        <div class="readonly-value">{profile.email}</div>
        <span class="field-hint">{copy.profile.emailHint}</span>
      </div>

      <div class="field">
        <span class="field-label">{copy.role}</span>
        <div class="readonly-value">{role}</div>
        <span class="field-hint">{copy.profile.roleHint}</span>
      </div>

      {#if saveError}
        <p class="save-error">{settingsIssueText(saveError, language, copy)}</p>
      {:else if savedFlash}
        <p class="save-ok">{copy.saved}</p>
      {/if}

      <div class="actions">
        <button class="primary-btn" disabled={!dirty || saving || readOnly} onclick={() => void save()}>
          {saving ? copy.saving : copy.save}
        </button>
      </div>
    </div>
  {/if}
  {#if currentUser?.subject && connectionState === "open"}
    {#key JSON.stringify([currentUser.subject, getCurrentWorkspace()?.slug, profile?.isAdmin])}
      <ExitIntake subject={currentUser.subject} zh={language === "zh"} />
      {#if profile?.isAdmin && getCurrentWorkspace()?.slug}
        <ExitIntake subject={currentUser.subject} slug={getCurrentWorkspace()?.slug} zh={language === "zh"} />
      {/if}
    {/key}
  {/if}
</section>

<style>
  .profile {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 24px;
    padding: 32px;
    overflow-y: auto;
    background: var(--bg);
  }
  .loading {
    color: var(--text-3);
    padding: 24px 0;
  }
  .profile-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 16px;
  }
  .identity {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 16px;
  }
  .head-meta {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .head-meta h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 700;
    color: var(--text-1);
  }
  .role-badge {
    align-self: flex-start;
    padding: 2px 10px;
    border-radius: 999px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 12px;
  }
  .card {
    display: flex;
    max-width: 480px;
    flex-direction: column;
    gap: 20px;
    padding: 24px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .field-label {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-2);
  }
  .field-hint {
    font-size: 12px;
    color: var(--text-3);
  }
  .field input {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
    color: var(--text-1);
    font-size: 14px;
  }
  .field input:focus {
    border-color: var(--ring);
    outline: none;
  }
  .readonly-value {
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 14px;
  }
  .save-error {
    margin: 0;
    color: var(--danger);
    font-size: 13px;
  }
  .save-ok {
    margin: 0;
    color: var(--success);
    font-size: 13px;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
  }
  .primary-btn {
    padding: 8px 18px;
    border: none;
    border-radius: 8px;
    background: var(--primary);
    color: var(--primary-foreground);
    font-size: 14px;
    cursor: pointer;
  }
  .primary-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
</style>
