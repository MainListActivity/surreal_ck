<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import type { CustomerProductEntitlementView } from "@surreal-ck/shared";
  import { api } from "../lib/api";
  import { getWorkspaceWriteStatus } from "../lib/workspace-store.svelte";
  import { billingCatalog } from "../lib/i18n/billing";
  import { localeTag } from "../lib/i18n/locale";
  import { loadTrialStatus, type TrialStatus } from "../lib/quota/trial";
  import { loadTranscriptionUsage, type TranscriptionUsage } from "../lib/transcription-usage";
  import {
    loadWorkspaceBilling,
    loadCheckoutPaymentReturn,
    openWorkspaceBillingPortal,
    type BillingPortalIssue,
    type BillingState,
  } from "../lib/workspace-billing";
  import {
    activationPhase, checkoutReturnPollDelay, readCheckoutReturn,
    type CheckoutPaymentReview, type CheckoutReturnCandidate,
  } from "../lib/billing-checkout-return";
  import SandboxBillingChange from "./SandboxBillingChange.svelte";
  import QuotaOverview from "../components/quota/QuotaOverview.svelte";
  import WorkspaceBillingDetails from "./WorkspaceBillingDetails.svelte";

  let { slug, workspaceName, canManage, claimEntry }: {
    slug: string;
    workspaceName: string;
    canManage: boolean;
    claimEntry?: Snippet;
  } = $props();

  const lifetime = new AbortController();
  let billingState = $state<BillingState>({ kind: "loading" });
  let portalBusy = $state(false);
  let portalIssue = $state<BillingPortalIssue | null>(null);
  let trial = $state<TrialStatus | null>(null);
  let trialUnavailable = $state(false);
  let transcriptionUnavailable = $state(false);
  let entitlementUnavailable = $state(false);
  let usagePending = $state({ trial: true, transcription: true, entitlement: true });
  // Previous successful reads are display snapshots only, never entitlement inputs.
  let lastTrial = $state<TrialStatus | null>(null);
  let lastTranscription = $state<TranscriptionUsage | null>(null);
  let lastAiCredits = $state<number | null>(null);
  let transcription = $state<TranscriptionUsage | null>(null);
  let aiCredits = $state<number | null>(null);
  let entitlementBase = $state<string | null>(null);
  let currentPlan = $state<CustomerProductEntitlementView["baseSource"] | null>(null);
  let checkoutPlans = $state<string[]>([]);
  let directCheckout = $state<"available" | "legacy-pending" | "disabled">("disabled");

  let returnCandidate: CheckoutReturnCandidate | null = null;
  let paymentReview = $state<CheckoutPaymentReview>({ kind: "none" });
  let checkoutNow = $state(Date.now());
  let verifyingReturn = $state(false);
  let verifyAttempt = $state(0);
  const checkoutOrder = $derived(paymentReview.kind === "received" ? paymentReview : null);
  const orderInLedger = $derived(!!checkoutOrder && billingState.kind === "ready"
    && billingState.billing.transactions.some((transaction) => transaction.id === checkoutOrder?.orderId && transaction.status === "completed"));
  const paymentPhase = $derived(activationPhase(paymentReview, checkoutNow, orderInLedger && entitlementBase === "subscription"));

  onMount(() => {
    if (canManage) {
      returnCandidate = readCheckoutReturn(slug, new URL(window.location.href),
        { getItem: (key) => sessionStorage.getItem(key), setItem: (key, value) => sessionStorage.setItem(key, value),
          removeItem: (key) => sessionStorage.removeItem(key) },
        (url) => history.replaceState(history.state, "", url));
      if (returnCandidate) void verifyReturn();
      void reload();
    }
    void loadUsage();
    // 修复清单②：卡片是挂载时一次性抓取，webhook→权益落地有 30-57 秒管道时延。
    // 存活会话里写状态翻转（暂停/恢复/退款）或窗口重新聚焦时重取，避免 banner（LIVE 驱动）
    // 与卡片长期不一致。
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        checkoutNow = Date.now();
        if (canManage) void reload();
        void loadUsage();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => { document.removeEventListener("visibilitychange", onVisible); lifetime.abort(); };
  });

  async function verifyReturn(reset = false) {
    if (!returnCandidate || verifyingReturn || !canManage) return;
    if (reset) verifyAttempt = 0;
    verifyingReturn = true;
    verifyAttempt += 1;
    paymentReview = { kind: "checking" };
    const signal = lifetime.signal;
    const result = await loadCheckoutPaymentReturn(slug, returnCandidate, signal).catch(() => ({ kind: "unavailable" }) as const);
    if (signal.aborted) return;
    checkoutNow = Date.now();
    paymentReview = result.kind === "checking" || result.kind === "unavailable"
      ? { kind: verifyAttempt >= 5 ? "unavailable" : "checking" }
      : result;
    verifyingReturn = false;
    if (result.kind === "received") void refreshPaymentActivation();
  }

  $effect(() => {
    if (paymentReview.kind !== "checking" || verifyingReturn || verifyAttempt < 1) return;
    const timer = setTimeout(() => void verifyReturn(), 1_000 * 2 ** verifyAttempt);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!checkoutOrder || !canManage) return;
    const delay = checkoutReturnPollDelay(paymentPhase, checkoutNow, Date.parse(checkoutOrder.paidAt));
    if (delay === null) return;
    const timer = setTimeout(() => void refreshPaymentActivation(), delay);
    return () => clearTimeout(timer);
  });

  // 只在 settled 状态（writable/lapsed）之间翻转时重取——进表初始 checking→settled 不算变化。
  let lastWriteStatus = "";
  $effect(() => {
    const status = getWorkspaceWriteStatus();
    const settled = (value: string) => value === "writable" || value === "lapsed";
    if (settled(lastWriteStatus) && settled(status) && status !== lastWriteStatus) {
      if (canManage) void reload();
      void loadUsage();
    }
    lastWriteStatus = status;
  });

  let refreshingActivation = false;
  async function refreshPaymentActivation() {
    if (refreshingActivation || lifetime.signal.aborted) return;
    refreshingActivation = true;
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(7_000)]);
      await Promise.all([reload(signal), loadUsage(signal)]);
    } finally {
      refreshingActivation = false;
      if (!lifetime.signal.aborted) checkoutNow = Date.now();
    }
  }

  let usageRevision = 0;
  async function loadUsage(signal = lifetime.signal) {
    const current = ++usageRevision;
    const fresh = () => !signal.aborted && current === usageRevision;
    usagePending = { trial: true, transcription: true, entitlement: true };
    const settled = (key: keyof typeof usagePending) => {
      if (!lifetime.signal.aborted && current === usageRevision) usagePending[key] = false;
    };
    // No metered transcription on some trials. Never hide the AI ledger behind that result.
    void loadTranscriptionUsage(slug, signal).then(usage => {
      if (!fresh()) return;
      transcription = usage;
      lastTranscription = usage;
      transcriptionUnavailable = false;
    }).catch(() => {
      if (!fresh()) return;
      transcription = null;
      transcriptionUnavailable = true;
    }).finally(() => settled("transcription"));
    void loadTrialStatus(slug, signal).then(value => {
      if (!fresh()) return;
      trial = value;
      lastTrial = value;
      trialUnavailable = false;
    }).catch(() => {
      if (!fresh()) return;
      trial = null;
      trialUnavailable = true;
    }).finally(() => settled("trial"));
    try {
      const response = await api.api.workspaces[":slug"]["product-entitlement"].$get({ param: { slug } }, { init: { signal } });
      if (!response.ok) throw new Error("entitlement-unavailable");
      const { ai, baseSource } = await response.json();
      if (!fresh()) return;
      currentPlan = baseSource;
      aiCredits = ai.ledger === "ok" ? ai.consumableAllowance : null;
      lastAiCredits = aiCredits;
      entitlementUnavailable = false;
      entitlementBase = typeof baseSource?.kind === "string" ? baseSource.kind : null;
    } catch {
      if (!fresh()) return;
      aiCredits = null;
      entitlementBase = null;
      currentPlan = null;
      entitlementUnavailable = true;
    } finally {
      settled("entitlement");
    }
  }

  function retryUsage() {
    if (usagePending.trial || usagePending.transcription || usagePending.entitlement) return;
    void loadUsage();
  }

  let billingRevision = 0;
  async function reload(signal = lifetime.signal) {
    const current = ++billingRevision;
    if (paymentReview.kind === "none") billingState = { kind: "loading" };
    try {
      const result = await loadWorkspaceBilling(slug, signal);
      if (lifetime.signal.aborted || current !== billingRevision) return;
      billingState = result;
      if (result.kind === "forbidden") paymentReview = { kind: "none" };
      const subscriptionStatus = result.kind === "ready" ? result.billing.subscription?.status : undefined;
      if (result.kind !== "ready" || (subscriptionStatus && subscriptionStatus !== "canceled")) {
        checkoutPlans = [];
        directCheckout = "disabled";
        return;
      }
      // No fixed-checkout entry until the authoritative per-workspace status is known.
      const availability = await api.api.workspaces[":slug"].billing.checkout.$get({ param: { slug } }, { init: { signal } })
        .then(async response => response.ok ? await response.json() : undefined).catch(() => undefined);
      if (lifetime.signal.aborted || current !== billingRevision) return;
      checkoutPlans = availability?.available ? availability.plans ?? [] : [];
      directCheckout = availability?.legacyVerificationPending ? "legacy-pending"
        : availability?.available && availability.plans?.length ? "available" : "disabled";
    } catch {
      if (!lifetime.signal.aborted && current === billingRevision) billingState = { kind: "error" };
    }
  }

  async function reloadAfterSandboxChange() {
    void loadUsage();
    try {
      const result = await loadWorkspaceBilling(slug, lifetime.signal);
      if (!lifetime.signal.aborted && result.kind !== "error") billingState = result;
    } catch {
      // Leave the current page in place. The sandbox change receipt remains visible independently.
    }
  }

  async function openPortal() {
    if (portalBusy) return;
    portalBusy = true;
    portalIssue = null;
    const issue = await openWorkspaceBillingPortal(slug, lifetime.signal);
    if (!lifetime.signal.aborted) {
      if (issue === "forbidden") billingState = { kind: "forbidden" };
      portalIssue = issue;
      portalBusy = false;
    }
  }
