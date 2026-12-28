import { DateTime, isRetryableConflict, jsonify, RecordId } from "surrealdb";
import { z } from "zod";
import type { ArchiveKind } from "@surreal-ck/shared/workbook-system-specs";
import { extractNativeQuotaError, type NativeQuotaInfo } from "@surreal-ck/shared/native-quota";
import {
  defaultResolutionThreshold, MAX_VOTING_ROSTER, rosterVotingSettingsSchema, rosterPollAttendees, type RosterVotingSource,
} from "@surreal-ck/shared/roster-meeting-voting";
import { archivableTallyNotices, buildArchivedMeetingTally, captureArchivedTally, restoreJoinedSubjects, type ArchivedTallyBasis, type FrozenVotingBasis, type RosterMeetingTally } from "@surreal-ck/shared/roster-meeting-tally";
import { dateTimeTimestamp, toIsoDateTimeString } from "../db/surreal-values";
import { HttpError } from "../http-error";
import { callRosterGateway, rosterArchiveApi, type RosterQuery } from "./roster-gateway";
import { WORKSPACE_READ_ONLY } from "../workspaces/workspace-write-access";
import { storeTally, type FixedTally } from "./roster-archived-tally";
import { archiveVoteRowKey, recordDigest, rosterJoinedSubjects, rows, voteResultsWithAttendance, type Ballot } from "./roster-votes";

export const archiveConfigSchema = z.object({
  attendanceSheet: z.string().min(7).max(512),
  voteSheet: z.string().min(7).max(512),
  ballotSheet: z.union([z.string().trim().min(7).max(512), z.literal(""), z.null()]).optional()
    .transform((value) => (value ? value : null)),
  weightField: z.string().trim().min(1).max(128).optional(),
});

const attendanceFields = { meeting_id: "text", subject_id: "text", name: "text", attended: "checkbox",
  duration_ms: "number", segments: "text", timeline: "text" };
const voteFields = { meeting_id: "text", poll_id: "text", title: "text", version: "text", option: "text",
  label: "text", count: "number", weight: "number", ballots: "text" };
const ballotFields = {
  meeting_id: "text", poll_id: "text", poll_title: "text",
  attendee_name: "text", identity_hint: "text",
  option_label: "text", weight: "decimal", voted_at: "date", is_final: "checkbox",
};

const safeArchiveTable = /^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$/u;

export type ArchiveSheet = { id: RecordId; workbook: RecordId; table_name: string; column_defs: unknown };
export type ExpectedSubject = { subject: string; name: string };
type ArchiveMeeting = { id: RecordId; title: string; status?: string; vote_weight_key?: string; ends_at?: unknown; ended_at?: unknown };
type ArchivePass = { id: RecordId; roster_row: RecordId };
export type TimelineEvent = {
  id: RecordId; subject: RecordId; pass: RecordId; kind: string; at: DateTime; connection?: string; actor?: string; name?: string;
};

const configError = () => new HttpError(400, "meeting-archive-config-invalid",
  "请选择同一工作簿内符合字段要求的独立签到表、表决表和逐票明细表，权重须绑定名册的数值列");
const quotaError = () => new HttpError(409, "meeting-archive-quota", "会议归档记录配额不足，签到与表决均未写入");
const archiveConflict = () => new HttpError(409, "meeting-archive-conflict", "归档工作表已改变，请刷新后重试");
const archiveUnavailable = () => new HttpError(503, "meeting-archive-unavailable", "会议归档暂不可写入");

export function formatIdentityHint(checkValue: unknown, passId: string): string {
  const raw = typeof checkValue === "string" || typeof checkValue === "number" || typeof checkValue === "bigint"
    ? String(checkValue).trim().replace(/\s+/gu, "")
    : "";
  if (raw.length >= 4) return `尾号 ${raw.slice(-4).toUpperCase()}`;
  const cleanedPass = passId.replace(/^roster_meeting_pass:/u, "").replace(/[^a-zA-Z0-9]/gu, "");
  return `尾号 ${cleanedPass.slice(-4).toUpperCase() || "0000"}`;
}

