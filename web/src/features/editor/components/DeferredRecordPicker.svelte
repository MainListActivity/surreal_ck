<script lang="ts">
  import type { ComponentProps } from "svelte";
  import type Picker from "../../../components/RecordPicker.svelte";
  import LazyScreen from "../../../components/LazyScreen.svelte";

  let props: ComponentProps<typeof Picker> = $props();
</script>

<LazyScreen load={() => import("../../../components/RecordPicker.svelte")}>
  {#snippet children(RecordPicker)}
    <RecordPicker {...props} />
  {/snippet}
</LazyScreen>