</script>

<WorkspaceBillingDetails
  {workspaceName}
  {slug}
  {trial}
  {trialUnavailable}
  {transcriptionUnavailable}
  {entitlementUnavailable}
  usageLoading={usagePending.trial || usagePending.transcription || usagePending.entitlement}
  {lastTrial}
  {lastTranscription}
  {lastAiCredits}
  onretryUsage={retryUsage}
  {canManage}
  writeStatus={getWorkspaceWriteStatus()}
  {claimEntry}
  state={canManage ? billingState : { kind: "forbidden" }}
  copy={$billingCatalog.messages}
  languageTag={localeTag($billingCatalog.language)}
  {portalBusy}
  {portalIssue}
  {transcription}
  {aiCredits}
  {entitlementBase}
  {currentPlan}
  {directCheckout}
  {checkoutPlans}
  paymentPhase={canManage ? paymentPhase : "none"}
  paymentOrder={checkoutOrder?.orderId ?? ""}
  onverifyPayment={() => void verifyReturn(true)}
  onretry={() => void (checkoutOrder ? refreshPaymentActivation() : reload())}
  onportal={openPortal}
>
  {#snippet resourceUsage()}
    {#key slug}<QuotaOverview {slug} embedded billingTrial={trial} />{/key}
  {/snippet}
  {#snippet changeEntry()}
    {#if billingState.kind === "ready" && billingState.billing.subscription}
      <SandboxBillingChange {slug} copy={$billingCatalog.messages}
        languageTag={localeTag($billingCatalog.language)}
        currentPeriodEnd={billingState.billing.subscription.currentPeriodEnd}
        periodEndEnabled={billingState.billing.canScheduleSandboxPeriodEndChange === true}
        onapplied={reloadAfterSandboxChange}
      />
    {/if}
  {/snippet}
</WorkspaceBillingDetails>