function columns(sheet: ArchiveSheet): Map<string, string> {
  const parsed = z.array(z.object({ key: z.string(), field_type: z.string().optional() })).safeParse(sheet.column_defs);
  return new Map(parsed.success ? parsed.data.map((column) => [column.key, column.field_type ?? "text"]) : []);
}

function matchesFieldType(actual: string | undefined, key: string, expected: string): boolean {
  if (key === "weight" && (expected === "number" || expected === "decimal")) {
    return actual === "number" || actual === "decimal";
  }
  return actual === expected;
}

export function matchesArchiveSheet(sheet: ArchiveSheet, kind: ArchiveKind): boolean {
  const required = { attendance: attendanceFields, vote: voteFields, ballot: ballotFields }[kind];
  const fields = columns(sheet);
  return Object.entries(required).every(([key, type]) => matchesFieldType(fields.get(key), key, type));
}

export function verifyArchiveSheets(
  roster: ArchiveSheet,
  attendance: ArchiveSheet,
  vote: ArchiveSheet,
  weightField?: string,
  ballot?: ArchiveSheet,
) {
  const targets = ballot ? [attendance, vote, ballot] : [attendance, vote];
  if (new Set([roster.table_name, ...targets.map((sheet) => sheet.table_name)]).size !== targets.length + 1
    || targets.some((sheet) => String(sheet.workbook) !== String(roster.workbook) || !safeArchiveTable.test(sheet.table_name))
    || (weightField && !["number", "decimal"].includes(columns(roster).get(weightField) ?? ""))) throw configError();
  if (!matchesArchiveSheet(attendance, "attendance") || !matchesArchiveSheet(vote, "vote")
    || (ballot && !matchesArchiveSheet(ballot, "ballot"))) {
    throw configError();
  }
}

function attendanceRow(subject: ExpectedSubject, events: TimelineEvent[], cutoff: number, attended: boolean) {
  const connections = new Map<string, { joined?: number; left?: number; pass: string }>();
  const detachments = new Map<string, number[]>();
  let name = subject.name;
  const timeline = events.flatMap((event) => {
    const at = dateTimeTimestamp(event.at);
    if (!at || at > cutoff) return [];
    const pass = String(event.pass);
    if (event.name) name = event.name;
    if (event.connection) {
      const connection = connections.get(event.connection) ?? { pass };
      if (event.kind === "joined") connection.joined ??= at;
      if (event.kind === "left") connection.left ??= at;
      connections.set(event.connection, connection);
    }
    if (["kicked", "replaced", "revoked", "rejected"].includes(event.kind)) {
      const times = detachments.get(pass) ?? [];
      times.push(at);
      detachments.set(pass, times);
    }
    return [{ kind: event.kind, at: new Date(at).toISOString(), actor: event.actor, connection: event.connection }];
  });
  const intervals = [...connections.entries()].flatMap(([id, { joined, left, pass }]) => {
    if (joined === undefined) return [];
    const forced = detachments.get(pass)?.find((at) => at >= joined);
    const confirmed = Math.min(left ?? Infinity, forced ?? Infinity);
    return [{ id, joined, left: Math.max(joined, Math.min(confirmed, cutoff)), estimated: confirmed === Infinity }];
  }).sort((left, right) => left.joined - right.joined);
  let duration = 0;
  let last = 0;
  for (const { joined, left } of intervals) {
    duration += Math.max(0, left - Math.max(last, joined));
    last = Math.max(last, left);
  }
  return { subject_id: subject.subject, name, attended,
    duration_ms: duration, timeline: JSON.stringify(timeline),
    segments: JSON.stringify(intervals.map(({ id, joined, left, estimated }) => ({
      id, joined: new Date(joined).toISOString(), left: new Date(left).toISOString(), estimated,
    }))) };
}

function exportBallot(ballot: Ballot) {
  return { name: ballot.name, option: ballot.choice, at: toIsoDateTimeString(ballot.at), note: ballot.note,
    revision: ballot.revision, weight: jsonify(ballot.weight) };
}

