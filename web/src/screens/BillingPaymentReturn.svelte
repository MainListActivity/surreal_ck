<script lang="ts">
  import type { CheckoutReturnPhase } from "../lib/billing-checkout-return";
  import type { BillingMessages } from "../lib/i18n/billing.zh";

  let { phase, orderId, copy, onretry }: {
    phase: CheckoutReturnPhase;
    orderId: string;
    copy: BillingMessages;
    onretry?: () => void;
  } = $props();

  let copied = $state<"success" | "manual" | null>(null);

  async function copyOrder() {
    try {
      await navigator.clipboard.writeText(orderId);
      copied = "success";
    } catch {
      copied = "manual";
    }
  }
</script>

<section class="payment-return" aria-label={copy.paymentReturn.title}>
  <h2>{copy.paymentReturn.title}</h2>
  <p role="status">{phase === "checking" ? copy.paymentReturn.checking
    : phase === "unavailable" ? copy.paymentReturn.unavailable
    : phase === "activated" ? copy.paymentReturn.activated : copy.paymentReturn.pending}</p>

  {#if phase === "support"}
    <p>{copy.paymentReturn.delayed} <a href="mailto:yyx1025988443@outlook.com">{copy.paymentReturn.contact}</a></p>
    {#if orderId}
      <p>{copy.paymentReturn.order} <code>{orderId}</code></p>
      <button type="button" onclick={copyOrder}>{copy.paymentReturn.copy}</button>
      {#if copied}
        <p role="status">{copied === "success" ? copy.paymentReturn.copied : copy.paymentReturn.copyManually}</p>
      {/if}
    {/if}
  {:else if phase === "unavailable"}
    <p><a href="mailto:yyx1025988443@outlook.com">{copy.paymentReturn.contact}</a></p>
  {/if}
  {#if phase === "pending" || phase === "support" || phase === "unavailable"}
    <p>{copy.paymentReturn.noRepeat}</p>
  {/if}
  {#if phase === "support" || phase === "unavailable"}
    <button type="button" onclick={onretry}>{copy.retry}</button>
  {/if}
</section>

<style>
  .payment-return { padding: 20px 22px; background: var(--bg, transparent); border: 1px solid var(--border); border-radius: 12px; min-width: 0; }
  h2 { margin: 0 0 8px; font-size: 1.05rem; font-weight: 650; }
  p { margin: 6px 0; }
  code { overflow-wrap: anywhere; user-select: text; }
  a { text-decoration: underline; }
  button { margin: 8px 8px 0 0; padding: 4px 10px; border: 1px solid var(--border); border-radius: 6px; }
</style>
