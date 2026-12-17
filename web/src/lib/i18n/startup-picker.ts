// The approved sign-in picker is the same row view, but does not need the
// post-login account settings, trial, and billing message bundles or icons.
export const startupPickerCopy = {
  zh: {
    chooseWorkspace: "选择工作区",
    checkingWorkspaceChoices: "正在核对你可以访问的工作区…",
    retryWorkspaceChoices: "重新核对工作区",
    admin: "管理员",
    member: "成员",
    noWorkspace: "暂无可用工作区",
    errors: {
      listFailed: "工作区列表加载失败，请重试。",
      switchFailed: "暂时无法进入这个工作区，请重试。",
      forbidden: "无权访问该工作区",
      sessionExpired: "会话已过期，请重新登录",
    },
  },
  en: {
    chooseWorkspace: "Choose a workspace",
    checkingWorkspaceChoices: "Checking which workspaces you can access…",
    retryWorkspaceChoices: "Check workspaces again",
    admin: "Admin",
    member: "Member",
    noWorkspace: "No workspaces available",
    errors: {
      listFailed: "Could not load workspaces. Please try again.",
      switchFailed: "Could not open this workspace. Please try again.",
      forbidden: "You don’t have access to this workspace.",
      sessionExpired: "Your session has expired. Please sign in again.",
    },
  },
} as const;
