export const WORKSPACE_QUOTA_DEFINITION_FAILED = "workspace-quota-definition-failed";
export const WORKSPACE_PROVISIONING_CONFLICT = "workspace-provisioning-conflict";
export const INVITE_PROVISIONING_CONFLICT = `invite-provisioning-${WORKSPACE_PROVISIONING_CONFLICT}`;
export const WORKSPACE_PROVISIONING_REPAIR = "workspace-provisioning-repair-required";
export const INVITE_PROVISIONING_REPAIR = `invite-provisioning-${WORKSPACE_PROVISIONING_REPAIR}`;
export const INVITE_PROVISIONING_STALE = "invite-provisioning-stale";
export const PROVISIONING_REPAIR_MESSAGE = "旧版未完成的工作区需由运营核验并处置；请联系支持";

/** 数据库给出的冲突原文，只写日志，不返回客户端。 */
export function conflictReason(error: unknown): string {
  while (error instanceof Error && error.cause) error = error.cause;
  return (error instanceof Error ? error.message : JSON.stringify(error) ?? String(error)).slice(0, 500);
}

export class WorkspaceProvisioningConflict extends Error {
  constructor(cause: unknown) {
    super("工作区开通遇到事务冲突，请使用原请求重试", { cause });
  }
}

/** 本次执行已不持有开通归属（租约到期或已由其他执行接手）。库和预留保留原样，由持有者继续，或等租约到期后重新接手。 */
export class WorkspaceProvisioningOwnershipLost extends WorkspaceProvisioningConflict {}
