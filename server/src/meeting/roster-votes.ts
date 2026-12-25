import { createHash, randomUUID } from "node:crypto";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { ballotExclusion, describeVoterStanding, resolveRowCaseClaim, type RosterVotingSource } from "@surreal-ck/shared/roster-meeting-voting";
import { frozenVoterStanding, type ArchivedTallyBasis, type FrozenVotingBasis } from "@surreal-ck/shared/roster-meeting-tally";
import { POLL_MATTER_TYPES, type PollMatterType } from "@surreal-ck/shared/roster-polls";
import { DateTime, jsonify, QueryError, RecordId, StringRecordId } from "surrealdb";
import { z } from "zod";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { dateTimeTimestamp, toIsoDateTimeString } from "../db/surreal-values";
import { HttpError } from "../http-error";
import { WORKSPACE_READ_ONLY } from "../workspaces/workspace-write-access";
import { callRosterGateway, rosterRowsApi, type RosterQuery } from "./roster-gateway";

const pollTable = "roster_meeting_poll";
const headTable = "roster_meeting_ballot_head";
const ballotTable = "roster_meeting_ballot";
const MAX_POLLS = 50;
const MAX_WRITE_ATTEMPTS = 6;

const choice = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u);
const agendaItem = z.object({
  title: z.string().trim().min(1).max(200),
  options: z.array(z.object({ key: choice, label: z.string().trim().min(1).max(96) })).min(2).max(10)
    .refine((options) => new Set(options.map(({ key }) => key)).size === options.length),
  allowChange: z.boolean(),
  matterType: z.enum(POLL_MATTER_TYPES).optional(),
});
export const voteAgendaSchema = z.array(agendaItem).max(MAX_POLLS);
export const openPollSchema = agendaItem.extend({ deadline: z.iso.datetime({ offset: true }) });
export const castVoteSchema = z.object({
  option: choice,
  note: z.string().trim().max(500).transform((value) => value || undefined).optional(),
  requestId: z.uuid().optional(),
});
type OpenPoll = z.infer<typeof openPollSchema>;
type Vote = z.infer<typeof castVoteSchema>;
type Poll = {
  id: RecordId; meeting: RecordId; title: string; version: string; deadline: DateTime;
  options: OpenPoll["options"]; allow_change: boolean; weight_key?: string; matter_type?: PollMatterType;
};
export type Ballot = {
  id: RecordId; poll: RecordId; subject: RecordId; name: string; choice: string; note?: string;
  at: DateTime; weight: unknown; revision: number;
};
type VotingMeeting = { id: RecordId; vote_weight_key?: string; status?: string; archived_at?: unknown; corrected_at?: unknown };
type AttendanceMeeting = VotingMeeting & { ends_at?: unknown; ended_at?: unknown };
type JoinedEvent = { subject: RecordId; at: DateTime };
type Identity = { id: RecordId; roster_row: RecordId; lease_generation: number };

export function rows<T>(result: unknown): T[] {
  return Array.isArray(result) && Array.isArray(result[0]) ? result[0] as T[] : [];
}

