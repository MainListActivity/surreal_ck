<script lang="ts">
  import NoWorkspaceScreen from "../../src/screens/NoWorkspaceScreen.svelte";
  import WorkspaceSwitcherPanel from "../../src/components/WorkspaceSwitcherPanel.svelte";
  const params = new URLSearchParams(window.location.search);
</script>

{#if params.has("list")}
  <div style="width: 256px; background: var(--surface)">
    <WorkspaceSwitcherPanel open />
  </div>
{:else}
  <NoWorkspaceScreen canCreate={!params.has("read-only")} />
{/if}
