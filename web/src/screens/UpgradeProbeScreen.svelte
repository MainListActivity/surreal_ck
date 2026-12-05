<script lang="ts">
  import { onMount } from "svelte";
  import { upgradeProbePath } from "@surreal-ck/shared/delivery-upgrade";
  import { authFetch } from "../lib/api";
  import { login } from "../lib/auth";

  let { id }: { id: string } = $props();
  let verified = $state(false);
  let busy = $state(false);
  let error = $state("");

  async function verify() {
    busy = true;
    error = "";
    try {
      const response = await authFetch(`/api/self-host/upgrade-probe/${id}`, { method: "POST" });
      verified = response.status === 204;
      if (!verified) error = response.status === 404 ? "交付服务尚未开始登录验收，或验收已结束。" : "验收未通过，请确认当前账号拥有工作区管理员权限。";
    } catch {
      error = "登录验收未通过，请重新登录后重试。";
    } finally {
      busy = false;
    }
  }

  async function signIn() {
    busy = true;
    error = "";
    try {
      await login(`${upgradeProbePath(id)}?afterLogin=1`, { force: true });
    } catch {
      error = "无法打开登录页面，请重试。";
      busy = false;
    }
  }

  onMount(() => {
    if (new URLSearchParams(location.search).get("afterLogin") === "1") void verify();
  });
</script>

<main class="probe" aria-live="polite">
  <h1>升级登录验收</h1>
  {#if verified}
    <p>管理员登录和数据库连接已通过。请返回交付向导查看升级结果。</p>
  {:else}
    <p>请用此实例的工作区管理员账号登录，验证升级后的应用和数据库访问。</p>
    {#if error}<p role="alert">{error}</p>{/if}
    <button type="button" disabled={busy} onclick={signIn}>{busy ? "正在验证…" : "以管理员身份登录"}</button>
  {/if}
</main>

<style>
  .probe { max-width: 38rem; margin: 12vh auto; padding: 24px; display: grid; gap: 16px; color: var(--text-1); }
  h1 { font-size: 22px; }
  button { justify-self: start; padding: 8px 14px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface-2); }
</style>
