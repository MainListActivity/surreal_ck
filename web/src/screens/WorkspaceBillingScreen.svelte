<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { billingCatalog } from "../lib/i18n/billing";
  import { localeTag } from "../lib/i18n/locale";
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

  onMount(() => {
    if (canManage) void reload();
    return () => lifetime.abort();
  });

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
  onretry={reload}
  onportal={openPortal}
/>
