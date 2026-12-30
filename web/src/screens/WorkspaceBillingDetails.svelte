<script lang="ts">
  import { hostedPrice } from "../lib/hosted-prices";
  import type { CustomerProductEntitlementView } from "@surreal-ck/shared";
  import { productPlanLabel } from "../lib/quota/presentation";
  import { hostedProviderLink } from "../lib/provider-links";
  import type { Snippet } from "svelte";
  import TrialNotice from "../components/quota/TrialNotice.svelte";
  import type { TrialStatus } from "../lib/quota/trial";
  import { checkoutEntry, workspaceCheckoutPath } from "../lib/workspace-direct-checkout";
  import { workspacePath } from "../lib/route";
  import BillingPaymentReturn from "./BillingPaymentReturn.svelte";
  import type { CheckoutReturnPhase } from "../lib/billing-checkout-return";
  import TranscriptionUsage from "../components/quota/TranscriptionUsage.svelte";
  import { quotaMessages } from "../lib/i18n/quota";
  import type { TranscriptionUsage as Usage } from "../lib/transcription-usage";
  import type { BillingMessages } from "../lib/i18n/billing.zh";
  import type { BillingPortalIssue, BillingState } from "../lib/workspace-billing";
  import type { WorkspaceWriteStatus } from "../lib/workspace-write-state";

  let { workspaceName, slug, trial, trialUnavailable = false, transcriptionUnavailable = false, entitlementUnavailable = false, usageLoading = false, lastTrial = null, lastTranscription = null, lastAiCredits = null, onretryUsage, canManage = false, copy, languageTag, state, claimEntry, portalBusy = false, portalIssue, transcription = null, aiCredits = null, entitlementBase = null, currentPlan = null, directCheckout = "disabled", checkoutPlans = [], resourceUsage, changeEntry, paymentPhase = "none", paymentOrder = "", onverifyPayment, onretry, onportal, writeStatus }: {
    workspaceName: string;
    slug?: string;
    trial?: TrialStatus | null;
    trialUnavailable?: boolean;
    transcriptionUnavailable?: boolean;
    entitlementUnavailable?: boolean;
    usageLoading?: boolean;
    lastTrial?: TrialStatus | null;
    lastTranscription?: Usage | null;
    lastAiCredits?: number | null;
    onretryUsage?: () => void;
    canManage?: boolean;
    copy: BillingMessages;
    languageTag: string;
    state: BillingState;
    writeStatus?: WorkspaceWriteStatus;
    claimEntry?: Snippet;
    portalBusy?: boolean;
    portalIssue?: BillingPortalIssue | null;
    transcription?: Usage | null;
    aiCredits?: number | null;
    entitlementBase?: string | null;
    currentPlan?: CustomerProductEntitlementView["baseSource"] | null;
    checkoutPlans?: string[];
    directCheckout?: "available" | "legacy-pending" | "disabled";
    resourceUsage?: Snippet;
    changeEntry?: Snippet;
    paymentPhase?: CheckoutReturnPhase;
    paymentOrder?: string;
    onverifyPayment?: () => void;
    onretry?: () => void;
    onportal?: () => void;
  } = $props();

  const date = $derived(new Intl.DateTimeFormat(languageTag, { dateStyle: "medium" }));
  const dateTime = $derived(new Intl.DateTimeFormat(languageTag, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    timeZoneName: "short",
  }));
  const number = $derived(new Intl.NumberFormat(languageTag));
  const hours = $derived(new Intl.NumberFormat(languageTag, { maximumFractionDigits: 2 }));
  const usageFailed = $derived(trialUnavailable || transcriptionUnavailable || entitlementUnavailable);
  const hasPaymentReturn = $derived(paymentPhase !== "none" && state.kind !== "forbidden");
  const waitingForPaymentReturn = $derived(hasPaymentReturn && paymentPhase !== "activated");
  const quotaCopy = $derived(quotaMessages[languageTag.startsWith("zh") ? "zh" : "en"]);

  function label(choices: Record<string, string>, value: string | null) {
    return value && Object.hasOwn(choices, value) ? choices[value] : copy.unknown;
  }

  // 用户可感知状态（修复清单⑤）：Paddle active/trialing 但权益基数为 none（全额退款/撤销）时，
  // 不照搬 Paddle 原始状态——客户实际已无权益、工作区只读。entitlementBase 未取到（null）时不覆盖。
  function accessRevoked(status: string): boolean {
    return (status === "active" || status === "trialing") && entitlementBase === "none";
  }

  function money(value: string | null, currency: string | null) {
    if (!value || !/^-?\d+$/u.test(value) || !currency || !/^[A-Z]{3}$/u.test(currency)) return copy.unavailable;
    const format = new Intl.NumberFormat(languageTag, { style: "currency", currency });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 0;
    const minor = BigInt(value);
    if (!digits) return format.format(minor);
    // 用整数拆分金额，保留每一位最小货币单位和小于一元时的负号。
    const scale = 10n ** BigInt(digits);
    const whole = minor / scale;
    const fraction = (minor < 0n ? -minor : minor) % scale;
    const localizedFraction = new Intl.NumberFormat(languageTag, {
      useGrouping: false, minimumIntegerDigits: digits,
    }).format(fraction);
    return format.formatToParts(whole === 0n && minor < 0n ? -0 : whole)
      .map((part) => part.type === "fraction" ? localizedFraction : part.value)
      .join("");
  }
