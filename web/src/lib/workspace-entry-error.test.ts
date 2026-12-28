import { describe, expect, test } from "bun:test";
import { noteWorkspaceEntryFailure, workspaceEntryFailureCategory } from "./workspace-entry-error";

describe("workspace entry failure categories", () => {
  test("only a fixed phase is returned, not the underlying diagnostic", () => {
    const error = new Error("fixture-private-diagnostic-marker");
    noteWorkspaceEntryFailure(error, "authentication");
    expect(workspaceEntryFailureCategory(error)).toBe("authentication");
    expect(error.message).toBe("fixture-private-diagnostic-marker");
    expect(workspaceEntryFailureCategory(new Error("arbitrary diagnostic"))).toBe("initialization");
  });
  test("a known abort, timeout and unavailable connection retain their category", () => {
    expect(workspaceEntryFailureCategory(new DOMException("fixture", "AbortError"))).toBe("entry-aborted");
    expect(workspaceEntryFailureCategory(new DOMException("fixture", "TimeoutError"))).toBe("timeout");
    expect(workspaceEntryFailureCategory(new Error("Workspace connection unavailable"))).toBe("connection-unavailable");
  });
});
