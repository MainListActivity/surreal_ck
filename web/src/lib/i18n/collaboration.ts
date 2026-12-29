import { messageScope } from "./locale";

const zh = {
  title: "通讯录",
  search: "搜索团队成员",
  refresh: "刷新通讯录",
  loading: "正在读取通讯录…",
  failed: "未能读取通讯录，请重试。",
  offline: "连接暂不可用，恢复后将重新读取。",
  previous: "显示上次读取的通讯录，可能不是最新。",
  retry: "重试",
  empty: "暂无成员",
  noMatches: "没有匹配的成员",
  profile: "成员资料",
  role: "工作区角色",
  admin: "管理员",
  member: "普通成员",
  pending: "待激活",
  email: "邮箱",
  actionsUnavailable: "此通讯录仅支持查看成员资料。消息和会议邀请暂未接入。",
  close: "关闭",
};

const en: typeof zh = {
  title: "Contacts",
  search: "Search team members",
  refresh: "Refresh contacts",
  loading: "Loading contacts…",
  failed: "Could not load contacts. Try again.",
  offline: "The connection is unavailable. Contacts will reload when it returns.",
  previous: "Showing the last loaded contacts. They may be out of date.",
  retry: "Retry",
  empty: "No members yet",
  noMatches: "No matching members",
  profile: "Member details",
  role: "Workspace role",
  admin: "Administrator",
  member: "Member",
  pending: "Awaiting activation",
  email: "Email",
  actionsUnavailable: "This directory shows member details only. Messaging and meeting invitations are not connected yet.",
  close: "Close",
};

export const collaborationCatalog = messageScope(zh, en);
