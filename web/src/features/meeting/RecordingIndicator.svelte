<script lang="ts">
  let { active, interrupted, activeLabel, interruptedLabel }:
    { active: boolean; interrupted: boolean; activeLabel: string; interruptedLabel: string } = $props();
</script>
{#if interrupted}
  <p class="recording" role="alert">{interruptedLabel}</p>
{:else if active}
  <p class="recording" role="status"><span aria-hidden="true">●</span>{activeLabel}</p>
{/if}
<style>
  .recording { position: sticky; top: 0.5rem; z-index: 2; display: flex; width: fit-content; align-items: center; gap: 0.5rem; margin: 0; padding: 0.4rem 0.85rem; border-radius: var(--radius-pill); background: #a40018; color: #fff; font-size: var(--fs-sm); font-weight: 650; box-shadow: var(--shadow-md); }
</style>
