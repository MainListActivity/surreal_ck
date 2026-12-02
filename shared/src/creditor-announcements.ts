export const ANNOUNCEMENT_CATEGORIES = ["acceptance", "meeting", "resolution", "correction", "general"] as const;
export type AnnouncementCategory = typeof ANNOUNCEMENT_CATEGORIES[number];

export const ANNOUNCEMENT_CATEGORY_LABELS: Record<AnnouncementCategory, string> = {
  acceptance: "受理公告",
  meeting: "会议公告",
  resolution: "会议决议公告",
  correction: "更正公告",
  general: "其他公告",
};

export type AnnouncementStatus = "draft" | "published" | "archived";

export function defaultAnnouncementRevisionCategory(category: AnnouncementCategory): AnnouncementCategory {
  return category === "resolution" ? category : "correction";
}

export type CreditorAnnouncementInput = {
  title: string;
  category: AnnouncementCategory;
  case_name: string;
  debtor_name: string;
  body_markdown: string;
  filing_deadline: string | null;
  meeting_preview: string | null;
  contact_info: string | null;
};

export type PublishedCreditorAnnouncement = CreditorAnnouncementInput & {
  pinned: boolean;
  version: number;
  published_at: string;
};

export type ManagedCreditorAnnouncement = CreditorAnnouncementInput & {
  id: string;
  status: AnnouncementStatus;
  pinned: boolean;
  version: number;
  published_at: string | null;
  updated_at: string;
};

export type CreditorAnnouncementChange =
  | { action: "edit" | "revise"; content: CreditorAnnouncementInput }
  | { action: "publish" | "unpublish" | "archive" }
  | { action: "pin"; pinned: boolean };

export type CreditorAnnouncementSummary = Pick<CreditorAnnouncementInput,
  "title" | "case_name" | "debtor_name" | "filing_deadline" | "meeting_preview" | "contact_info"
> & { path: string };

export type CreditorCaseProgress = {
  publishedAnnouncements: number;
  latestFilingDeadline: string | null;
  rosterSize: number;
  externalSubmitted: number;
  needsInfo: number;
  pendingDecision: number;
  publishedDecisions: number;
  rosterMeetingCount: number;
  openRosterMeetingCount: number;
  latestOpenMeeting: { title: string; scheduledAt: string } | null;
};

export function creditorAnnouncementsPath(slug: string): string {
  return `/announcements/${encodeURIComponent(slug)}`;
}

/** 拦截专属链接，即使管理员绕过表单直接写入数据库，也在公开响应中遮盖。 */
export function redactClaimPortalLinks(value: string): string {
  return value.replace(
    /(?:https?:\/\/[^\s/<>()\[\]"'?#]+)?(?:\/|%2f)(?:claims|api(?:\/|%2f)claims-portal)(?:\/|%2f)[\w%-]+(?:\/|%2f)[\w%-]+[^\s<>()\[\]"']*/giu,
    "［专属申报链接已隐藏］",
  );
}