</script>

<section class="billing-screen" lang={languageTag} aria-label={copy.title}>
  <div class="billing-layout">
    <header class="page-head">
      <h1>{state.kind === "forbidden" ? copy.sharedUsage : copy.title}</h1>
      <p>{workspaceName}</p>
    </header>

    {#if trial && !hasPaymentReturn}
      <TrialNotice {trial} language={languageTag.startsWith("zh") ? "zh" : "en"} admin={canManage} details={canManage && state.kind !== "forbidden"} />
    {:else if trialUnavailable && !hasPaymentReturn}
      <p class="card message" role="status">{quotaCopy.trialError}
        {#if lastTrial}
          <span>{copy.usageLastRead} {lastTrial.state === "active" ? quotaCopy.trialActive : lastTrial.state === "ended" ? quotaCopy.trialEnded : lastTrial.state === "provisioning" ? quotaCopy.trialProvisioning : lastTrial.state === "converted" ? quotaCopy.trialConverted : copy.unknown}</span>
        {/if}
      </p>
    {/if}

    {#if !waitingForPaymentReturn && (usageFailed || usageLoading)}
      <div class="card error-card usage-read-state">
        {#if usageFailed}<p role="alert">{copy.usageReadFailed}</p>{/if}
        {#if usageLoading}<p role="status">{copy.usageLoading}</p>{/if}
        {#if usageFailed && onretryUsage}
          <button class="secondary-btn" type="button" disabled={usageLoading} onclick={onretryUsage}>{copy.retry}</button>
        {/if}
      </div>
    {/if}

    {#if canManage && state.kind === "ready" && !waitingForPaymentReturn && currentPlan?.planName}
      <section class="card summary" aria-label={copy.plan}>
        <div><span>{copy.plan}</span><strong>{productPlanLabel(currentPlan.planName, currentPlan.planKey, languageTag.startsWith("zh") ? "zh" : "en", currentPlan.planNameEn)}</strong></div>
      </section>
    {/if}

    {#if transcription || aiCredits !== null || transcriptionUnavailable || entitlementUnavailable}
      <section class="card summary" aria-label={quotaCopy.aria}>
        <div>
          <span>{quotaCopy.aiCredits}</span>
          <strong>{aiCredits === null ? copy.unavailable : quotaCopy.available(number.format(aiCredits))}</strong>
          {#if entitlementUnavailable && lastAiCredits !== null}
            <small>{copy.usageLastRead} {quotaCopy.available(number.format(lastAiCredits))}</small>
          {/if}
          {#if aiCredits === 0 && trial?.state !== "ended"}
            <p role="status">{quotaCopy.aiEmpty}</p>
          {/if}
        </div>
        <TranscriptionUsage usage={transcription} {languageTag} />
        {#if transcriptionUnavailable}
          <div>
            <span>{quotaCopy.transcriptionQuota}</span>
            <strong>{copy.unavailable}</strong>
            {#if lastTranscription}
              <small>{copy.usageLastRead} {quotaCopy.transcriptionHours(lastTranscription.usedHours > 0 && lastTranscription.usedHours < 0.01 ? `<${hours.format(0.01)}` : hours.format(lastTranscription.usedHours), hours.format(lastTranscription.totalHours))}</small>
            {/if}
          </div>
        {/if}
      </section>
    {/if}

    {#if canManage && state.kind === "ready" && !waitingForPaymentReturn && resourceUsage}
      {@render resourceUsage()}
    {/if}

    {#if hasPaymentReturn}
      <BillingPaymentReturn phase={paymentPhase} orderId={paymentOrder} {copy}
        onretry={paymentPhase === "unavailable" ? onverifyPayment : onretry} />
    {/if}

    {#if waitingForPaymentReturn}
      <!-- While the verified or returning checkout is unresolved, do not offer another payment. -->
    {:else if state.kind === "forbidden"}
      <p class="card message" role="status">{writeStatus === "lapsed" ? copy.contactWorkspaceAdmin : copy.forbidden}</p>
    {:else if state.kind === "loading"}
      <p class="card message" role="status">{copy.loading}</p>
    {:else if state.kind === "error"}
      <div class="card error-card">
        <p role="alert">{copy.loadFailed}</p>
        <button class="secondary-btn" type="button" onclick={onretry}>{copy.retry}</button>
      </div>
    {:else if state.kind === "ready"}
      {@const { subscription, transactions, canManageSubscription, revokedRenewal } = state.billing}
      {@const verifyRenewal = revokedRenewal?.kind === "renewing" || revokedRenewal?.kind === "unknown"}
      {@const nextChargeAt = revokedRenewal
        ? revokedRenewal.kind === "renewing" ? revokedRenewal.nextBilledAt : null
        : subscription?.nextBilledAt}
      {@const buy = checkoutEntry({ subscriptionStatus: subscription?.status ?? null, canManage, hasPaidAccess: entitlementBase === "subscription" })}
      {#if buy === "checkout" && directCheckout === "available" && checkoutPlans.length}
        <section class="card">
          <h2>{copy.upgradeWorkspace}</h2>
          {#each checkoutPlans as plan (plan)}
            {@const price = hostedPrice(plan, languageTag.startsWith("zh") ? "zh" : "en")}
            {#if price}<p>{label(copy.plans, plan)} · {price}</p>{/if}
          {/each}
        </section>
      {/if}
      {#if subscription}
        {@const overdue = subscription.status === "past_due" && writeStatus === "lapsed"}
        <section class="card" aria-label={copy.subscription}>
          <div class="card-heading">
            <h2>{copy.subscription}</h2>
            {#if canManageSubscription && (verifyRenewal || !overdue || canManage)}
              <button class="secondary-btn" type="button" disabled={portalBusy} onclick={onportal}>
                {portalBusy ? copy.openingPortal : overdue && !verifyRenewal ? copy.resolvePayment : copy.manageSubscription}
                <span class="sr-only"> ({copy.opensInNewWindow})</span>
              </button>
            {/if}
          </div>
          {#if portalIssue}
            <p class="portal-error" role="alert">{copy[portalIssue]}</p>
          {:else if overdue && !revokedRenewal}
            <p class="portal-note">{canManageSubscription && canManage ? copy.pastDueRecovery : copy.contactWorkspaceAdmin}</p>
          {:else if !canManageSubscription && !revokedRenewal}
            <p class="portal-note">{copy.portalUnavailable}</p>
          {/if}
          {#if revokedRenewal?.kind === "renewing"}
            <p class="portal-note" role="status">
              {copy.revokedRenewal.known(copy.revokedRenewal.causes[revokedRenewal.cause], dateTime.format(new Date(revokedRenewal.nextBilledAt)))}
            </p>
          {:else if revokedRenewal?.kind === "unknown"}
            <p class="portal-note" role="status">
              {copy.revokedRenewal.unknown(copy.revokedRenewal.causes[revokedRenewal.cause])}
            </p>
          {:else if revokedRenewal?.kind === "contact"}
            <p class="portal-note" role="status">{copy.revokedRenewal.contact}</p>
          {/if}
          <dl class="summary">
            <div><dt>{copy.plan}</dt><dd>{label(copy.plans, subscription.planCode)}</dd></div>
            <div><dt>{copy.seats}</dt><dd>{subscription.seats === null ? copy.unavailable : number.format(subscription.seats)}</dd></div>
            <div>
              <dt>{copy.status}</dt>
              <dd><span class="status" class:active={subscription.status === "active" && !accessRevoked(subscription.status)}>
                {subscription.status === "trialing" && (trial?.state === "ended" || writeStatus === "lapsed")
                  ? quotaCopy.trialEnded : accessRevoked(subscription.status) ? copy.accessRevoked : label(copy.subscriptionStatuses, subscription.status)}
              </span></dd>
            </div>
            <div>
              <dt>{copy.billingPeriod}</dt>
              <dd>
                {#if subscription.currentPeriodStart && subscription.currentPeriodEnd}
                  <time datetime={subscription.currentPeriodStart}>{date.format(new Date(subscription.currentPeriodStart))}</time>
                  –
                  <time datetime={subscription.currentPeriodEnd}>{date.format(new Date(subscription.currentPeriodEnd))}</time>
                {:else}
                  {copy.unavailable}
                {/if}
              </dd>
            </div>
            <div>
              <dt>{copy.nextCharge}</dt>
              <dd>
                {#if nextChargeAt}
                  <time datetime={nextChargeAt}>{dateTime.format(new Date(nextChargeAt))}</time>
                {:else}
                  {copy.unavailable}
                {/if}
              </dd>
            </div>
            <div>
              <dt>{copy.scheduledCancellation}</dt>
              <dd>{subscription.scheduledCancellation === null ? copy.unavailable : subscription.scheduledCancellation ? copy.yes : copy.no}</dd>
            </div>
            {#if subscription.cancellationAt}
              <div>
                <dt>{copy.expiration}</dt>
                <dd>
                  {subscription.status === "canceled" ? copy.expiredOn : copy.expiresOn}
                  <time datetime={subscription.cancellationAt}>{date.format(new Date(subscription.cancellationAt))}</time>
                  {#if subscription.status !== "canceled"}{copy.accessUntilPeriodEnd}{/if}
                </dd>
              </div>
            {/if}
          </dl>
          {#if subscription.status === "canceled"}
            {#if buy === "checkout" && slug && directCheckout !== "disabled"}
              <a class="primary-btn" href={workspaceCheckoutPath(slug)}>{directCheckout === "legacy-pending" ? copy.reviewEarlierCheckout : copy.upgradeWorkspace}</a>
            {:else if buy === "contact-admin"}
              <p role="status">{copy.contactWorkspaceAdmin}</p>
            {/if}
          {/if}
          {#if canManage && state.billing.canChangeSandboxSubscription}
            {@render changeEntry?.()}
          {/if}
        </section>

      {:else if paymentPhase !== "activated"}
        <section class="card unbound">
          <h2>{copy.unbound}</h2>
          <p>{directCheckout === "disabled" ? copy.planDescription : copy.directPlanDescription}</p>
          <div class="actions">
            {#if directCheckout === "disabled"}
              {#if canManage && slug}
                <a class="primary-btn" href={workspacePath(slug, "admin")}>{copy.upgradeWorkspace}</a>
              {/if}
              {#if hostedProviderLink("pricing")}<a class="secondary-btn" href={hostedProviderLink("pricing")} target="_blank" rel="noopener noreferrer">
                {copy.upgrade}<span class="sr-only"> ({copy.opensInNewWindow})</span>
              </a>{/if}
            {:else if buy === "checkout" && slug}
              <a class="primary-btn" href={workspaceCheckoutPath(slug)}>{directCheckout === "legacy-pending" ? copy.reviewEarlierCheckout : copy.upgradeWorkspace}</a>
            {:else if buy === "contact-admin"}
              <p role="status">{copy.contactWorkspaceAdmin}</p>
            {/if}
            {@render claimEntry?.()}
          </div>
        </section>
      {/if}
      {#if subscription || transactions.length}
        <section class="card" aria-label={copy.transactions}>
          <div class="card-heading">
            <h2>{copy.transactions}</h2>
            {#if canManageSubscription && transactions.length}
              <button class="secondary-btn" type="button" disabled={portalBusy} onclick={onportal}>
                {portalBusy ? copy.openingPortal : copy.receipts}
              </button>
            {/if}
          </div>
          {#if transactions.length === 0}
            <p class="transactions-empty">{copy.noTransactions}</p>
          {:else}
            <div class="table-scroll">
              <table aria-label={copy.transactions}>
                <thead><tr>
                  <th scope="col">{copy.updatedAt}</th>
                  <th scope="col" class="numeric">{copy.amount}</th>
                  <th scope="col">{copy.currency}</th>
                  <th scope="col" class="numeric">{copy.tax}</th>
                  <th scope="col">{copy.status}</th>
                </tr></thead>
                <tbody>
                  {#each transactions as transaction (transaction.id)}
                    <tr>
                      <td>
                        {#if transaction.occurredAt}
                          <time datetime={transaction.occurredAt}>{dateTime.format(new Date(transaction.occurredAt))}</time>
                        {:else}
                          {copy.unavailable}
                        {/if}
                      </td>
                      <td class="numeric">{money(transaction.amountMinor, transaction.currency)}</td>
                      <td>{transaction.currency ?? copy.unavailable}</td>
                      <td class="numeric">{money(transaction.taxMinor, transaction.currency)}</td>
                      <td>
                        {label(copy.transactionStatuses, transaction.status)}
                        {#if transaction.refunds.length}
                          <ul class="refunds">
                            {#each transaction.refunds as refund (refund.id)}
                              <li>
                                {money(refund.amountMinor, refund.currency)}
                                {#if refund.occurredAt}
                                  · <time datetime={refund.occurredAt}>{dateTime.format(new Date(refund.occurredAt))}</time>
                                {/if}
                              </li>
                            {/each}
                          </ul>
                        {/if}
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </section>
      {/if}
    {/if}
  </div>
</section>

<style>
  .billing-screen {
    height: 100%;
    overflow: auto;
    background: var(--bg);
    color: var(--text-1);
  }

  .billing-layout {
    display: grid;
    gap: 22px;
    max-width: 1096px;
    margin: 0 auto;
    padding: 36px clamp(16px, 4vw, 48px);
  }

  h1, h2, p, dl, dd { margin: 0; }
  h1 { font-size: clamp(24px, 3vw, 30px); font-weight: 700; }
  h2 { font-size: 17px; font-weight: 650; }
  p { color: var(--text-2); line-height: 1.55; }
  .page-head p { margin-top: 4px; overflow-wrap: anywhere; }

  .card {
    min-width: 0;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface-2);
  }

  .card-heading, .error-card {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 18px 22px;
  }

  section.summary > div {
    display: grid;
    gap: 5px;
    overflow-wrap: anywhere;
  }

  .summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(250px, 100%), 1fr));
    gap: 20px 24px;
    padding: 20px 22px;
    border-top: 1px solid var(--border);
  }

  dt {
    color: var(--text-2);
    font-size: 13px;
  }

  dd { margin-top: 5px; font-weight: 600; }

  .status {
    display: inline-block;
    padding: 2px 9px;
    border-radius: 999px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 13px;
  }

  .status.active { background: var(--success-bg); color: var(--success); }

  .card-heading button {
    max-width: 100%;
    padding-block: 6px;
    line-height: 1.35;
    white-space: normal;
  }

  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; text-align: left; font-size: 14px; }

  th, td {
    padding: 11px 16px;
    border-top: 1px solid var(--border);
    white-space: nowrap;
  }

  th:first-child, td:first-child { padding-left: 22px; }
  th:last-child, td:last-child { padding-right: 22px; }
  th { background: var(--surface); color: var(--text-2); font-weight: 600; }
  .numeric { text-align: right; font-variant-numeric: tabular-nums; }
  .refunds { margin: 4px 0 0; padding: 0; list-style: none; color: var(--text-2); font-size: 12px; }

  .message, .transactions-empty, .unbound { padding: 20px 22px; }
  .transactions-empty { border-top: 1px solid var(--border); }
  .portal-error, .portal-note { padding: 0 22px 16px; }
  .portal-error { color: var(--error); }
  .portal-note { color: var(--text-2); }
  .unbound p { margin-top: 6px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
  .actions a { text-decoration: none; }

  @media (max-width: 960px) {
    button { min-height: 40px; }
    .card-heading { flex-wrap: wrap; }
  }
</style>
