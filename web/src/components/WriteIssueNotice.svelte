<script lang="ts">
  import { AlertCircle } from "@lucide/svelte";
  import { writeIssueText, type WriteIssue } from "../lib/write-issue";
  let { issue, language }: { issue: WriteIssue; language: "zh" | "en" } = $props();
</script>

<div class="write-issue" role={issue.code === "checking" ? "status" : "alert"} data-write-issue={issue.code}>
  <AlertCircle size={15} aria-hidden="true" />
  <span>{writeIssueText(issue, language)}</span>
</div>

<style>
  .write-issue {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 14px;
    border-bottom: 1px solid var(--line, #e6dfd1);
    background: var(--warning-bg, #fff7e5);
    color: var(--text, #282014);
    font-size: 13px;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .write-issue :global(svg) { flex: 0 0 auto; margin-top: 2px; }
</style>
