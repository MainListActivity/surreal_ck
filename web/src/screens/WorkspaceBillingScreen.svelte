<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { api } from "../lib/api";
  import { getWorkspaceWriteStatus } from "../lib/workspace-store.svelte";
  import { billingCatalog } from "../lib/i18n/billing";
  import { localeTag } from "../lib/i18n/locale";
  import { loadTrialStatus, type TrialStatus } from "../lib/quota/trial";
  import { loadTranscriptionUsage, type TranscriptionUsage } from "../lib/transcription-usage";
  import {
    loadWorkspaceBilling,
    openWorkspaceBillingPortal,
    type BillingPortalIssue,
    type BillingState,
  } from "../lib/workspace-billing";
  import SandboxBillingChange from "./SandboxBillingChange.svelte";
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
  let transcription = $state<TranscriptionUsage | null>(null);
  let aiCredits = $state<number | null>(null);
  let entitlementBase = $state<string | null>(null);

  onMount(() => {
    if (canManage) void reload();
    void loadUsage();
    // 修复清单②：卡片是挂载时一次性抓取，webhook→权益落地有 30-57 秒管道时延。
    // 存活会话里写状态翻转（暂停/恢复/退款）或窗口重新聚焦时重取，避免 banner（LIVE 驱动）
    // 与卡片长期不一致。
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        if (canManage) void reload();
        void loadUsage();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => { document.removeEventListener("visibilitychange", onVisible); lifetime.abort(); };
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

  let usageRevision = 0;
  async function loadUsage() {
    const signal = lifetime.signal;
    const current = ++usageRevision;
    const fresh = () => !signal.aborted && current === usageRevision;
    // No metered transcription on some trials. Never hide the AI ledger behind that result.
    void loadTranscriptionUsage(slug, signal).catch(() => null).then(usage => {
      if (fresh()) transcription = usage;
    });
    void loadTrialStatus(slug, signal).then(value => {
      if (!fresh()) return;
      trial = value;
      trialUnavailable = false;
    }).catch(() => {
      if (!fresh()) return;
      trial = null;
      trialUnavailable = true;
    });
    try {
      const response = await api.api.workspaces[":slug"]["product-entitlement"].$get({ param: { slug } }, { init: { signal } });
      if (!response.ok) throw new Error("entitlement-unavailable");
      const { ai, baseSource } = await response.json();
      if (!fresh()) return;
      aiCredits = ai.ledger === "ok" ? ai.consumableAllowance : null;
      entitlementBase = typeof baseSource?.kind === "string" ? baseSource.kind : null;
    } catch {
      if (!fresh()) return;
      aiCredits = null;
      entitlementBase = null;
    }
  }

  async function reload() {
    billingState = { kind: "loading" };
    try {
      const result = await loadWorkspaceBilling(slug, lifetime.signal);
      if (!lifetime.signal.aborted) billingState = result;
    } catch {
      if (!lifetime.signal.aborted) billingState = { kind: "error" };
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
  onretry={reload}
  onportal={openPortal}
>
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
