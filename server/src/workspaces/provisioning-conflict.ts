export const WORKSPACE_PROVISIONING_CONFLICT = "workspace-provisioning-conflict";
export const INVITE_PROVISIONING_CONFLICT = `invite-provisioning-${WORKSPACE_PROVISIONING_CONFLICT}`;

export class WorkspaceProvisioningConflict extends Error {
  constructor(cause: unknown) {
    super("工作区开通遇到事务冲突，请使用原请求重试", { cause });
  }
}
