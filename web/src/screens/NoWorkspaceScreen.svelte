<script lang="ts">
  import { hostedProviderLink } from "../lib/provider-links";
  import InviteVerificationHint from "../components/InviteVerificationHint.svelte";
  import AccountActions from "../components/AccountActions.svelte";
  import CreateWorkspaceDialog from "../components/CreateWorkspaceDialog.svelte";
  import EmptyState from "../components/EmptyState.svelte";
  import WorkspaceLanguagePicker from "../components/WorkspaceLanguagePicker.svelte";
  import { localeTag } from "../lib/i18n/locale";
  import { workspaceCatalog } from "../lib/i18n/workspace";
  import { Plus, Info } from "@lucide/svelte";

  import { parseUserFromToken, getToken } from "../lib/auth";
  import { trialStorage } from "../lib/trial-resume";

  // 账号当前没有任何可用 workspace 的空状态屏。
  // 不把用户困在「无工作区」错误里——有创建权限就在这里直接走 D2-06 的创建对话框
  // （与 WorkspaceSwitcher 用的是同一个 CreateWorkspaceDialog，创建逻辑全仓一份）；
  // 无创建权限则提示联系管理员邀请。创建成功后 CreateWorkspaceDialog 内部已完成
  // POST /api/workspaces → refresh → enterWorkspace → URL 落 /w/:slug，onCreated 通知
  // App 重新 ensureWorkspace 进入新工作区。
  let {
    canCreate,
    oncreated,
  }: {
    canCreate: boolean;
    oncreated?: () => void;
  } = $props();

  const pending = trialStorage(parseUserFromToken(getToken())?.subject, localStorage, sessionStorage);
  let dialogOpen = $state(Boolean(pending.getItem("pro-trial-pending-request")));
  const copy = $derived($workspaceCatalog.messages);
</script>

<main class="no-workspace" lang={localeTag($workspaceCatalog.language)}>
  <div class="language"><WorkspaceLanguagePicker /></div>
  <EmptyState
    icon={canCreate ? Plus : Info}
    title={canCreate ? copy.noWorkspaceYet : copy.noWorkspace}
    desc={canCreate ? copy.createFirst : copy.askForInvite}
    action={canCreate ? copy.newWorkspace : ""}
    onAction={() => (dialogOpen = true)}
  >
    <AccountActions />
    <InviteVerificationHint language={$workspaceCatalog.language} />
    {#if canCreate}
      <!-- 2A：canCreate 是部署级开关，不代表逐用户试用资格；给自助注册用户明确出口 -->
      {#if hostedProviderLink($workspaceCatalog.language === "zh" ? "trial" : "earlyAccess")}
      <p class="exit-hint">
        {copy.trialExitHint}
        <a href={hostedProviderLink($workspaceCatalog.language === "zh" ? "trial" : "earlyAccess")} target="_blank" rel="noreferrer">{copy.trialExitLinkLabel}</a>
      </p>
      {/if}
      <p class="exit-hint">{copy.inviteHint}</p>
    {:else}
      <p class="exit-hint">{copy.inviteHint}</p>
    {/if}
  </EmptyState>

  {#if canCreate && dialogOpen}
    <CreateWorkspaceDialog
      onclose={() => (dialogOpen = false)}
      oncreated={() => {
        dialogOpen = false;
        oncreated?.();
      }}
    />
  {/if}
</main>

<style>
  .no-workspace {
    display: flex;
    min-height: 100vh;
    background: var(--bg);
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }

  .language {
    position: absolute;
    inset: 16px 16px auto auto;
  }

  .exit-hint {
    max-width: 26rem;
    margin-top: 0.75rem;
    font-size: 0.8rem;
    line-height: 1.5;
    color: var(--text-2, #667085);
    text-align: center;
  }

  .exit-hint a {
    color: inherit;
    text-decoration: underline;
  }
</style>
