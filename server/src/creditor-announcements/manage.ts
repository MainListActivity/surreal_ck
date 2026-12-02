import { DateTime, RecordId, Table, type StringRecordId, type Surreal } from "surrealdb";
import { publicClaimStage, formatClaimPortalTime } from "@surreal-ck/shared/claims-portal";
import type {
  CreditorAnnouncementChange,
  CreditorAnnouncementInput,
  CreditorCaseProgress,
  ManagedCreditorAnnouncement,
} from "@surreal-ck/shared/creditor-announcements";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { HttpError } from "../http-error";

export type AnnouncementSession = Pick<Surreal, "query" | "insert" | "close">;
type Row = Omit<ManagedCreditorAnnouncement, "id" | "published_at" | "updated_at"> & {
  id: RecordId;
  published_at?: DateTime;
  updated_at: DateTime;
};

function managed(row: Row): ManagedCreditorAnnouncement {
  return {
    id: String(row.id),
    title: row.title,
    category: row.category,
    case_name: row.case_name,
    debtor_name: row.debtor_name,
    body_markdown: row.body_markdown,
    filing_deadline: row.filing_deadline ?? null,
    meeting_preview: row.meeting_preview ?? null,
    contact_info: row.contact_info ?? null,
    status: row.status,
    pinned: row.pinned,
    version: row.version,
    published_at: row.published_at?.toISOString() ?? null,
    updated_at: row.updated_at.toISOString(),
  };
}

function fields(content: CreditorAnnouncementInput) {
  return {
    ...content,
    filing_deadline: content.filing_deadline ?? undefined,
    meeting_preview: content.meeting_preview ?? undefined,
    contact_info: content.contact_info ?? undefined,
  };
}

const conflictCode = "creditor-announcement-conflict";
const conflict = () => new HttpError(409, conflictCode, "公告已被更新或状态已变更，请刷新后再操作");

export async function listAnnouncements(db: AnnouncementSession): Promise<ManagedCreditorAnnouncement[]> {
  const [rows] = await db.query<[Row[]]>("SELECT * FROM creditor_announcement ORDER BY updated_at DESC, id DESC;");
  return rows.map(managed);
}

export async function createAnnouncement(db: AnnouncementSession, content: CreditorAnnouncementInput) {
  const [row] = await db.insert<Row>(new Table("creditor_announcement"), fields(content));
  if (!row) throw new HttpError(403, "creditor-announcement-member-required", "需要目标工作区的有效成员身份");
  return managed(row);
}

export async function changeAnnouncement(
  db: AnnouncementSession,
  id: StringRecordId,
  expected: DateTime,
  change: CreditorAnnouncementChange,
): Promise<ManagedCreditorAnnouncement> {
  try {
    if (change.action === "revise") {
      const next = new RecordId("creditor_announcement", crypto.randomUUID());
      const results = await db.query<unknown[]>(`
        BEGIN TRANSACTION;
        LET $previous = (UPDATE ONLY $id SET status = "archived", pinned = false
          WHERE status = "published" AND updated_at = $expected RETURN BEFORE);
        IF !$previous { THROW "creditor-announcement-conflict"; };
        LET $created = (CREATE ONLY $next CONTENT object::extend($content, {
          status: "published", pinned: $previous.pinned,
          category: IF $previous.category = "resolution" { "resolution" } ELSE { "correction" },
          version: $previous.version + 1, previous_version: $id, published_at: time::now()
        }));
        IF !$created { THROW "creditor-announcement-conflict"; };
        COMMIT TRANSACTION;
        SELECT * FROM ONLY $next;
      `, { id, next, expected, content: fields(change.content) }).collect();
      return managed(results.at(-1) as Row);
    }

    const lifecycle = {
      publish: { status: "published", published_at: new DateTime() },
      unpublish: { status: "draft", pinned: false, published_at: undefined },
      archive: { status: "archived", pinned: false },
    };
    const patch = change.action === "edit" ? fields(change.content)
      : change.action === "pin" ? { pinned: change.pinned }
      : lifecycle[change.action];
    const allowed = change.action === "archive" ? ["draft", "published"]
      : change.action === "edit" || change.action === "publish" ? ["draft"] : ["published"];
    const [row] = await db.query<[Row | undefined]>(`
      UPDATE ONLY $id MERGE $patch WHERE updated_at = $expected AND status INSIDE $allowed RETURN AFTER;
    `, { id, patch, expected, allowed });
    if (!row) throw conflict();
    return managed(row);
  } catch (error) {
    if (isAtomicConflict(error) || (error instanceof Error && error.message.includes(conflictCode))) throw conflict();
    throw error;
  }
}

type MeetingResponse = {
  status: number;
  body: { total: number; open: number; latest?: { title: string; scheduled_at: DateTime } };
};
type ProgressResult = {
  published: number;
  deadline?: string;
  roster: number;
  groups: { status: string; portal_stage?: string; total: number }[];
  publishedDecisions: number;
  meetings: MeetingResponse;
};

export async function caseProgress(db: AnnouncementSession): Promise<CreditorCaseProgress> {
  const [{ published, deadline, roster, groups, publishedDecisions, meetings }] = await db.query<[ProgressResult]>(`
    RETURN {
      published: (SELECT VALUE count() FROM creditor_announcement WHERE status = "published" GROUP ALL)[0] ?? 0,
      deadline: (SELECT VALUE filing_deadline FROM creditor_announcement
        WHERE status = "published" AND filing_deadline >= $today ORDER BY filing_deadline ASC LIMIT 1)[0]
        ?? (SELECT VALUE filing_deadline FROM creditor_announcement
        WHERE status = "published" AND filing_deadline != NONE ORDER BY filing_deadline DESC LIMIT 1)[0],
      roster: (SELECT VALUE count() FROM creditor_roster GROUP ALL)[0] ?? 0,
      groups: (SELECT status, portal_stage, count() AS total FROM claim_submission
        WHERE status != "draft" GROUP BY status, portal_stage),
      publishedDecisions: array::len(SELECT submission_id FROM claim_decision GROUP BY submission_id),
      meetings: api::invoke('/internal/creditor-case-meetings', { method: 'post' })
    };
  `, { today: formatClaimPortalTime(new Date().toISOString()).slice(0, 10) }).collect();
  if (meetings.status !== 200) throw new HttpError(403, "creditor-announcement-member-required", "需要目标工作区的有效成员身份");
  const latest = meetings.body.latest;
  let externalSubmitted = 0;
  let needsInfo = 0;
  let pendingDecision = 0;
  for (const group of groups) {
    externalSubmitted += group.total;
    const stage = publicClaimStage(group.portal_stage, group.status);
    if (stage === "needs_info") needsInfo += group.total;
    if (stage === "submitted" || stage === "accepted" || stage === "under_review") pendingDecision += group.total;
  }
  return {
    publishedAnnouncements: published,
    latestFilingDeadline: deadline ?? null,
    rosterSize: roster,
    externalSubmitted,
    needsInfo,
    pendingDecision,
    publishedDecisions,
    rosterMeetingCount: meetings.body.total,
    openRosterMeetingCount: meetings.body.open,
    latestOpenMeeting: latest ? { title: latest.title, scheduledAt: latest.scheduled_at.toISOString() } : null,
  };
}
