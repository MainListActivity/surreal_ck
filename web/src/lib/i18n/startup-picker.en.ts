import type { startupPickerZh } from "./startup-picker.zh";

export const startupPickerEn = {
  chooseWorkspace: "Choose a workspace",
  checkingWorkspaceChoices: "Checking which workspaces you can access…",
  otherWorkspaces: "View other workspaces",
  retryWorkspaceChoices: "Check workspaces again",
  admin: "Admin",
  member: "Member",
  noWorkspace: "No workspaces available",
  unverifiable: "Can't verify right now — tap to re-check",
  notMember: "You are no longer a member of this workspace. Contact an admin.",
  pendingJoin: "Pending invitation",
  verifyEmailForInvites: "Verify your email before viewing workspace invitations.",
  errors: {
    listFailed: "Could not load workspaces. Please try again.",
    switchFailed: "Could not open this workspace. Please try again.",
    selectionUnknown: "Could not confirm the workspace switch. Choose a workspace again.",
    forbidden: "You don’t have access to this workspace.",
    membershipInactive: "You are no longer a member of this workspace. Contact an admin.",
    sessionExpired: "Your session has expired. Please sign in again.",
  },
} satisfies typeof startupPickerZh;
