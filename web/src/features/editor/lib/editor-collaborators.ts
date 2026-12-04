import { editorZh, type EditorMessages } from "../../../lib/i18n/editor.zh";

/**
 * 工作簿顶栏协作成员展示模型（JJI-023）。
 *
 * 顶栏过去显示的是写死的「王晓明 / 李静」占位头像，与工作区成员无关。
 * 这里只接受真实工作区成员数据，并给出可标注的身份含义；
 * 没有真实成员时返回空列表，界面不显示任何伪造头像。
 */

export type WorkspaceMemberLike = {
  id: string;
  displayName: string | null;
  email: string;
  isAdmin: boolean;
  /** 尚未完成首次登录（已邀请未激活）。 */
  pending: boolean;
};

export type EditorCollaborator = {
  id: string;
  /** 顶栏显示名：优先显示名，缺省用邮箱。 */
  name: string;
  email: string;
  role: "管理员" | "成员";
  pending: boolean;
};

/** 成员展示名：显示名优先，缺省退回邮箱。 */
export function collaboratorName(member: WorkspaceMemberLike): string {
  const display = member.displayName?.trim();
  if (display) return display;
  const email = member.email?.trim();
  return email || editorZh.unnamedMember;
}

/** 头像字母：取显示名首字符；没有可用字符时用「?」。 */
export function collaboratorInitial(name: string): string {
  return name.trim().charAt(0) || "?";
}

/** 成员身份说明：写进 title 提示，让头像的含义可读。 */
export function collaboratorRoleLabel(member: WorkspaceMemberLike): string {
  if (member.pending) return editorZh.invitationPending;
  return member.isAdmin ? editorZh.admin : editorZh.member;
}

/** 顶栏头像的完整说明：姓名 · 角色 · 邮箱。 */
export function collaboratorTooltip(member: EditorCollaborator, copy: EditorMessages = editorZh): string {
  const name = member.name === editorZh.unnamedMember && !member.email.trim() ? copy.unnamedMember : member.name;
  const role = member.role === "管理员" ? copy.admin : copy.member;
  return `${name} · ${role}${member.pending ? copy.invitationPendingSuffix : ""} · ${member.email}`;
}

/** 真实成员 → 顶栏展示模型；按显示名排序，保证顺序稳定。 */
export function toEditorCollaborators(members: WorkspaceMemberLike[]): EditorCollaborator[] {
  return members
    .map((member) => ({
      id: member.id,
      name: collaboratorName(member),
      email: member.email,
      role: member.isAdmin ? ("管理员" as const) : ("成员" as const),
      pending: member.pending === true,
    }))
    .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}
