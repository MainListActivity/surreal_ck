import { claimCsvCell } from "@surreal-ck/shared/claims-portal";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";
import type { RosterStatement } from "./roster";

export {
  buildResolutionAnnouncementDraft,
  detectApproveOptionKey,
  evaluateBankruptcyArticle64,
  RESOLUTION_THRESHOLD_LABELS,
  type Article64Evaluation,
  type ResolutionThresholdKind,
} from "@surreal-ck/shared/roster-polls";

export type RosterPollOption = { key: string; label: string };
export type RosterPollAgenda = { title: string; options: RosterPollOption[]; allowChange: boolean };
export type RosterPollInput = RosterPollAgenda & { deadline: string };
export type RosterBallot = { option: string; note?: string; at: string; readonly receiptNo: string };
export type RosterBallotDetail = RosterBallot & { name: string; label: string; weight: string; version: string; revision: number };
export type RosterPoll = RosterPollInput & { id: string; version: string; ballot?: RosterBallot };
export type RosterPollResult = RosterPollInput & {
  id: string; version: string; results: (RosterPollOption & { count: number; weight: number })[];
  ballots: RosterBallotDetail[];
};

export function buildRosterBallotsCsv(ballots: readonly RosterBallotDetail[]): string {
  const lines = ["姓名,选项,权重,书面意见,提交时间（北京时间）,议题版本,提交序号,回执编号"];
  for (const ballot of ballots) {
    lines.push([ballot.name, ballot.label, ballot.weight, ballot.note, formatBeijingTime(ballot.at),
      ballot.version, ballot.revision, ballot.receiptNo].map(claimCsvCell).join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export function isPollClosed(deadline: string, now: number): boolean {
  const end = Date.parse(deadline);
  return !Number.isFinite(end) || now >= end;
}

export function canCastRosterBallot(poll: RosterPoll, now: number, ended: boolean): boolean {
  return !ended && !isPollClosed(poll.deadline, now) && (!poll.ballot || poll.allowChange);
}

export function buildRosterStatementsCsv(statements: readonly RosterStatement[]): string {
  const lines = ["类型,姓名,身份尾号,内容,提交时间（北京时间）"];
  for (const item of statements) {
    const kindLabel = item.kind === "question" ? "现场提问" : "书面发言";
    lines.push([
      kindLabel,
      item.attendee_name,
      item.identity_hint,
      item.content,
      formatBeijingTime(item.created_at),
    ].map(claimCsvCell).join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export { downloadFile as downloadMeetingFile } from "../download-file";
