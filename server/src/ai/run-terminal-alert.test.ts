import { describe, expect, test } from "bun:test";
import { buildWorkflowRunTerminalAlert } from "./run-terminal-alert";

describe("AI 研究工作流终态告警载荷", () => {
  test("detail 只含 workspace/runId/status，不含用户消息、state、subject 或错误文本", () => {
    const alert = buildWorkflowRunTerminalAlert({ workspace: "ws_qa_renewal", runId: "run-123", status: "cancelled" });

    expect(alert.key).toBe("ai-workflow-run-terminal:ws_qa_renewal:run-123:cancelled");
    expect(alert.severity).toBe("warning");
    expect(alert.detail).toEqual({ workspace: "ws_qa_renewal", runId: "run-123", status: "cancelled" });
    expect(Object.keys(alert.detail ?? {}).sort()).toEqual(["runId", "status", "workspace"]);

    const serialized = JSON.stringify(alert);
    for (const forbidden of ["打开巡检工作簿", "用户敏感正文", "user:alice", "auth0|user", "model exploded", "api-key", "token"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
