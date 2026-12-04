<script lang="ts">
  import { editorCatalog } from "../../../lib/i18n/editor";
  import EmptyState from "../../../components/EmptyState.svelte";
  import { History } from "@lucide/svelte";
</script>

<EmptyState icon={History} title={$editorCatalog.messages.recentChanges} desc={$editorCatalog.messages.comingSoon} />
