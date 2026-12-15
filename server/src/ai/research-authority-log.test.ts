import { expect, spyOn, test } from "bun:test";
import { logResearchAuthority, ResearchDeliveryAuthorityError, traceResearchDelivery } from "./research-authority-log";

test("trace 只记录固定类别和 UUID，拒绝传播输入及原始异常", async () => {
  const captured = spyOn(console, "info").mockImplementation(() => {});
  const runId = "4e83c841-684f-40c0-b3ad-2b6c2560efed";
  try {
    const e = new ResearchDeliveryAuthorityError("proof_revision_mismatch");
    expect(e.code).toBe("authorization_changed");
    expect(e.details).toBeUndefined();
    await expect(traceResearchDelivery("delivery_commit", runId, async () => { throw e; })).rejects.toBe(e);
    logResearchAuthority("RAW_INPUT_SHOULD_NOT_LEAK", Object.assign(
      { stage: "resume_window", kind: "transaction_conflict" } as const, { secret: "EXTRA_FIELD_SHOULD_NOT_LEAK" },
    ));
    await expect(traceResearchDelivery("delivery_recover", runId, async () => {
      throw new Error("SENSITIVE_FIXTURE_ERROR");
    })).rejects.toThrow();
    expect(captured.mock.calls).toEqual([
      ["[ai-research-authority]", JSON.stringify({ stage: "delivery_commit", kind: "proof_revision_mismatch", runId })],
      ["[ai-research-authority]", JSON.stringify({ stage: "resume_window", kind: "transaction_conflict" })],
    ]);
  } finally {
    captured.mockRestore();
  }
});
