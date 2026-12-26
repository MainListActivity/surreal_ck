import { workspaceEntryFailures, type WorkspaceEntryFailureCategory } from "@surreal-ck/shared/rum-error-core";

// Preserve the original error and its behavior. The hint is a fixed phase,
// not its contents, and never leaves the browser except as an enum.
const phases = new WeakMap<object, WorkspaceEntryFailureCategory>();

export function noteWorkspaceEntryFailure(error: unknown, category: WorkspaceEntryFailureCategory): void {
  if (typeof error === "object" && error !== null) phases.set(error, category);
}

export function workspaceEntryFailureCategory(error: unknown): WorkspaceEntryFailureCategory {
  if (typeof error !== "object" || error === null) return "initialization";
  if (error instanceof Error) {
    if (error.name === "AbortError") return "entry-aborted";
    if (error.name === "TimeoutError") return "timeout";
    if (error.message === "Workspace connection unavailable"
      || error.message === "SurrealDB connection is not available"
      || error.message === "Surreal not connected") return "connection-unavailable";
  }
  return phases.get(error) ?? "initialization";
}

export function reportWorkspaceEntryFailure(category: WorkspaceEntryFailureCategory): void {
  try { workspaceEntryFailures.publish(category); } catch { /* telemetry must never block entry */ }
}
