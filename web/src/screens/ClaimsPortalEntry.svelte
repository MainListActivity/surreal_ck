<script lang="ts">
  import { apiUnavailable } from "../lib/api-outage";
  import { claimsPortalShellCatalog } from "../lib/i18n/shell";
  import JijiSupportWidget from "../components/JijiSupportWidget.svelte";
  import QuotaToast from "../components/quota/QuotaToast.svelte";
  import ClaimsPortalScreen from "./ClaimsPortalScreen.svelte";

  let { slug, token, initialIdentity }: { slug: string; token: string; initialIdentity?: { name: string; code: string } } = $props();
</script>

{#if $apiUnavailable}
  <p role="status">{$claimsPortalShellCatalog.messages.serviceUnavailable}</p>
{/if}
<QuotaToast />
<ClaimsPortalScreen {slug} {token} {initialIdentity} />
<JijiSupportWidget mobileFooter catalog={claimsPortalShellCatalog} />

<style>
  p {
    position: sticky;
    top: 0;
    z-index: 1;
    margin: 0;
    padding: 10px 16px;
    background: var(--warning-bg, #fff7ed);
    color: var(--text-1);
    text-align: center;
    pointer-events: none;
  }
</style>
