import type { ISODateTimeString } from "./transport";

// Workspace Scope Module（/api/session/*、/api/workspaces）的 HTTP 契约；
// 权威来自后端 `_system`，不来自 IdP token。

export type WorkspaceRole = "admin" | "participant";

export type WorkspaceListItem = {
  slug: string;
  name: string;
  dbName: string;
  role: WorkspaceRole;
  lastSelectedAt: ISODateTimeString | null;
  /** 缺省=核验通过可进入。
   * unverifiable：该库暂时无法核验（读取失败/配额门态不确定），可单独重查；
   * inactive：登记有效但库内用户已停用或不存在——不是成员，重试无意义。 */
  availability?: "unverifiable" | "inactive";
  /** 待加入：登记行按邮箱落在名单、subject 未绑。只读展示，选中后才绑定。 */
  pending?: true;
};

/** `GET /api/session/workspaces` */
export type ListWorkspacesResponse = {
  workspaces: WorkspaceListItem[];
  /** `_system.system_admin` 表非空时为 true；是否可建库由后端判定。 */
  canCreate: boolean;
};

/** `POST /api/session/switch-workspace` 正常返回。 */
export type SwitchWorkspaceResponse = {
  ok: boolean;
  accessToken: string;
  expiresIn: number | null;
};

/** 首次进入：服务端从权威列表选库，再验证目标；未选中的库不会出现在含票据的响应。 */
export type WorkspaceStartupResponse =
  | { kind: "empty"; canCreate: boolean }
  | {
    kind: "choices";
    workspaces: WorkspaceListItem[];
    /** 有按邮箱落名单的待加入邀请，但登录邮箱未验证——不显示工作区名，提示先验证邮箱。 */
    hiddenPendingInvites?: true;
  }
  | {
    kind: "selected";
    target: WorkspaceListItem;
    ticket: Pick<SwitchWorkspaceResponse, "accessToken" | "expiresIn"> | null;
  };

/** `POST /api/workspaces` 请求体。 */
export type CreateWorkspaceRequest = {
  name: string;
  slug: string;
};

/** `POST /api/workspaces` 正常返回。 */
export type CreateWorkspaceResponse = {
  slug: string;
  dbName: string;
  accessToken: string;
  expiresIn: number | null;
};

/** `POST /api/workspaces/:slug/members` 请求体。 */
export type AddWorkspaceMemberRequest = {
  email: string;
  displayName?: string;
  isAdmin: boolean;
};
