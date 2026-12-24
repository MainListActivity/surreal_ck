import type { RecordId } from "surrealdb";
import { createHash } from "node:crypto";
import { buildRosterMeetingTally, type ArchivedTallyBasis, type FrozenVotingBasis, type TallyPoll } from "@surreal-ck/shared/roster-meeting-tally";
import { defaultResolutionThreshold, MAX_VOTING_ROSTER, rosterVotingSettingsSchema, type RosterVotingSource } from "@surreal-ck/shared/roster-meeting-voting";
import { dateTimeTimestamp } from "../db/surreal-values";
import { HttpError } from "../http-error";
import { callRosterGateway, type RosterQuery } from "./roster-gateway";

/** 每段远小于存储引擎的单条写入上限。 */
const PART_LENGTH = 250_000;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export type StoredTally = { digest: string; parts: Array<{ position: number; content: string }> };
export type LegacyVoteRow = { poll_id?: string; option?: string; legal_result?: string };
export type ArchivedTally = { basis: ArchivedTallyBasis; stored: StoredTally } | { legacy: LegacyVoteRow[] };

export function storeTally(basis: ArchivedTallyBasis): StoredTally {
  const content = JSON.stringify(basis);
  const parts = [];
  for (let start = 0; start < content.length;) {
    let end = Math.min(content.length, start + PART_LENGTH);
    // 不从代理对中间切开，否则写库后无法还原。
    if (end < content.length && /[\uD800-\uDBFF]/u.test(content.charAt(end - 1))) end--;
    parts.push({ position: parts.length, content: content.slice(start, end) });
    start = end;
  }
  return { digest: sha256(content), parts };
}

type ArchivedMeeting = { id: RecordId; status?: string; archived_at?: unknown; ended_at?: unknown };
/** 会议进行中生成的归档只是阶段结果，结束后还会再归档一次。 */
export function isFinallyArchived(meeting: ArchivedMeeting): boolean {
  return meeting.status === "closed" && !!meeting.archived_at
    && (!meeting.ended_at || dateTimeTimestamp(meeting.archived_at) >= dateTimeTimestamp(meeting.ended_at));
}

/** 已归档会议的固定依据。尚未归档时返回 undefined；旧归档返回原有统计行。 */
export async function readArchivedTally(db: RosterQuery, meeting: ArchivedMeeting): Promise<ArchivedTally | undefined> {
  if (!isFinallyArchived(meeting)) return undefined;
  const response = await callRosterGateway<{ digest?: string; parts?: string[]; rows?: LegacyVoteRow[] }>(db, "archived-tally", { meeting: meeting.id });
  if (response?.status !== 200) throw new HttpError(503, "meeting-archive-unavailable", "会议归档暂不可读取");
  const { digest, parts, rows } = response.body;
  if (!digest) return { legacy: rows ?? [] };
  const content = (parts ?? []).join("");
  if (sha256(content) !== digest) throw new HttpError(409, "meeting-archive-basis-changed", "首次归档的计票依据不完整或已被改动，已停止重新生成，请联系会议管理人");
  return { basis: JSON.parse(content) as ArchivedTallyBasis,
    stored: { digest, parts: (parts ?? []).map((part, position) => ({ position, content: part })) } };
}

/** 尚未归档的会议按当前名册计票。 */
export async function readLiveTally(db: RosterQuery, meeting: { id: RecordId }, frozen: readonly FrozenVotingBasis[], polls: readonly TallyPoll[]) {
  const response = await callRosterGateway<RosterVotingSource & { procedureType?: unknown; votingSettings?: unknown }>(db, "voting-basis", { meeting: meeting.id });
  if (response?.status !== 200) throw new HttpError(503, "meeting-archive-unavailable", "会议归档暂不可读取");
  if (response.body.rows.length > MAX_VOTING_ROSTER) throw new HttpError(409, "meeting-archive-roster-limit", "此会议名册超过归档人数上限，请缩小名册范围");
  return buildRosterMeetingTally(response.body, frozen, polls, defaultResolutionThreshold(response.body.procedureType),
    rosterVotingSettingsSchema.safeParse(response.body.votingSettings).data);
}
