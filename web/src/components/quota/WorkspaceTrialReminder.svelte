<script lang="ts">
  import { getCurrentUser, getEnteredWorkspace } from "../../lib/workspace-store.svelte";
  import TrialExpiryReminder from "./TrialExpiryReminder.svelte";

  let { slug }: { slug: string } = $props();
  const workspace = $derived(getEnteredWorkspace());
  const subject = $derived(getCurrentUser()?.subject);
</script>

{#if workspace?.slug === slug && subject}
  {#key JSON.stringify([subject, workspace.dbName, slug, workspace.role])}
    <TrialExpiryReminder {slug} {subject} database={workspace.dbName} admin={workspace.role === "admin"} />
  {/key}
{/if}