export function recordDigest(...values: string[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function archiveVoteRowKey(meeting: string, poll: string, option: string): string {
  return "meeting_" + recordDigest(meeting, poll, option);
}

function pollId(id: string): StringRecordId {
  if (!/^roster_meeting_poll:⟨[0-9a-f-]{36}⟩$/u.test(id)) throw notFound();
  return new StringRecordId(id);
}

function ballotHead(poll: RecordId, row: RecordId): RecordId {
  return new RecordId(headTable, recordDigest(String(poll), String(row)));
}

const notFound = () => new HttpError(404, "meeting-poll-not-found", "找不到此会议的表决或回执");
export const closed = () => new HttpError(409, "meeting-poll-closed", "表决已截止或会议已结束");
const locked = () => new HttpError(409, "meeting-ballot-locked", "此表决不可更改，或提交编号已用于其他选择");
export const badChoice = () => new HttpError(400, "meeting-ballot-option-invalid", "请选择此表决议题的有效选项");
export const denied = () => new HttpError(401, "meeting-roster-denied", "无法验证参会凭证");

function wasVotingTransactionCancelled(error: unknown): boolean {
  if (error instanceof QueryError && error.isCancelled) return true;
  return error instanceof Error &&
    /^(?:(?:Cannot COMMIT|There was a problem with the key-value store): )?(?:The transaction (?:has been|was) cancelled|The query was not executed due to a cancelled transaction)\.?$/iu.test(error.message);
}

export async function writeVotingTransaction(db: RosterQuery, sql: string, params: Record<string, unknown>) {
  try {
    await retryAtomicConflict(() => db.query(sql, params), (error) => {
      const quota = extractNativeQuotaError(error);
      return quota ? quota.code === "quota_policy_changed" && quota.retryable : wasVotingTransactionCancelled(error);
    }, MAX_WRITE_ATTEMPTS);
  } catch (error) {
    const quota = extractNativeQuotaError(error);
    if (quota?.code === "quota_exceeded") {
      throw new HttpError(409, "meeting-vote-quota", "表决记录配额不足，请联系会议管理人");
    }
    if (quota?.code === "quota_ledger_unavailable" || quota?.code === "quota_ledger_rebuilding") {
      throw new HttpError(503, "meeting-vote-quota-unavailable", "表决配额暂不可用，请稍后重试");
    }
    if (quota?.code === "quota_conflict" || quota?.code === "quota_policy_changed" || isAtomicConflict(error) || wasVotingTransactionCancelled(error)) {
      throw new HttpError(409, "meeting-ballot-conflict", "表决繁忙，请稍后重试（不会重复计票）");
    }
    const message = error instanceof Error ? error.message : "";
    if (message.includes("poll-closed")) throw closed();
    if (message.includes("poll-limit")) throw new HttpError(409, "meeting-poll-limit", "此会议的表决议题已达到上限");
    if (message.includes("poll-ballot-locked")) throw locked();
    if (message.includes("poll-identity-denied")) throw denied();
    if (message.includes("poll-workspace-read-only")) {
      throw new HttpError(409, WORKSPACE_READ_ONLY, "托管订阅已失效，工作区目前只读，仍可查看和导出数据。");
    }
    throw error;
  }
}

async function requirePoll(db: RosterQuery, meeting: VotingMeeting, id: string): Promise<Poll> {
  const [poll] = rows<Poll>(await db.query("SELECT * FROM $id WHERE meeting = $meeting;", { id: pollId(id), meeting: meeting.id }));
  if (!poll) throw notFound();
  return poll;
}

function publicPoll(poll: Poll) {
  return {
    id: String(poll.id), title: poll.title, version: poll.version, deadline: toIsoDateTimeString(poll.deadline),
    options: poll.options, allowChange: poll.allow_change,
    ...(poll.matter_type ? { matterType: poll.matter_type } : {}),
  };
}

function publicBallot(ballot: Ballot) {
  return { option: ballot.choice, note: ballot.note, at: toIsoDateTimeString(ballot.at),
    receiptNo: `VOT-${recordDigest(String(ballot.id)).slice(0, 12).toUpperCase()}` } as const;
}

async function latestBallot(db: RosterQuery, poll: RecordId, subject: RecordId): Promise<Ballot | undefined> {
  return rows<Ballot>(await db.query("SELECT * FROM (SELECT VALUE ballot FROM $head);", {
    head: ballotHead(poll, subject),
  }))[0];
}

export async function pollsForMeeting(db: RosterQuery, meeting: VotingMeeting) {
  return rows<Poll>(await db.query(
    "SELECT * FROM roster_meeting_poll WHERE meeting = $meeting ORDER BY created_at, id;", { meeting: meeting.id },
  ));
}

export async function publishPoll(db: RosterQuery, meeting: VotingMeeting, input: OpenPoll) {
  const id = new RecordId(pollTable, randomUUID());
  const deadline = new DateTime(new Date(input.deadline));
  const matterType: PollMatterType = input.matterType ?? "other";
  const version = recordDigest(String(id), input.title, deadline.toString(), JSON.stringify(input.options), String(input.allowChange), meeting.vote_weight_key ?? "", matterType);
  await writeVotingTransaction(db, `
    BEGIN TRANSACTION;
    IF !(SELECT VALUE id FROM $meeting WHERE status = "open"
      AND ($deadline <= ends_at OR ends_at = NONE))[0] OR $deadline <= time::now() { THROW "poll-closed"; };
    IF array::len(SELECT VALUE id FROM roster_meeting_poll WHERE meeting = $meeting LIMIT $max) >= $max {
      THROW "poll-limit";
    };
    CREATE $id SET meeting = $meeting, title = $title, deadline = $deadline, options = $options,
      allow_change = $allow, weight_key = $weightKey, matter_type = $matterType, version = $version;
    COMMIT TRANSACTION;
  `, { id, meeting: meeting.id, deadline, version, title: input.title, options: input.options,
    allow: input.allowChange, weightKey: meeting.vote_weight_key, matterType, max: MAX_POLLS });
  return publicPoll(await requirePoll(db, meeting, String(id)));
}

export async function participantPolls(db: RosterQuery, meeting: VotingMeeting, subject: RecordId) {
  const polls = await pollsForMeeting(db, meeting);
  if (!polls.length) return [];
  const ballots = rows<Ballot>(await db.query("SELECT * FROM (SELECT VALUE ballot FROM $heads);", {
    heads: polls.map(({ id }) => ballotHead(id, subject)),
  }));
  const byPoll = new Map(ballots.map((ballot) => [String(ballot.poll), ballot]));
  const archived = await readArchivedBallotCounts(db, meeting, subject, ballots);
  const corrected = toIsoDateTimeString(meeting.corrected_at);
  return polls.map((poll) => {
    const ballot = byPoll.get(String(poll.id));
    return {
      ...publicPoll(poll),
      ballot: ballot && { ...publicBallot(ballot), archivedCounted: archived.get(String(ballot.id)) },
      // 只告知已更正和时间，更正人与原因只供管理员查看。
      ...(corrected ? { correctedAt: corrected } : {}),
    };
  });
}

async function readArchivedBallotCounts(db: RosterQuery, meeting: VotingMeeting, subject: RecordId, ballots: Ballot[]) {
  const counts = new Map<string, boolean>();
  if (meeting.status !== "closed" || !meeting.archived_at || !ballots.length) return counts;
  try {
    const response = await callRosterGateway<Array<{ id: RecordId; counted: boolean }>>(db, "receipt-tally", {
      meeting: meeting.id,
      subject: String(subject),
      ballots: ballots.map((ballot) => ({
        id: ballot.id, poll: String(ballot.poll),
        archiveKey: archiveVoteRowKey(String(meeting.id), String(ballot.poll), ballot.choice),
      })),
    });
    if (response?.status === 200 && Array.isArray(response.body)) {
      for (const { id, counted } of response.body) {
        if (typeof counted === "boolean") counts.set(String(id), counted);
      }
    }
  } catch {
    // 旧库未升级或归档暂不可读时，仍可下载选票留存回执，计票状态显示未确认。
  }
  return counts;
}

/** 普通投票与到期续投共用的写入语句。调用方先准备 $now 与 $rawWeight。 */
export const ballotWriteSql = `
    LET $old = (SELECT VALUE ballot FROM $head)[0];
    LET $current = (SELECT * FROM $old)[0];
    LET $retry = (SELECT * FROM $ballot)[0];
    IF $retry != NONE {
      IF $retry.choice != $choice OR $retry.note != $note { THROW "poll-ballot-locked"; };
    } ELSE IF $current = NONE OR $current.choice != $choice OR $current.note != $note OR ($request AND $allow) {
      IF $current != NONE AND !$allow { THROW "poll-ballot-locked"; };
      LET $weight = IF $current != NONE { $current.weight } ELSE IF $weightKey = NONE { 1dec } ELSE {
        IF type::is_number($rawWeight) AND $rawWeight >= 0 { <decimal>$rawWeight } ELSE { 0dec }
      };
      CREATE $ballot SET meeting = $meeting, poll = $poll, subject = $subject, name = $name,
        choice = $choice, note = $note, weight = $weight, revision = ($current.revision ?? 0) + 1, at = $now;
      UPSERT $head SET meeting = $meeting, poll = $poll, ballot = $ballot;
      -- 到期瞬间表权限会静默忽略写入，必须读回确认，不能把旧票当成本次结果。
      IF (SELECT VALUE ballot FROM $head)[0] != $ballot OR !record::exists($ballot) { THROW "poll-workspace-read-only"; };
    };`;

export type BallotWrite = {
  meeting: RecordId; pass: RecordId; generation: number; poll: RecordId; subject: RecordId; name: string;
  head: RecordId; ballot: RecordId; choice: string; note?: string; request: boolean;
};

export async function castVote(db: RosterQuery, meeting: VotingMeeting, pass: Identity, name: string, id: string, input: Vote,
  onSaved?: (ballot: Ballot, version: string) => Promise<void>, protectedWrite?: (write: BallotWrite) => Promise<void>) {
  const poll = await requirePoll(db, meeting, id);
  // 续投先核对议题是否被改动，再在受保护写入中校验选项。
  if (!protectedWrite && !poll.options.some((option) => option.key === input.option)) throw badChoice();
  const subject = pass.roster_row;
  const head = ballotHead(poll.id, subject);
  const ballot = new RecordId(ballotTable, recordDigest(String(head), input.requestId ?? randomUUID()));
  const write: BallotWrite = { meeting: meeting.id, pass: pass.id, generation: pass.lease_generation, poll: poll.id,
    subject, name, head, ballot, choice: input.option, note: input.note, request: Boolean(input.requestId) };
  if (protectedWrite) await protectedWrite(write);
  else await writeVotingTransaction(db, `
    BEGIN TRANSACTION;
    LET $now = time::now();
    IF !(SELECT VALUE id FROM $meeting WHERE status = "open" AND (ends_at = NONE OR ends_at > $now))[0]
      OR $deadline <= $now { THROW "poll-closed"; };
    IF !(SELECT VALUE id FROM $pass WHERE meeting = $meeting AND roster_row = $subject
      AND status = "active" AND lease_state = "admitted" AND lease_generation = $generation
      AND lease_expires_at > $now AND expires_at > $now)[0] { THROW "poll-identity-denied"; };
    LET $roster = api::invoke('${rosterRowsApi}', { method: 'post', body: { meeting: $meeting, ids: [$subject], poll: $poll } });
    IF $roster.status != 200 OR array::len($roster.body) != 1 { THROW "poll-identity-denied"; };
    LET $rawWeight = $roster.body[0].weight;
    ${ballotWriteSql}
    COMMIT TRANSACTION;
  `, { ...write, deadline: poll.deadline, allow: poll.allow_change, weightKey: poll.weight_key });
  const [saved] = rows<Ballot>(await db.query("SELECT * FROM $ballot;", { ballot }));
  const result = saved ?? await latestBallot(db, poll.id, subject);
  if (!result) throw notFound();
  await onSaved?.(result, poll.version);
  return publicBallot(result);
}

export async function readVoterStanding(db: RosterQuery, meeting: VotingMeeting, subject: RecordId) {
  const response = await callRosterGateway<RosterVotingSource & { procedureType?: unknown; votingSettings?: unknown }>(
    db, "voting-basis", { meeting: meeting.id },
  );
  if (response?.status !== 200 || !Array.isArray(response.body?.rows)) return undefined;
  const { rows, hasWeightField, procedureType, votingSettings } = response.body;
  const subjectId = String(subject);
  const row = rows.find(({ id }) => String(id) === subjectId);
  if (!row) return undefined;
  const caseClaim = resolveRowCaseClaim(row, response.body);
  return describeVoterStanding({
    procedureType, votingSettings, hasWeightField,
    votingWeight: hasWeightField ? row.voting_weight : 0, groupSummary: row.reorg_group_summary,
    caseClaim, employeeOnly: row.employee_only === true,
  });
}

export async function receipt(db: RosterQuery, meeting: VotingMeeting, subject: RecordId, id: string,
  frozen: readonly FrozenVotingBasis[] = [], archivedBasis?: ArchivedTallyBasis) {
  const poll = await requirePoll(db, meeting, id);
  const ballot = await latestBallot(db, poll.id, subject);
  const label = ballot && poll.options.find(({ key }) => key === ballot.choice)?.label;
  if (!ballot || !label) throw notFound();
  const basis = frozen.filter(({ pollIds }) => pollIds.includes(String(poll.id))).at(-1) ?? archivedBasis;
  const frozenStanding = basis && frozenVoterStanding(basis, String(subject));
  // 更正时移出的人员不能退回当前名册的口径。
  const fixedOnly = !!meeting.corrected_at;
  const [voterStanding, archived] = await Promise.all([
    frozenStanding ?? (fixedOnly ? undefined : readVoterStanding(db, meeting, subject)),
    readArchivedBallotCounts(db, meeting, subject, [ballot]),
  ]);
  return { title: poll.title, version: poll.version, deadline: toIsoDateTimeString(poll.deadline), name: ballot.name,
    ...publicBallot(ballot), label, revision: ballot.revision, voterStanding,
    closed: meeting.status === "closed",
    archivedCounted: archived.get(String(ballot.id)),
    correctedAt: toIsoDateTimeString(meeting.corrected_at),
    exclusion: meeting.status !== "closed" && voterStanding ? ballotExclusion(voterStanding, poll.matter_type) : undefined } as const;
}

export async function voteResults(db: RosterQuery, meeting: VotingMeeting) {
  const polls = await pollsForMeeting(db, meeting);
  if (!polls.length) return [];
  type Total = { poll: RecordId; choice: string; count: number; weight: unknown };
  const [{ totals, ballots }] = await db.query(`
    RETURN {
      totals: (SELECT poll, ballot.choice AS choice, count() AS count, math::sum(ballot.weight) AS weight
        FROM roster_meeting_ballot_head WHERE meeting = $meeting GROUP BY poll, choice),
      ballots: (SELECT * FROM (SELECT VALUE ballot FROM roster_meeting_ballot_head WHERE meeting = $meeting) ORDER BY at, id)
    };
  `, { meeting: meeting.id }) as [{ totals: Total[]; ballots: Ballot[] }];
  const byOption = new Map(totals.map((row) => [JSON.stringify([String(row.poll), row.choice]), row]));
  const byPoll = new Map<string, Ballot[]>();
  for (const ballot of ballots) {
    const key = String(ballot.poll);
    const entries = byPoll.get(key);
    if (entries) entries.push(ballot);
    else byPoll.set(key, [ballot]);
  }
  return polls.map((poll) => ({
    ...publicPoll(poll),
    // 未绑定权重列的议题，选票记录的是人数而不是债权额。
    weighted: poll.weight_key !== undefined,
    results: poll.options.map((option) => {
      const row = byOption.get(JSON.stringify([String(poll.id), option.key]));
      return { ...option, count: row?.count ?? 0, weight: Number(jsonify(row?.weight ?? 0)) };
    }),
    ballots: (byPoll.get(String(poll.id)) ?? []).map((ballot) => ({
      ...publicBallot(ballot), subject: String(ballot.subject), name: ballot.name, weight: String(ballot.weight),
      label: poll.options.find(({ key }) => key === ballot.choice)?.label ?? ballot.choice,
      revision: ballot.revision, version: poll.version,
    })),
  }));
}

export function rosterJoinedSubjects(events: readonly JoinedEvent[], cutoff: number): string[] {
  return [...new Set(events.flatMap(({ subject, at }) => {
    const timestamp = dateTimeTimestamp(at);
    return timestamp && timestamp < cutoff ? [String(subject)] : [];
  }))];
}

export async function voteResultsWithAttendance(
  db: RosterQuery, meeting: AttendanceMeeting, cutoff: number, joinedEvents?: readonly JoinedEvent[],
) {
  const results = await voteResults(db, meeting);
  if (!results.length) return [];
  const joined = joinedEvents ?? rows<JoinedEvent>(await db.query(
    'SELECT subject, at FROM roster_meeting_event WHERE meeting = $meeting AND kind = "joined" AND at <= $cutoff;',
    { meeting: meeting.id, cutoff: new DateTime(new Date(cutoff)) },
  ));
  const meetingEnd = Math.min(dateTimeTimestamp(meeting.ended_at) || Infinity, dateTimeTimestamp(meeting.ends_at) || Infinity);
  return results.map((poll) => ({
    ...poll,
    joinedSubjects: rosterJoinedSubjects(joined, Math.min(Date.parse(poll.deadline ?? ""), meetingEnd)),
  }));
}
