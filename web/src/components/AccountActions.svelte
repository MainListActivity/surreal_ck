<script lang="ts">
  import { ArrowLeftRight, LogOut } from "@lucide/svelte";
  import { logout, switchAccount } from "../lib/auth";

  let pending = $state(false);
  let error = $state("");

  async function run(action: () => Promise<void>) {
    if (pending) return;
    pending = true;
    error = "";
    try {
      await action();
    } catch {
      pending = false;
      error = "无法更改登录状态，请重试。";
    }
  }
</script>

<div class="account-actions">
  <button type="button" disabled={pending} onclick={() => void run(switchAccount)}>
    <ArrowLeftRight size={15} />切换账号
  </button>
  <button type="button" disabled={pending} onclick={() => void run(logout)}>
    <LogOut size={15} />退出登录
  </button>
  {#if error}<p role="alert">{error}</p>{/if}
</div>

<style>
  .account-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  button {
    display: inline-flex;
    min-height: 36px;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface);
    color: var(--text-2);
    font-size: 13px;
    white-space: nowrap;
    cursor: pointer;
  }

  button:hover:not(:disabled) {
    border-color: var(--primary);
    color: var(--text-1);
  }

  button:disabled {
    opacity: .6;
    cursor: wait;
  }

  p {
    flex-basis: 100%;
    margin: 0;
    color: var(--error);
    font-size: 13px;
  }
</style>
