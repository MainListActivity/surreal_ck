import { parseCaseStep, type CaseStepKey, type CaseStepView } from "./case-workflow";
import type { WorkspaceWriteStatus } from "./workspace-write-state";

export type CaseWriteGate = "ready" | "checking" | "unverified" | "lapsed" | "upgrading" | "admin_required";

export function resolveCaseWriteGate(input: {
  isAdmin: boolean;
  canWrite: boolean;
  writeStatus: WorkspaceWriteStatus;
}): CaseWriteGate {
  if (input.canWrite) return "ready";
  if (!input.isAdmin) return "admin_required";
  if (input.writeStatus === "checking") return "checking";
  if (input.writeStatus === "unverified") return "unverified";
  if (input.writeStatus === "lapsed") return "lapsed";
  if (input.writeStatus === "upgrading") return "upgrading";
  return "admin_required";
}

export function readCaseLocationParams(search: string): {
  requestedStep: CaseStepKey | null;
  view: CaseStepView | null;
} {
  const params = new URLSearchParams(search);
  const requestedStep = params.has("step") ? parseCaseStep(params.get("step")) : null;
  const requestedView = params.get("view");
  const view = requestedView === "interest" || requestedView === "tokens" || requestedView === "observers"
    ? requestedView
    : null;
  return { requestedStep, view };
}
