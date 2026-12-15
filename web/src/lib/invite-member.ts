import { meetingZh, type MeetingMessages } from "./i18n/meeting.zh";
import {
  addMember as addMemberDefault,
  loadMembers as loadMembersDefault,
  type MemberWriteResult,
  type WorkspaceMember,
} from "./members-data";
import { isWorkspaceAdmin } from "./permissions";
import type { SurrealConn } from "./surreal";
import type { CurrentWorkspace } from "./workspace-store";

/**
 * 「邀请协作者」弹窗的 controller：复用 Workspace Scope 的
 * `POST /api/workspaces/:slug/members`（admin 门控，member-admin-forbidden → 403）。
 * 前端根据当前工作区角色控制提交；后端复核权限，拒绝时返回的消息仍展示给用户。
 * 成员列表通过工作区数据库读取，普通成员也可查看。
 */
export type InviteMemberRole = "participant" | "admin";

export type InviteMemberState = {
  email: string;
  displayName: string;
  role: InviteMemberRole;
  writing: boolean;
  error: string | null;
  notice: string | null;
  invitationLink: string | null;
  invitationEmail: string | null;
  members: WorkspaceMember[];
  membersLoading: boolean;
  membersError: string | null;
};

export type InviteMemberDeps = {
  addMember?: (
    slug: string,
    input: { email: string; displayName?: string; isAdmin: boolean },
  ) => Promise<MemberWriteResult>;
  loadMembers?: (conn: SurrealConn) => Promise<WorkspaceMember[]>;
};

export function initialInviteMemberState(): InviteMemberState {
  return {
    email: "",
    displayName: "",
    role: "participant",
    writing: false,
    error: null,
    notice: null,
    invitationLink: null,
    invitationEmail: null,
    members: [],
    membersLoading: false,
    membersError: null,
  };
}

export function createInviteMemberController(
  deps: InviteMemberDeps = {},
  copy: () => { language: "zh" | "en"; messages: MeetingMessages } = () => ({ language: "zh", messages: meetingZh }),
) {
  const addMember = deps.addMember ?? addMemberDefault;
  const loadMembers = deps.loadMembers ?? loadMembersDefault;

  async function reloadMembers(
    state: InviteMemberState,
    conn: SurrealConn,
  ): Promise<InviteMemberState> {
    const loading = { ...state, membersLoading: true, membersError: null };
    try {
      const members = await loadMembers(conn);
      return { ...loading, members, membersLoading: false };
    } catch (cause) {
      const { language, messages } = copy();
      return {
        ...loading,
        membersLoading: false,
        membersError: language === "zh"
          ? cause instanceof Error ? cause.message : String(cause)
          : messages.feedback.member.loadFailed,
      };
    }
  }

  return {
    reloadMembers,

    async submit(
      state: InviteMemberState,
      workspace: Pick<CurrentWorkspace, "slug" | "role"> | null,
      conn: SurrealConn,
    ): Promise<InviteMemberState> {
      const slug = workspace?.slug;
      const email = state.email.trim();
      if (!isWorkspaceAdmin(workspace?.role) || state.writing || !slug || !email) return state;

      const submitting: InviteMemberState = {
        ...state,
        email,
        writing: true,
        error: null,
        notice: null,
        invitationLink: null,
        invitationEmail: null,
      };

      const result = await addMember(slug, {
        email,
        displayName: state.displayName,
        isAdmin: state.role === "admin",
      });

      const { language, messages } = copy();
      if (!result.ok) {
        return { ...submitting, writing: false, error: language === "zh" ? result.message : messages.feedback.member.inviteFailed };
      }

      const invited: InviteMemberState = {
        ...submitting,
        writing: false,
        email: "",
        displayName: "",
        role: "participant",
        notice: messages.feedback.member.invited(email),
        invitationLink: result.activationUrl ?? null,
        invitationEmail: result.activationUrl ? email : null,
      };
      return reloadMembers(invited, conn);
    },
  };
}
