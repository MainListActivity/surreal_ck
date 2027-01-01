<script lang="ts">
  import { onMount } from "svelte";
  import { getToken, getUserClaims, parseUserFromToken, switchAccount } from "../lib/auth";
  import { authShellCatalog } from "../lib/i18n/auth-shell";

  const copy = $derived($authShellCatalog.messages);
  let account = $state("");
  let switching = $state(false);
  let failed = $state(false);

  onMount(() => {
    let active = true;
    async function readAccount(): Promise<void> {
      const token = getToken();
      const claims = parseUserFromToken(token);
      // 本人本地会话的 claim 仅用于提示，不访问目标工作区、不作任何授权判断。
      account = claims?.subject ? claims.email?.trim() || claims.subject : "";
      if (!token || !claims?.subject) return;
      const profile = await getUserClaims(token).catch(() => null);
      // 异步读取期间切换了身份或页面卸载，不能再展示之前的邮箱。
      if (active && !switching && token === getToken() && profile?.subject === claims.subject) {
        account = profile.email?.trim() || claims.subject;
      }
    }
    const update = () => { if (active && !switching) void readAccount(); };
    update();
    window.addEventListener("storage", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      active = false;
      window.removeEventListener("storage", update);
      document.removeEventListener("visibilitychange", update);
    };
  });

  async function changeAccount(): Promise<void> {
    if (switching) return;
    switching = true;
    failed = false;
    account = "";
    try {
      // 复用既有隔离登录；清除旧会话，不把无权链接带给另一个账号。
      await switchAccount();
    } catch {
      failed = true;
      switching = false;
    }
  }
</script>

<div class="access-recovery">
  {#if account}
    <p>{copy.currentSignedInAccount} <bdi>{account}</bdi></p>
  {:else if !switching}
    <p>{copy.currentSignedInAccountUnknown}</p>
  {/if}
  <div class="recovery-actions">
    <button type="button" disabled={switching} onclick={() => void changeAccount()}>{copy.accountSwitch}</button>
    <button type="button" disabled={switching} onclick={() => window.location.replace("/")}>{copy.backToMyWorkspaces}</button>
  </div>
  {#if failed}<p role="alert">{copy.accountSwitchFailed}</p>{/if}
</div>

<style>
  .access-recovery { display: grid; gap: .75rem; margin: .75rem 0; max-width: 100%; }
  p { margin: 0; font-size: .875rem; line-height: 1.6; overflow-wrap: anywhere; }
  bdi { font-weight: 600; }
  .recovery-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: .5rem; }
  button { padding: .6rem .8rem; border: 1px solid currentColor; border-radius: 8px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
  button:disabled { cursor: default; opacity: .55; }
</style>
