import { meetingZh } from "../i18n/meeting.zh";
import { claimCsvCell } from "@surreal-ck/shared/claims-portal";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";
import {
  MAX_VOTING_ROSTER, ROSTER_REORG_SUMMARY_FIELD, rosterVotingSettingsSchema,
  type RosterVotingRow, type RosterVotingSettings, type RosterVotingSource,
} from "@surreal-ck/shared/roster-meeting-voting";
import { toRecordId } from "../record-id";
import type { SurrealConn } from "../surreal";
import type { RosterStatement } from "./roster";

export type RosterPollOption = { key: string; label: string };
export type RosterPollAgenda = { title: string; options: RosterPollOption[]; allowChange: boolean };
export type RosterPollInput = RosterPollAgenda & { deadline: string };
export type RosterBallot = { option: string; note?: string; at: string; readonly receiptNo: string };
export type RosterBallotDetail = RosterBallot & {
  subject: string; name: string; label: string; weight: string; version: string; revision: number;
};
export type RosterPoll = RosterPollInput & { id: string; version: string; ballot?: RosterBallot };
export type RosterPollResult = RosterPollInput & {
  id: string; version: string; results: (RosterPollOption & { count: number; weight: number })[];
  ballots: RosterBallotDetail[];
};

export async function readRosterVotingSource(
  conn: Pick<SurrealConn, "query">,
  table: string,
  weightField: string | undefined,
  grouped: boolean,
): Promise<RosterVotingSource> {
  const [rows, [employeeTotalAmount]] = await Promise.all([
    conn.query<RosterVotingRow>(`
      SELECT id, IF $weight != NONE { $this[$weight] } AS voting_weight,
        IF $grouped { $this[$summary] } AS reorg_group_summary,
        ($table = "creditor_roster" AND employee_claim_id != NONE) AS employee_only
      FROM type::table($table) ORDER BY id LIMIT $limit;
    `, { table, weight: weightField, grouped, summary: ROSTER_REORG_SUMMARY_FIELD, limit: MAX_VOTING_ROSTER + 1 }),
    grouped
      ? conn.query("SELECT VALUE math::sum(total_amount) FROM employee_claim WHERE publicity_status != 'draft' GROUP ALL;")
      : [],
  ]);
  if (rows.length > MAX_VOTING_ROSTER) throw new Error(meetingZh.rosterMeetingRecords.voterLimit);
  return { rows, hasWeightField: !!weightField, employeeTotalAmount };
}

export async function writeRosterVotingSettings(
  conn: Pick<SurrealConn, "query">,
  meeting: string,
  settings: RosterVotingSettings,
): Promise<void> {
  const [saved] = await conn.query<unknown>(
    "UPDATE $meeting SET voting_settings = $settings RETURN VALUE id; /* redact */",
    { meeting: toRecordId(meeting), settings: rosterVotingSettingsSchema.parse(settings) },
  );
  if (!saved) throw new Error(meetingZh.rosterMeetingRecords.votingSaveFailed);
}

export function buildRosterBallotsCsv(ballots: readonly RosterBallotDetail[], copy = meetingZh.rosterExports): string {
  const lines = [copy.ballotsHeader];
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

export function buildRosterStatementsCsv(statements: readonly RosterStatement[], copy = meetingZh.rosterExports): string {
  const lines = [copy.statementsHeader];
  for (const item of statements) {
    const kindLabel = item.kind === "question" ? copy.question : copy.statement;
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
