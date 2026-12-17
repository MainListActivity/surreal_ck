<script lang="ts">
  import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
  import { workspacePath } from "../../lib/route";
  import { createBrowserNavigate } from "../../lib/browser-navigate";
  import { caseWorkflowCatalog } from "../../lib/i18n/case-workflow";
  import { caseActionTarget, casePagePath, caseWorkflowSteps, type CaseStepAction } from "../../lib/case-workflow";
  import CaseWorkflowSteps from "./CaseWorkflowSteps.svelte";

  let { caseOverview, slug, isAdmin, canWriteSharedStructure }: {
    caseOverview: CreditorCaseProgress;
    slug: string;
    isAdmin: boolean;
    canWriteSharedStructure: boolean;
  } = $props();

  const navigateInApp = createBrowserNavigate(window);
  const caseSteps = $derived(caseWorkflowSteps(caseOverview, undefined, $caseWorkflowCatalog.messages));

  function caseActionDisabled(action: CaseStepAction): boolean {
    if (action === "announcements") return false;
    if (action === "meeting") return !isAdmin;
    return !canWriteSharedStructure;
  }

  function runCaseAction(action: CaseStepAction): void {
    if (caseActionDisabled(action)) return;
    // 债权工具都在案件工作台里以页面形态打开；会议仍进名册会议管理。
    if (action === "meeting") navigateInApp(`${workspacePath(slug, "meeting")}?roster=1`);
    else navigateInApp(casePagePath(workspacePath(slug, "case"), caseActionTarget(action)));
  }
</script>

{#if caseSteps.length}
  <CaseWorkflowSteps steps={caseSteps} disabled={caseActionDisabled} onaction={runCaseAction} />
{/if}
