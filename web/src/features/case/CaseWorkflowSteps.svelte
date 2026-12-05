<script lang="ts">
  import { caseWorkflowCatalog } from "../../lib/i18n/case-workflow";
  import type { CaseStep, CaseStepAction, CaseStepKey } from "../../lib/case-workflow";

  /**
   * 案件办理步进条。`summary` 用在首页：每步带主操作按钮；
   * `nav` 用在工作台左栏：整步可点选，当前查看的步骤高亮。
   */
  let {
    steps,
    variant = "summary",
    selected,
    onaction,
    onselect,
    disabled = () => false,
  }: {
    steps: CaseStep[];
    variant?: "summary" | "nav";
    selected?: CaseStepKey;
    onaction?: (action: CaseStepAction) => void;
    onselect?: (key: CaseStepKey) => void;
    disabled?: (action: CaseStepAction) => boolean;
  } = $props();
</script>

<ol class="case-steps" class:nav={variant === "nav"}>
  {#each steps as step, index (step.key)}
    <li class={`case-step ${step.state}`} class:selected={selected === step.key}
      aria-current={variant === "summary" && step.state === "current" ? "step" : undefined}>
      {#if variant === "nav"}
        <button type="button" class="step-select" aria-current={selected === step.key ? "page" : undefined}
          onclick={() => onselect?.(step.key)}>
          <span class="step-index" aria-hidden="true">{step.state === "done" ? "✓" : index + 1}</span>
          <span class="step-body">
            <strong>{step.title}</strong>
            <span class="step-metric">{step.metric}</span>
          </span>
          {#if step.state === "current"}<span class="current-tag">{$caseWorkflowCatalog.messages.current}</span>{/if}
        </button>
      {:else}
        <span class="step-index" aria-hidden="true">{step.state === "done" ? "✓" : index + 1}</span>
        <div class="step-body">
          <strong>{step.title}</strong>
          <span class="step-metric">{step.metric}</span>
          {#if step.state === "current"}<span class="step-hint">{step.hint}</span>{/if}
        </div>
        <div class="step-actions">
          <button type="button" class={step.state === "current" ? "step-btn primary" : "step-btn"}
            disabled={disabled(step.primary.action)}
            title={disabled(step.primary.action) ? $caseWorkflowCatalog.messages.adminRequired : undefined}
            onclick={() => onaction?.(step.primary.action)}>{step.primary.label}</button>
          {#if step.secondary}
            {@const secondary = step.secondary}
            <button type="button" class="step-btn ghost" disabled={disabled(secondary.action)}
              onclick={() => onaction?.(secondary.action)}>{secondary.label}</button>
          {/if}
        </div>
      {/if}
    </li>
  {/each}
</ol>

<style>
  .case-steps { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .case-step {
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr) auto;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    border: 1px solid transparent;
    border-radius: var(--radius-control);
  }
  .case-step.current { border-color: var(--primary); background: var(--primary-light); }
  .nav .case-step { display: block; padding: 0; border: 0; background: transparent; }
  .step-select {
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 10px 12px;
    border: 1px solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .step-select:hover { background: var(--soft); }
  .selected .step-select { border-color: var(--primary); background: var(--primary-light); }
  .step-select:focus-visible { outline: none; box-shadow: var(--focus-ring); }
  .current-tag {
    padding: 1px 8px;
    border-radius: var(--radius-pill);
    background: var(--primary);
    color: var(--primary-foreground);
    font-size: var(--fs-xs);
    font-weight: 600;
  }
  .step-index {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    border: 1.5px solid var(--border-dark);
    background: var(--surface-2);
    color: var(--text-2);
    font-size: var(--fs-sm);
    font-weight: 650;
  }
  .done .step-index { border-color: var(--primary); background: var(--primary); color: var(--primary-foreground); }
  .current .step-index { border-color: var(--primary); color: var(--primary); }
  .step-body { display: grid; gap: 2px; min-width: 0; }
  .step-body strong { color: var(--text-1); font-size: var(--fs-md); font-weight: 600; }
  .todo .step-body strong { color: var(--text-2); }
  .step-metric { color: var(--text-2); font-size: var(--fs-sm); font-variant-numeric: tabular-nums; }
  .step-hint { color: var(--text-1); font-size: var(--fs-sm); }
  .step-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .step-btn {
    height: 32px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-control);
    background: var(--surface-2);
    color: var(--text-1);
    font: inherit;
    font-size: var(--fs-sm);
    font-weight: 600;
    cursor: pointer;
  }
  .step-btn:hover:not(:disabled) { border-color: var(--border-dark); background: var(--soft); }
  .step-btn.primary { border-color: var(--primary); background: var(--primary); color: var(--primary-foreground); }
  .step-btn.primary:hover:not(:disabled) { background: var(--primary-hover); }
  .step-btn.ghost { border-color: transparent; background: transparent; color: var(--primary); }
  .step-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .step-btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
  @media (max-width: 640px) {
    .case-step { grid-template-columns: 28px minmax(0, 1fr); }
    .step-actions { grid-column: 2; justify-content: flex-start; }
  }
</style>
