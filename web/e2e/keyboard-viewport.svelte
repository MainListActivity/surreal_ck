<script lang="ts">
  import FieldsModal from "../src/features/editor/modals/FieldsModal.svelte";
  import RosterMeetingScreen from "../src/features/meeting/RosterMeetingScreen.svelte";
  import JijiSupportWidget from "../src/components/JijiSupportWidget.svelte";
  import { editorStore } from "../src/lib/editor-store.svelte";
  import { editorUi } from "../src/features/editor/lib/editor-ui.svelte";

  let { surface }: { surface: string | null } = $props();

  function openFields() {
    if (!editorStore.columns.length) {
      editorStore.columns.push({ key: "name", label: "本地字段", fieldType: "text" });
    }
    editorUi.openFieldEditor("name");
  }
</script>

{#if surface === "meeting"}
  <RosterMeetingScreen pass="local-test" checkLabel="验证信息" checkMode="full" />
{:else if surface === "room"}
  {#await import("../src/features/meeting/MeetingScreen.svelte") then { default: MeetingScreen }}
    <MeetingScreen />
  {/await}
{:else if surface === "form"}
  <JijiSupportWidget />
{:else}
  <button onclick={openFields}>打开字段设置</button>
  <FieldsModal />
{/if}
