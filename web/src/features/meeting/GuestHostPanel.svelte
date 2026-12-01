<script lang="ts">
  import { onMount } from "svelte";
  import { createAdaptivePoller, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { meetingV2Request } from "../../lib/meeting/v2";
  import { meetingErrorCode, meetingErrorMessage } from "../../lib/meeting/rpc";

  let { room, join }: { room: string; join: string } = $props();
  type Status = { enabled: boolean; locked: boolean; expires: number | null; guests: { id: string; name: string; status: "waiting" | "admitted" }[] };
  let status = $state<Status | null>(null);
  let code = $state("");
  let link = $state("");
  let busy = $state(false);
  let error = $state("");
  let statusError = $state("");
  let poller: AdaptivePoller | undefined;
  let revision = 0;
  let disposed = false;

  const command = <T,>(action: string, extra = {}) => meetingV2Request<T>("member", {
    op: "guest_host", action, room, join_id: join, ...extra,
  }, AbortSignal.timeout(4000));

  async function refresh() {
    if (busy || disposed) return;
    const requested = revision;
    try {
      const next = await command<Status>("status");
      if (disposed || requested !== revision) return;
      status = next;
      statusError = "";
      if (!status.enabled) link = "";
    } catch (cause) {
      if (disposed || requested !== revision) return;
      statusError = meetingErrorMessage(cause);
      throw cause;
    }
  }

  async function act(action: string, id?: string) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      const result = await command<{ token: string } | null>(action, { id, code });
      if (disposed) return;
      revision++;
      if (result) {
        link = new URL(`/meeting/guest#${result.token}`, location.origin).href;
        code = "";
        if (status) status = { ...status, enabled: true, expires: null, guests: [] };
      }
      if (action === "close" && status) {
        status = { ...status, enabled: false, expires: null, guests: [] };
        link = "";
      }
      poller?.nudge();
    } catch (cause) {
      error = meetingErrorMessage(cause);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    poller = createAdaptivePoller({
      refresh,
      getIntervalMs: () => status?.enabled ? 4_000 : null,
      isTerminalError: (cause) => meetingErrorCode(cause) === "expired",
    });
    poller.nudge();
    return () => { disposed = true; poller?.destroy(); };
  });
</script>

<section class="ui-native guest-panel" aria-label="访客等候室">
  <h3>外部访客与等候室</h3>
  {#if status}
    <p class="waiting" aria-live="polite">{status.guests.filter((guest) => guest.status === "waiting").length} 人正在等候</p>
    <p class="muted">{status.enabled ? "允许访客申请入会" : "外部访客入口已关闭"}{status.locked ? " · 会议已锁定" : ""}</p>
    <label>可选 6 位访问码 <input type="text" inputmode="numeric" maxlength="6" bind:value={code} /></label>
    <button class="primary" disabled={busy || (!!code && !/^[0-9]{6}$/.test(code))} onclick={() => act("rotate")}>
      {status.enabled ? "重置访客链接" : "允许外部访客并生成链接"}
    </button>
    {#if status.enabled}
      <button disabled={busy} onclick={() => act("close")}>关闭访客入口</button>
      {#if status.expires}<span> · {new Date(status.expires).toLocaleTimeString()} 到期</span>{/if}
    {/if}
    <button disabled={busy} onclick={() => act(status?.locked ? "unlock" : "lock")}>{status.locked ? "解除锁定" : "锁定会议"}</button>
    {#if link}<label>访客链接 <input readonly value={link} /></label><button onclick={() => navigator.clipboard.writeText(link)}>复制链接</button>{/if}
    <ul>
      {#each status.guests as guest (guest.id)}
        <li>
          <span class="name">{guest.name}</span>
          {#if guest.status === "waiting"}
            <button class="primary" disabled={busy || status.locked} onclick={() => act("admit", guest.id)}>放行</button>
            <button disabled={busy} onclick={() => act("reject", guest.id)}>拒绝</button>
          {:else}
            <button class="danger" disabled={busy} onclick={() => act("remove", guest.id)}>移出并禁止本次重入</button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if error || statusError}<p role="alert">{error || statusError}</p>{/if}
  {#if statusError}<button disabled={busy} onclick={() => poller?.nudge()}>刷新访客状态</button>{/if}
</section>

<style>
  .guest-panel { display: grid; gap: 0.6rem; padding: 1rem 1.1rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .guest-panel > :global(button) { justify-self: start; }
  p { margin: 0; }
  .waiting { color: var(--text-1); font-weight: 650; }
  .muted, span { color: var(--text-3); font-size: var(--fs-sm); }
  label { display: grid; gap: 0.35rem; max-width: 28rem; }
  ul { display: grid; gap: 0.4rem; margin: 0; padding: 0; list-style: none; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; padding: 0.5rem 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); }
  .name { flex: 1; color: var(--text-1); font-size: var(--fs-md); font-weight: 600; }
</style>
