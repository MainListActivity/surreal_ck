import type { OpsAlert } from "../ops-alert/ops-alert";

export type WorkflowRunTerminalAlertInput = Readonly<{
  workspace: string;
  runId: string;
  status: string;
}>;

/**
 * AI 研究工作流 failed/cancelled 告警载荷。
 * 只放定位所需三元组；消息、state、用户 subject、错误文本一律不进 detail。
 * occurred_at 由 ops_alert 出口按发送时间统一补齐。
 */
export function buildWorkflowRunTerminalAlert(input: WorkflowRunTerminalAlertInput): OpsAlert {
  return {
    key: `ai-workflow-run-terminal:${input.workspace}:${input.runId}`,
    severity: "warning",
    title: "AI 研究工作流失败或取消",
    detail: {
      workspace: input.workspace,
      runId: input.runId,
      status: input.status,
    },
  };
}
