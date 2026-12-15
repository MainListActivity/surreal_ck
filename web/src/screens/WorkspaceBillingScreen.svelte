<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { api } from "../lib/api";
  import { billingCatalog } from "../lib/i18n/billing";
  import { localeTag } from "../lib/i18n/locale";
  import { loadTranscriptionUsage, type TranscriptionUsage } from "../lib/transcription-usage";
  import {
    loadWorkspaceBilling,
    openWorkspaceBillingPortal,
    type BillingPortalIssue,
    type BillingState,
  } from "../lib/workspace-billing";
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
  let transcription = $state<TranscriptionUsage | null>(null);
  let aiCredits = $state<number | null>(null);
  let entitlementBase = $state<string | null>(null);

  onMount(() => {
    if (canManage) void reload();
    void loadUsage();
    return () => lifetime.abort();
  });

  async function loadUsage() {
    const signal = lifetime.signal;
    const usage = await loadTranscriptionUsage(slug, signal).catch(() => null);
    if (signal.aborted || !usage) return;
    transcription = usage;
    try {
      const response = await api.api.workspaces[":slug"]["product-entitlement"].$get({ param: { slug } }, { init: { signal } });
      if (!response.ok) return;
      const { ai, baseSource } = await response.json();
      if (signal.aborted) return;
      if (ai.ledger === "ok") aiCredits = ai.consumableAllowance;
      // 权益基数来源：订阅 active 但基数为 none 即「已退款/已撤销」的用户可感知失配（修复清单⑤）。
      if (typeof baseSource?.kind === "string") entitlementBase = baseSource.kind;
    } catch { /* 转录用量独立于 AI 账本读取。 */ }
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
/>