/** 随归档一起写入的更正版本。 */
export type CorrectionWrite = {
  version: number; base_digest: string; digest: string; reason: string; outcome: string;
  corrected_by: string; corrected_by_name: string; corrected_at: DateTime;
};
export async function archiveMeeting(
  db: RosterQuery,
  meeting: ArchiveMeeting,
  targets: { attendance: ArchiveSheet; vote: ArchiveSheet; ballot?: ArchiveSheet },
  subjects: ExpectedSubject[],
  cutoff: number,
  quota: NativeQuotaInfo,
  checkValuesBySubject?: ReadonlyMap<string, unknown>,
  settlementWrite?: (body: Record<string, unknown>) => Promise<void>,
  live: readonly FrozenVotingBasis[] = [],
  archived?: Pick<FixedTally, "basis" | "frozen" | "stored" | "version">,
  correction?: CorrectionWrite,
) {
  const frozen = archived?.frozen ?? live;
  const meetingId = String(meeting.id);
  const events = rows<TimelineEvent>(await db.query(
    "SELECT * FROM roster_meeting_event WHERE meeting = $meeting AND at <= $cutoff ORDER BY at, id;",
    { meeting: meeting.id, cutoff: new DateTime(new Date(cutoff)) },
  ));
  const history = new Map<string, TimelineEvent[]>();
  const expected = new Map(subjects.map((subject) => [subject.subject, subject]));
  for (const event of events) {
    const subject = String(event.subject);
    if (!expected.has(subject)) expected.set(subject, { subject, name: event.name ?? "" });
    const entries = history.get(subject) ?? [];
    entries.push(event);
    history.set(subject, entries);
  }
  const ballots = rows<Ballot>(await db.query(
    "SELECT * FROM roster_meeting_ballot WHERE meeting = $meeting ORDER BY revision, id;", { meeting: meeting.id },
  ));
  const ballotsByPoll = new Map<string, Map<string, Ballot[]>>();
  for (const ballot of ballots) {
    const poll = String(ballot.poll);
    const subject = String(ballot.subject);
    const groups = ballotsByPoll.get(poll) ?? new Map<string, Ballot[]>();
    const revisions = groups.get(subject) ?? [];
    revisions.push(ballot);
    groups.set(subject, revisions);
    ballotsByPoll.set(poll, groups);
  }
  const joinedEvents = events.filter(({ kind }) => kind === "joined");
  const countedPolls = await voteResultsWithAttendance(db, meeting, cutoff, joinedEvents);
  // 已归档会议沿用首次归档的出席名单，晚到的入会记录不改变人数。
  const pollResults = archived ? restoreJoinedSubjects(archived.basis, countedPolls) : countedPolls;
  const attendees = new Set(pollResults.length
    ? pollResults.flatMap((poll) => [...rosterPollAttendees(poll)])
    : rosterJoinedSubjects(joinedEvents, cutoff));
  for (const poll of pollResults) {
    for (const { subject, name } of poll.ballots) {
      if (!expected.has(subject)) expected.set(subject, { subject, name });
    }
  }
  for (const person of archived?.basis.correction?.people ?? []) {
    if (!expected.has(person.subject)) expected.set(person.subject, person);
  }
  const attendance = [...expected.values()].map((subject) => ({
    id: new RecordId(targets.attendance.table_name, "meeting_" + recordDigest(meetingId, subject.subject)),
    values: attendanceRow(subject, history.get(subject.subject) ?? [], cutoff, attendees.has(subject.subject)),
  }));
  const passRows = targets.ballot
    ? rows<ArchivePass>(await db.query(`
      SELECT id, roster_row FROM roster_meeting_pass WHERE meeting = $meeting ORDER BY created_at, id;
    `, { meeting: meeting.id }))
    : [];
  let basis = archived?.basis;
  let source: RosterVotingSource & { procedureType?: unknown; votingSettings?: unknown } = { rows: [], hasWeightField: false };
  if (!basis && pollResults.length) {
    const response = await callRosterGateway<RosterVotingSource & { procedureType?: unknown; votingSettings?: unknown }>(
      db, "voting-basis", { meeting: meeting.id },
    );
    if (response.status !== 200) throw archiveUnavailable();
    if (response.body.rows.length > MAX_VOTING_ROSTER) {
      throw new HttpError(409, "meeting-archive-roster-limit", "此会议名册超过归档人数上限，请缩小名册范围");
    }
    source = response.body;
  }
  // 首次归档也从保存后的依据计票，保证以后重新生成得到同一结果。
  basis ??= JSON.parse(JSON.stringify(jsonify(captureArchivedTally({ source, polls: pollResults, frozenCount: frozen.length, cutoff,
    threshold: defaultResolutionThreshold(source.procedureType),
    settings: rosterVotingSettingsSchema.safeParse(source.votingSettings).data })))) as ArchivedTallyBasis;
  if (basis.frozenCount !== frozen.length) {
    throw new HttpError(409, "meeting-archive-basis-changed", "首次归档的计票依据不完整或已被改动，已停止重新生成，请联系会议管理人");
  }
  const voting: RosterMeetingTally | undefined = pollResults.length ? buildArchivedMeetingTally(basis, frozen, pollResults) : undefined;
  const tallyNotices = voting && archivableTallyNotices(voting.notices);
  const votes = pollResults.flatMap((poll) => {
    const evaluatedPoll = voting?.evaluations.get(poll.id);
    const ballotAnnotations = evaluatedPoll && evaluatedPoll.threshold !== "reorganization_grouped"
      ? evaluatedPoll.ballotAnnotations
      : undefined;
    const tallyNotice = tallyNotices?.get(poll.id);
    return poll.results.map((result) => {
      const evaluatedOption = evaluatedPoll?.results.find(({ key }) => key === result.key);
      return {
        id: new RecordId(targets.vote.table_name, archiveVoteRowKey(meetingId, poll.id, result.key)),
        values: {
          poll_id: poll.id,
          title: poll.title,
          version: poll.version,
          option: result.key,
          label: result.label,
          count: evaluatedOption?.count ?? result.count,
          weight: evaluatedOption?.weight ?? result.weight,
          legal_result: evaluatedPoll?.approveKey === result.key
            ? JSON.stringify(tallyNotice ? { ...evaluatedPoll, tallyNotice } : evaluatedPoll)
            : undefined,
          ballots: JSON.stringify([...(ballotsByPoll.get(poll.id) ?? [])].flatMap(([subject, revisions]) => {
            if (revisions.at(-1)?.choice !== result.key) return [];
            const annotation = ballotAnnotations?.[subject];
            return [{
              subject,
              revisions: revisions.map(exportBallot),
              // 更正时移出的人员没有份额，回执应显示未计入。
              reorgGroups: voting?.groupsBySubject.get(subject) ?? (basis?.correction && evaluatedPoll?.threshold === "reorganization_grouped" ? {} : undefined),
              ...(annotation ? { votingStatus: annotation } : {}),
            }];
          })),
        },
      };
    });
  });

  let ballotEntries: Array<{ id: RecordId; values: Record<string, unknown> }> = [];
  if (targets.ballot) {
    const headIds = new Set(rows<RecordId>(await db.query(
      "SELECT VALUE ballot FROM roster_meeting_ballot_head WHERE meeting = $meeting;", { meeting: meeting.id },
    )).map(String));
    const passBySubject = new Map<string, string>();
    for (const passRow of passRows) {
      passBySubject.set(String(passRow.roster_row), String(passRow.id));
    }
    const pollById = new Map(pollResults.map((poll) => [poll.id, poll]));
    const ballotTable = targets.ballot.table_name;
    ballotEntries = ballots.map((ballot) => {
      const pollId = String(ballot.poll);
      const poll = pollById.get(pollId);
      const subjectKey = String(ballot.subject);
      const passId = passBySubject.get(subjectKey) ?? "";
      const rawOptionLabel = poll?.results.find(({ key }) => key === ballot.choice)?.label ?? ballot.choice;
      const evaluatedPoll = voting?.evaluations.get(pollId);
      const annotation = evaluatedPoll && evaluatedPoll.threshold !== "reorganization_grouped"
        ? evaluatedPoll.ballotAnnotations?.[subjectKey]
        : undefined;
      const optionLabel = annotation?.ineligibleReason
        ? `${rawOptionLabel}（${annotation.ineligibleReason}）`
        : rawOptionLabel;
      const weight = annotation ? annotation.effectiveWeight : Number(jsonify(ballot.weight));
      return {
        id: new RecordId(ballotTable, "meeting_" + recordDigest(meetingId, String(ballot.id))),
        values: {
          meeting_id: meetingId,
          poll_id: pollId,
          poll_title: poll?.title ?? "",
          attendee_name: ballot.name,
          identity_hint: formatIdentityHint(checkValuesBySubject?.get(subjectKey), passId),
          option_label: optionLabel,
          weight,
          voted_at: ballot.at,
          is_final: headIds.has(String(ballot.id)),
        },
      };
    });
  }

  const binding = {
    meeting: meeting.id,
    attendance: { id: targets.attendance.id, table: targets.attendance.table_name },
    vote: { id: targets.vote.id, table: targets.vote.table_name },
    ...(targets.ballot ? { ballot: { id: targets.ballot.id, table: targets.ballot.table_name } } : {}),
  };
  if (quota.policy) {
    if (!quota.ledger.usage_trusted || !quota.usage) {
      throw new HttpError(503, "meeting-archive-quota-unavailable", "暂时无法核实记录配额，未写入会议归档");
    }
    const quotaChecks: readonly [ArchiveSheet, Array<{ id: RecordId }>][] = targets.ballot
      ? [[targets.attendance, attendance], [targets.vote, votes], [targets.ballot, ballotEntries]]
      : [[targets.attendance, attendance], [targets.vote, votes]];
    for (const [target, entries] of quotaChecks) {
      if (!entries.length) continue;
      const usage = quota.usage.tables.find((row) => row.table === target.table_name)?.record;
      if (!usage) throw new HttpError(503, "meeting-archive-quota-unavailable", "暂时无法核实目标表配额，未写入会议归档");
      if (usage.limit.kind === "unlimited") continue;
      const existing = await callRosterGateway<RecordId[]>(db, "archive", {
        ...binding, mode: "existing", entries: entries.map(({ id }) => ({ id })),
      });
      if (existing.status === 409) throw archiveConflict();
      if (existing.status !== 200) throw archiveUnavailable();
      if (usage.remaining == null) throw new HttpError(503, "meeting-archive-quota-unavailable", "暂时无法核实目标表配额，未写入会议归档");
      if (BigInt(usage.remaining) < BigInt(entries.length - existing.body.length)) throw quotaError();
    }
  }

  const body = {
    ...binding, mode: "write", entries: [...attendance, ...votes],
    ...(targets.ballot ? { ballots: ballotEntries } : {}), subjects,
    // 会议进行中生成的只是阶段归档，不固定结果。
    ...(meeting.status === "closed" ? { tally: archived?.stored ?? storeTally(basis), version: archived?.version ?? 1 } : {}),
    ...(correction ? { correction } : {}),
  };
  try {
    if (settlementWrite) await settlementWrite(body);
    else await db.query(`
      BEGIN TRANSACTION;
      LET $archive = api::invoke('${rosterArchiveApi}', { method: 'post', body: $body });
      IF $archive.body.code = 'workspace-read-only' { THROW "archive-workspace-read-only"; };
      IF $archive.status = 409 { THROW "archive-binding-changed"; };
      IF $archive.status != 200 { THROW "archive-write-failed"; };
      COMMIT TRANSACTION;
    `, { body });
  } catch (error) {
    if (extractNativeQuotaError(error)?.code === "quota_exceeded" || (error instanceof Error && error.message.includes("quota-records-exceeded"))) {
      throw quotaError();
    }
    if (isRetryableConflict(error) || (error instanceof Error && error.message.includes("archive-binding-changed"))) {
      throw archiveConflict();
    }
    if (error instanceof Error && error.message.includes("archive-workspace-read-only")) {
      throw new HttpError(409, WORKSPACE_READ_ONLY, "托管订阅已失效，工作区目前只读，仍可查看和导出数据。");
    }
    if (error instanceof Error && error.message.includes("archive-write-failed")) throw archiveUnavailable();
    throw error;
  }
  return {
    attendanceSheet: String(targets.attendance.id),
    voteSheet: String(targets.vote.id),
    ...(targets.ballot ? { ballotSheet: String(targets.ballot.id) } : {}),
  };
}
