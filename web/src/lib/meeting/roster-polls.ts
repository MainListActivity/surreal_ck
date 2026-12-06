import { meetingZh } from "../i18n/meeting.zh";
import { claimCsvCell } from "@surreal-ck/shared/claims-portal";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";
import {
  MAX_VOTING_ROSTER, ROSTER_REORG_SUMMARY_FIELD, rosterVotingSettingsSchema,
  type CaseClaimDecisionInput, type CaseClaimItemInput, type RosterCaseClaimRecord,
  type RosterVotingRow, type RosterVotingSettings, type RosterVotingSource,
} from "@surreal-ck/shared/roster-meeting-voting";
import type { PollMatterType } from "@surreal-ck/shared/roster-polls";
import { toRecordId } from "../record-id";
import type { SurrealConn } from "../surreal";
import type { RosterStatement } from "./roster";

export type RosterPollOption = { key: string; label: string };
export type RosterPollAgenda = {
  title: string;
  options: RosterPollOption[];
  allowChange: boolean;
  matterType?: PollMatterType;
};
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

type CaseSubmissionRow = {
  id: unknown;
  roster_id?: unknown;
  identity_code?: unknown;
  claim_items?: readonly CaseClaimItemInput[] | null;
};

type CaseDecisionRow = CaseClaimDecisionInput & {
  submission_id: unknown;
  version?: number | null;
};

async function readCaseClaims(conn: Pick<SurrealConn, "query">): Promise<RosterCaseClaimRecord[]> {
  try {
    const [submissions, decisions] = await Promise.all([
      conn.query<CaseSubmissionRow>(
        "SELECT id, roster_id, identity_code, claim_items FROM claim_submission WHERE status != 'draft'; /* redact */",
      ),
      conn.query<CaseDecisionRow>(
        `SELECT submission_id, version, confirmed_principal, confirmed_interest, confirmed_penalty,
          unconfirmed_amount, temporary_voting_weight, item_decisions FROM claim_decision; /* redact */`,
      ),
    ]);
    if (!submissions.length) return [];
    const latestBySubmission = new Map<string, CaseDecisionRow>();
    for (const decision of decisions) {
      const key = String(decision.submission_id);
      const current = latestBySubmission.get(key);
      if (!current || (decision.version ?? 0) >= (current.version ?? 0)) {
        latestBySubmission.set(key, decision);
      }
    }
    return submissions.map((submission) => ({
      roster_id: submission.roster_id,
      identity_code: submission.identity_code,
      claim_items: submission.claim_items,
      decision: latestBySubmission.get(String(submission.id)) ?? null,
    }));
  } catch {
    // 非破产案件工作区或无债权表权限时回落为空，由名册列或法定待核定口径处理。
    return [];
  }
}

export async function readRosterVotingSource(
  conn: Pick<SurrealConn, "query">,
  table: string,
  weightField: string | undefined,
  grouped: boolean,
  checkField?: string,
): Promise<RosterVotingSource> {
  const [rows, [employeeTotalAmount], caseClaims] = await Promise.all([
    conn.query<RosterVotingRow>(`
      SELECT id, IF $weight != NONE { $this[$weight] } AS voting_weight,
        IF $grouped { $this[$summary] } AS reorg_group_summary,
        ($table = "creditor_roster" AND employee_claim_id != NONE) AS employee_only,
        identity_code, identity_number,
        IF $checkField != NONE { $this[$checkField] } AS check_value
      FROM type::table($table) ORDER BY id LIMIT $limit;
    `, {
      table, weight: weightField, grouped, summary: ROSTER_REORG_SUMMARY_FIELD,
      checkField: checkField || undefined, limit: MAX_VOTING_ROSTER + 1,
    }),
    grouped
      ? conn.query("SELECT VALUE math::sum(total_amount) FROM employee_claim WHERE publicity_status != 'draft' GROUP ALL;")
      : [],
    readCaseClaims(conn),
  ]);
  if (rows.length > MAX_VOTING_ROSTER) throw new Error(meetingZh.rosterMeetingRecords.voterLimit);
  return {
    rows, hasWeightField: !!weightField, employeeTotalAmount,
    ...(caseClaims.length ? { caseClaims } : {}),
  };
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
