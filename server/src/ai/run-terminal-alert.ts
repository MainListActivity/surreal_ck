import type { OpsAlert } from "../ops-alert/ops-alert";

export type WorkflowRunTerminalAlertInput = Readonly<{
  workspace: string;
  runId: string;
  status: string;
}>;

/**
 * AI 研究工作流 failed/cancelled 告警载荷。
 * 只放定位所需三元组；消息、state、用户 subject、错误文本一律不进 detail。
 * 公司库 detail 白名单会丢弃字符串标识符，因此状态同时编入 key；occurred_at 由出口补齐。
 */
export function buildWorkflowRunTerminalAlert(input: WorkflowRunTerminalAlertInput): OpsAlert {
  return {
    key: `ai-workflow-run-terminal:${input.workspace}:${input.runId}:${input.status}`,
    severity: "warning",
    title: "AI 研究工作流失败或取消",
    detail: {
      workspace: input.workspace,
      runId: input.runId,
      status: input.status,
    },
  };
}
