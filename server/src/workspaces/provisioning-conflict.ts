export const WORKSPACE_QUOTA_DEFINITION_FAILED = "workspace-quota-definition-failed";
export const WORKSPACE_PROVISIONING_CONFLICT = "workspace-provisioning-conflict";
export const INVITE_PROVISIONING_CONFLICT = `invite-provisioning-${WORKSPACE_PROVISIONING_CONFLICT}`;
export const WORKSPACE_PROVISIONING_REPAIR = "workspace-provisioning-repair-required";
export const INVITE_PROVISIONING_REPAIR = `invite-provisioning-${WORKSPACE_PROVISIONING_REPAIR}`;
export const INVITE_PROVISIONING_STALE = "invite-provisioning-stale";
export const PROVISIONING_REPAIR_MESSAGE = "旧版未完成的工作区需由运营核验并处置；请联系支持";

export class WorkspaceProvisioningConflict extends Error {
  constructor(cause: unknown) {
    super("工作区开通遇到事务冲突，请使用原请求重试", { cause });
  }
}
