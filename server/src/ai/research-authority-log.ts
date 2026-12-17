import { HttpError } from "../http-error";

const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

export type DeliveryAuthorityKind =
  | "envelope_invalid" | "caller_inactive" | "platform_verifier_unavailable"
  | "private_evidence_changed" | "invalid_scope" | "membership_or_workspace_inactive"
  | "rollout_disabled" | "snapshot_invalid" | "authority_mismatch"
  | "proof_revision_mismatch" | "platform_evidence_changed" | "license_or_action_denied"
  | "authority_changed_during_check" | "verification_unavailable";

type DeliveryStage = "delivery_commit" | "delivery_recover" | "stream_authorize";
type Trace =
  | { stage: DeliveryStage; kind: DeliveryAuthorityKind }
  | { stage: "resume_window"; kind: "transaction_conflict" | "no_claim" }
  | { stage: "workflow_suspend"; kind: "authorization_changed" | "legacy_result_requires_new_research" | "platform_query_timeout" }
  | { stage: "recover_suspend"; kind: "authorization_changed" | "platform_query_timeout" };

export class ResearchDeliveryAuthorityError extends HttpError {
  constructor(readonly kind: DeliveryAuthorityKind) {
    super(kind === "verification_unavailable" ? 503 : 409,
      kind === "verification_unavailable" ? "chat-delivery-verify-unavailable" : "authorization_changed",
      kind === "verification_unavailable" ? "授权核验暂不可用，请稍后重试" : "当前材料或授权已变化，不能补取旧答案，请重新研究。");
  }
}

/** 只写固定阶段、类别和服务端生成格式的运行标识。绝不传递问题、凭证或原始异常。 */
export function logResearchAuthority(runId: string, trace: Trace): void {
  console.info("[ai-research-authority]", JSON.stringify({
    stage: trace.stage, kind: trace.kind, ...(RUN_ID.test(runId) ? { runId } : {}),
  }));
}

export async function traceResearchDelivery<T>(stage: DeliveryStage, runId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ResearchDeliveryAuthorityError) logResearchAuthority(runId, { stage, kind: error.kind });
    throw error;
  }
}
