<script lang="ts">
  import { meetingCatalog } from "../../lib/i18n/meeting";
  import { onMount } from "svelte";
  import { createAdaptivePoller, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { meetingV2Request } from "../../lib/meeting/v2";
  import { meetingErrorCode } from "../../lib/meeting/rpc";

  const copy = $derived($meetingCatalog.messages.guestHostPanel);
  const feedbackCopy = $derived($meetingCatalog.messages.feedback);

  type Status = { enabled: boolean; locked: boolean; expires: number | null; guests: { id: string; name: string; status: "waiting" | "admitted" }[] };
  let { room, join, piggyback }: { room: string; join: string; piggyback?: Status } = $props();
  // 快照捎带可用时等候室状态零额外请求：面板只消费心跳附带摘要，不再自轮询。
  // 动作后的乐观展示写在 optimistic，下一次捎带快照到达即被真实状态覆盖。
  let polled = $state<Status | null>(null);
  let optimistic = $state<Status | null>(null);
  let status = $derived(optimistic ?? piggyback ?? polled);
  $effect(() => { if (piggyback) optimistic = null; });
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
      polled = next;
      optimistic = null;
      statusError = "";
      if (!next.enabled) link = "";
    } catch (cause) {
      if (disposed || requested !== revision) return;
      statusError = feedbackCopy.rpc[meetingErrorCode(cause)];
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
      const optimisticWrite = (value: Status) => { optimistic = value; };
      if (result) {
        link = new URL(`/meeting/guest#${result.token}`, location.origin).href;
        code = "";
        if (status) optimisticWrite({ ...status, enabled: true, expires: null, guests: [] });
      }
      if (action === "close" && status) {
        optimisticWrite({ ...status, enabled: false, expires: null, guests: [] });
        link = "";
      }
      poller?.nudge();
    } catch (cause) {
      error = feedbackCopy.rpc[meetingErrorCode(cause)];
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    poller = createAdaptivePoller({
      refresh,
      getIntervalMs: () => piggyback ? null : status?.enabled ? 4_000 : null,
      isTerminalError: (cause) => meetingErrorCode(cause) === "expired",
    });
    poller.nudge();
    return () => { disposed = true; poller?.destroy(); };
  });
</script>

<section class="ui-native guest-panel" aria-label={copy.waitingRoom}>
  <h3>{copy.externalGuests}</h3>
  {#if status}
    <p class="waiting" aria-live="polite">{status.guests.filter((guest) => guest.status === "waiting").length} {copy.waitingCountSuffix}</p>
    <p class="muted">{status.enabled ? copy.allowRequests : copy.guestEntryClosed}{status.locked ? copy.lockedSuffix : ""}</p>
    <label>{copy.optionalCode} <input type="text" inputmode="numeric" maxlength="6" bind:value={code} /></label>
    <button class="primary" disabled={busy || (!!code && !/^[0-9]{6}$/.test(code))} onclick={() => act("rotate")}>
      {status.enabled ? copy.resetLink : copy.enableGuestLink}
    </button>
    {#if status.enabled}
      <button disabled={busy} onclick={() => act("close")}>{copy.closeGuestEntry}</button>
      {#if status.expires}<span> · {new Date(status.expires).toLocaleTimeString()} {copy.expires}</span>{/if}
    {/if}
    <button disabled={busy} onclick={() => act(status?.locked ? "unlock" : "lock")}>{status.locked ? copy.unlock : copy.lock}</button>
    {#if link}<label>{copy.guestLink} <input readonly value={link} /></label><button onclick={() => navigator.clipboard.writeText(link)}>{copy.copyLink}</button>{/if}
    <ul>
      {#each status.guests as guest (guest.id)}
        <li>
          <span class="name">{guest.name}</span>
          {#if guest.status === "waiting"}
            <button class="primary" disabled={busy || status.locked} onclick={() => act("admit", guest.id)}>{copy.admit}</button>
            <button disabled={busy} onclick={() => act("reject", guest.id)}>{copy.reject}</button>
          {:else}
            <button class="danger" disabled={busy} onclick={() => act("remove", guest.id)}>{copy.removeGuest}</button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if error || statusError}<p role="alert">{error || statusError}</p>{/if}
  {#if statusError}<button disabled={busy} onclick={() => poller?.nudge()}>{copy.refreshGuestStatus}</button>{/if}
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
