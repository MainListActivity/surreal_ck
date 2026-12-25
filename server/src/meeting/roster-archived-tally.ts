import type { RecordId } from "surrealdb";
import { createHash } from "node:crypto";
import { buildRosterMeetingTally, type ArchivedTallyBasis, type FrozenVotingBasis, type TallyPoll } from "@surreal-ck/shared/roster-meeting-tally";
import { defaultResolutionThreshold, MAX_VOTING_ROSTER, rosterVotingSettingsSchema, type RosterVotingSource } from "@surreal-ck/shared/roster-meeting-voting";
import { applyResultCorrections, correctableContent, type CorrectableTally, type ResultCorrectionOutcome } from "@surreal-ck/shared/roster-result-correction";
import { dateTimeTimestamp, toIsoDateTimeString } from "../db/surreal-values";
import { HttpError } from "../http-error";
import { callRosterGateway, type RosterQuery } from "./roster-gateway";

/** 每段远小于存储引擎的单条写入上限。 */
const PART_LENGTH = 250_000;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export type StoredTally = { digest: string; parts: Array<{ position: number; content: string }> };
export type LegacyVoteRow = { poll_id?: string; option?: string; legal_result?: string };
/** basis 和 frozen 已套用全部更正；original 是首次归档的依据，不随更正变化。 */
export type FixedTally = CorrectableTally & {
  original: CorrectableTally; stored: StoredTally; version: number;
  /** 最新版本内容的摘要，提交更正时据此核对。 */
  digest: string;
};
export type ArchivedTally = FixedTally | { legacy: LegacyVoteRow[] };
export const correctionDigest = (tally: CorrectableTally) => sha256(correctableContent(tally));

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

type StoredCorrection = { version: number; digest: string; outcome: string; corrected_at: unknown };
const basisChanged = () => new HttpError(409, "meeting-archive-basis-changed", "首次归档的计票依据不完整或已被改动，已停止重新生成，请联系会议管理人");

type ArchivedMeeting = { id: RecordId; status?: string; archived_at?: unknown; ended_at?: unknown };
/** 会议进行中生成的归档只是阶段结果，结束后还会再归档一次。 */
export function isFinallyArchived(meeting: ArchivedMeeting): boolean {
  return meeting.status === "closed" && !!meeting.archived_at
    && (!meeting.ended_at || dateTimeTimestamp(meeting.archived_at) >= dateTimeTimestamp(meeting.ended_at));
}

/** 已归档会议的固定依据，更正过的取最新版本。尚未归档时返回 undefined；旧归档返回原有统计行。 */
export async function readArchivedTally(db: RosterQuery, meeting: ArchivedMeeting, frozen: readonly FrozenVotingBasis[]): Promise<ArchivedTally | undefined> {
  if (!isFinallyArchived(meeting)) return undefined;
  const response = await callRosterGateway<{ digest?: string; parts?: string[]; rows?: LegacyVoteRow[]; corrections?: StoredCorrection[] }>(db, "archived-tally", { meeting: meeting.id });
  if (response?.status !== 200) throw new HttpError(503, "meeting-archive-unavailable", "会议归档暂不可读取");
  const { digest, parts, rows, corrections } = response.body;
  if (!digest) return { legacy: rows ?? [] };
  const content = (parts ?? []).join("");
  if (sha256(content) !== digest) throw basisChanged();
  const original: CorrectableTally = { basis: JSON.parse(content) as ArchivedTallyBasis, frozen };
  const fixed = { original, stored: { digest, parts: (parts ?? []).map((part, position) => ({ position, content: part })) } };
  const latest = corrections?.at(-1);
  if (!corrections || !latest) return { ...original, ...fixed, version: 1, digest };
  if (original.basis.frozenCount !== frozen.length) throw basisChanged();
  const corrected = applyResultCorrections(original, corrections.map(({ version, outcome, corrected_at }) =>
    ({ version, correctedAt: toIsoDateTimeString(corrected_at)!, changes: (JSON.parse(outcome) as ResultCorrectionOutcome).changes })));
  if (correctionDigest(corrected) !== latest.digest) throw basisChanged();
  return { ...corrected, ...fixed, version: latest.version, digest: latest.digest };
}

/** 尚未归档的会议按当前名册计票。 */
export async function readLiveTally(db: RosterQuery, meeting: { id: RecordId }, frozen: readonly FrozenVotingBasis[], polls: readonly TallyPoll[]) {
  const response = await callRosterGateway<RosterVotingSource & { procedureType?: unknown; votingSettings?: unknown }>(db, "voting-basis", { meeting: meeting.id });
  if (response?.status !== 200) throw new HttpError(503, "meeting-archive-unavailable", "会议归档暂不可读取");
  if (response.body.rows.length > MAX_VOTING_ROSTER) throw new HttpError(409, "meeting-archive-roster-limit", "此会议名册超过归档人数上限，请缩小名册范围");
  return buildRosterMeetingTally(response.body, frozen, polls, defaultResolutionThreshold(response.body.procedureType),
    rosterVotingSettingsSchema.safeParse(response.body.votingSettings).data);
}
