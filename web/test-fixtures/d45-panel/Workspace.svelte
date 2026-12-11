<script lang="ts">
  import Panel from "../../src/components/WorkspaceSwitcherPanel.svelte";
  let open = $state(false);
</script>
<button onclick={() => open = !open}>toggle panel</button>
<Panel bind:open />
