<script lang="ts">
  import { onMount } from "svelte";
  import { upgradeProbePath } from "@surreal-ck/shared/delivery-upgrade";
  import { authFetch } from "../lib/api";
  import { login } from "../lib/auth";
  import { deliveryCatalog } from "../lib/i18n/delivery";

  let { id }: { id: string } = $props();
  let verified = $state(false);
  let busy = $state(false);
  const copy = $derived($deliveryCatalog.messages.probe);
  let error = $state<"unavailable" | "denied" | "retryLogin" | "loginFailed" | null>(null);

  async function verify() {
    busy = true;
    error = null;
    try {
      const response = await authFetch(`/api/self-host/upgrade-probe/${id}`, { method: "POST" });
      verified = response.status === 204;
      if (!verified) error = response.status === 404 ? "unavailable" : "denied";
    } catch {
      error = "retryLogin";
    } finally {
      busy = false;
    }
  }

  async function signIn() {
    busy = true;
    error = null;
    try {
      await login(`${upgradeProbePath(id)}?afterLogin=1`, { force: true });
    } catch {
      error = "loginFailed";
      busy = false;
    }
  }

  onMount(() => {
    if (new URLSearchParams(location.search).get("afterLogin") === "1") void verify();
  });
</script>

<main class="probe" aria-live="polite">
  <h1>{copy.title}</h1>
  {#if verified}
    <p>{copy.verified}</p>
  {:else}
    <p>{copy.hint}</p>
    {#if error}<p role="alert">{copy[error]}</p>{/if}
    <button type="button" disabled={busy} onclick={signIn}>{busy ? copy.checking : copy.signIn}</button>
  {/if}
</main>

<style>
  .probe { max-width: 38rem; margin: 12vh auto; padding: 24px; display: grid; gap: 16px; color: var(--text-1); }
  h1 { font-size: 22px; }
  button { justify-self: start; padding: 8px 14px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface-2); }
</style>
