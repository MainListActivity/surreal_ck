import { createHash } from "node:crypto";
import { createCaseClaimResolver, MAX_VOTING_ROSTER, type CaseClaimDecisionRow, type CaseClaimSubmissionRow, type RosterVotingRow } from "@surreal-ck/shared/roster-meeting-voting";
import type { FrozenVoter, FrozenVotingBasis } from "@surreal-ck/shared/roster-meeting-tally";
import { type DateTime, jsonify, RecordId, TextCodec } from "surrealdb";
import { dateTimeTimestamp } from "../db/surreal-values";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { HttpError } from "../http-error";
import { WORKSPACE_READ_ONLY } from "../workspaces/workspace-write-access";
import type { RosterQuery } from "./roster-gateway";
import { badChoice, ballotWriteSql, closed, recordDigest, writeVotingTransaction, type BallotWrite } from "./roster-votes";

/** 工作区模板 110 建立快照明细表，111 建立到期保留的计票依据。未迁移的工作区不采集，也不续投。 */
const SNAPSHOT_TEMPLATE_VERSION = 111;
const PARTS = 64;
const GRACE = "24h";
const TABLE = "roster_meeting_ballot_snapshot";
const PART_TABLE = "roster_meeting_ballot_snapshot_part";
const BASIS_TABLE = "roster_meeting_ballot_basis";
const BASIS_PART_TABLE = "roster_meeting_ballot_basis_part";
const VOTER_TABLE = "roster_meeting_ballot_voter";
const DAY = 86_400_000;

const readOnly = () => new HttpError(409, WORKSPACE_READ_ONLY, "托管订阅已失效，工作区目前只读，仍可查看和导出数据。");
const busy = () => new HttpError(409, "meeting-ballot-conflict", "表决繁忙，请稍后重试（不会重复计票）");
const noSnapshot = () => new HttpError(409, "meeting-ballot-snapshot-missing", "工作区已到期，且到期前没有留存此表决的资格与内容快照，不能继续投票");
const notAdmitted = () => new HttpError(409, "meeting-ballot-not-admitted", "工作区已到期，您在到期前没有完成核验入会，不能参加此表决");
const notListed = () => new HttpError(409, "meeting-ballot-not-listed", "工作区已到期，到期前留存的名册中没有您的表决资格，不能参加此表决");
const contentChanged = () => new HttpError(409, "meeting-ballot-content-changed", "表决内容或计票规则与到期前留存的快照不一致，已停止收票，请联系会议管理人");
const basisChanged = () => new HttpError(409, "meeting-ballot-basis-changed", "到期时保留的计票依据不完整或已被改动，已停止计票，请联系会议管理人");
const voterChanged = () => new HttpError(409, "meeting-ballot-voter-changed", "您的名册信息或债权额与到期前留存的快照不一致，不能提交表决，请联系会议管理人");

type PollRow = {
  id: RecordId; title: string; version: string; deadline: DateTime; options: Array<{ key: string; label: string }>;
  allow_change: boolean; weight_key?: string; matter_type?: string; created_at: DateTime;
};
type Rules = {
  sheet: string; table: string; display: string; check?: string; weight?: string;
  procedure?: unknown; settings?: unknown; employee?: unknown;
};
type VoterRow = RosterVotingRow & { weights?: unknown[] };
type Stored = { digest: string; revision: number; captured_at: DateTime };
type CaptureSource = {
  normal: boolean; closed: boolean; ready: boolean; at: DateTime; stored?: Stored; open: number; polls: PollRow[]; rules?: Rules;
  weightKeys: string[]; rows: VoterRow[]; submissions: CaseClaimSubmissionRow[]; decisions: CaseClaimDecisionRow[];
  header?: string; parts: Array<{ id: RecordId; digest: string }>; passes: RecordId[]; voters: string[];
};
type VoteSource = {
  poll?: PollRow; rules?: Rules; row?: VoterRow;
  submissions: CaseClaimSubmissionRow[]; decisions: CaseClaimDecisionRow[]; header?: string; part?: string;
};
type VoteState = {
  normal: boolean; cutoff?: DateTime; now: DateTime; eligible: boolean; stored?: Stored; admitted?: DateTime;
  source: VoteSource; proof: string; subjectPart: string;
};
type SnapshotContent = {
  meeting: string; rules: unknown; weightKeys?: string[]; polls: Record<string, unknown>; parts: Record<string, string>; voters: number;
};
/** skipped：没有需要采集的表决；unready：工作区尚未迁移；unbound：会议没有可用的名册表。 */
export type CaptureOutcome = "skipped" | "unready" | "unbound" | "unchanged" | "written";
/** none：没有可续投的未截止表决；missing：至少一个未截止表决没有可用快照。 */
export type BallotCoverage = "none" | "missing" | "covered";
export type ActiveBallotMeeting = { database: string; meeting: string; remaining?: number };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, entry]) => entry !== undefined && entry !== null)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => [key, sortKeys(entry)]));
}
/** 键序固定、空值省略的 JSON。快照比较和摘要都只使用这一种写法。 */
const canonical = (value: unknown) => JSON.stringify(sortKeys(jsonify(value)));

const partOf = (subject: string) => String(Number.parseInt(recordDigest(subject).slice(0, 8), 16) % PARTS);
const basisKey = (database: string, meeting: string, digest: string) => new RecordId(BASIS_TABLE, recordDigest(database, meeting, digest));
const meetingKey = (database: string, meeting: string) => recordDigest(database, meeting);
const voterKey = (database: string, meeting: string, pass: string) => new RecordId(VOTER_TABLE, recordDigest(database, meeting, pass));

function pollContent(poll: PollRow) {
  return {
    title: poll.title, version: poll.version, deadline: poll.deadline, options: poll.options, allowChange: poll.allow_change,
    weightKey: poll.weight_key, matterType: poll.matter_type, publishedAt: poll.created_at,
  };
}

function voterContent(row: VoterRow, claim: ReturnType<ReturnType<typeof createCaseClaimResolver>>) {
  return {
    subject: String(row.id), name: row.name, weights: row.weights, votingWeight: row.voting_weight, groups: row.reorg_group_summary,
    employeeOnly: row.employee_only === true,
    // 身份原值只取摘要，换人后同一行也不能继续使用原资格。
    identity: sha256(canonical([row.identity_code, row.identity_number, row.check_value])),
    claim: claim && { ...claim, unsecuredWeight: String(claim.unsecuredWeight) },
  };
}

function meetingId(meeting: string): RecordId {
  const id = TextCodec.parseRecordId(meeting);
  if (id.table.name !== "roster_meeting" || String(id) !== meeting) throw readOnly();
  return id;
}

const scopeSql = `
  LET $workspace = SELECT VALUE id FROM ONLY workspace WHERE db_name = $database AND status = 'active' LIMIT 1;
  IF $workspace = NONE { THROW 'poll-workspace-read-only'; };
  LET $authority = fn::roster_settlement_authority($workspace);
  LET $receipt = SELECT started_at, closed_at FROM ONLY $receiptId;
  LET $stored = SELECT digest, revision, captured_at FROM ONLY $snapshotId;`;

// 自然到期、会议在到期前真实开始且尚未结束，并在 24 小时内。退款、拒付没有 cutoff。
const graceSql = `!$authority.normal AND $authority.cutoff != NONE AND $receipt.started_at != NONE
  AND $receipt.started_at < $authority.cutoff AND $receipt.closed_at = NONE AND time::now() < $authority.cutoff + ${GRACE}`;

// 采集与投票使用同一组字段，任何影响资格或计票的字段都进入比较。
const rulesSql = `
  LET $bound = SELECT id, status, ends_at, roster_sheet, display_field, check_field, vote_weight_key, voting_settings FROM ONLY $meeting;
  LET $sheet = SELECT table_name, column_defs FROM ONLY $bound.roster_sheet WHERE workbook.id != NONE;
  LET $safe = $sheet != NONE AND string::matches($sheet.table_name, '^[a-z][a-z0-9_]{0,62}$');
  LET $standard = ($sheet.column_defs ?? []).filter(|$column| $column.key = 'voting_weight' AND $column.field_type IN ['number', 'decimal']);
  LET $weight = $bound.vote_weight_key ?? $standard[0].key;
  LET $procedure = (SELECT VALUE procedure_type FROM ONLY bankruptcy_case:current);
  LET $threshold = $bound.voting_settings.threshold ?? $procedure;
  LET $rules = IF $safe { {
    sheet: <string>$bound.roster_sheet, table: $sheet.table_name, display: $bound.display_field, check: $bound.check_field,
    weight: $weight, procedure: $procedure, settings: $bound.voting_settings,
    employee: IF $threshold IN ['reorganization', 'reorganization_grouped'] {
      (SELECT VALUE math::sum(total_amount) FROM employee_claim WHERE publicity_status != 'draft' GROUP ALL)[0]
    }
  } };`;
const pollFields = "id, title, version, deadline, options, allow_change, weight_key, matter_type, created_at";
const rowFields = `id, $this[$bound.display_field] AS name, $weightKeys.map(|$key| $this[$key]) AS weights,
  IF $weight != NONE { $this[$weight] } AS voting_weight, reorg_group_summary,
  ($sheet.table_name = 'creditor_roster' AND employee_claim_id != NONE) AS employee_only, identity_code, identity_number,
  IF $bound.check_field != NONE { $this[$bound.check_field] } AS check_value`;
const submissionFields = "id, roster_id, identity_code, claim_items";
const decisionFields = `submission_id, version, confirmed_principal, confirmed_interest, confirmed_penalty,
  unconfirmed_amount, temporary_voting_weight, item_decisions`;

const captureSql = `BEGIN;
  ${scopeSql}
  LET $voters = SELECT VALUE pass FROM roster_meeting_ballot_voter WHERE database = $database AND meeting = $meetingText;
  USE DB $database;
  LET $at = time::now();
  LET $ready = ((SELECT VALUE version FROM ONLY schema_version:current) ?? 0) >= $templateVersion;
  LET $polls = SELECT ${pollFields} FROM roster_meeting_poll WHERE meeting = $meeting ORDER BY id;
  LET $open = array::len($polls.filter(|$poll| $poll.deadline > $at));
  LET $useful = $authority.normal AND $receipt.closed_at = NONE AND $ready AND $open > 0;
  ${rulesSql}
  LET $weightKeys = array::distinct($polls.map(|$poll| $poll.weight_key).filter(|$key| $key != NONE)).sort();
  LET $take = $useful AND $rules != NONE;
  LET $captured = {
    normal: $authority.normal, closed: $receipt.closed_at != NONE, ready: $ready, at: $at, stored: $stored, open: $open,
    rules: $rules, weightKeys: $weightKeys,
    polls: IF $take { $polls } ELSE { [] },
    rows: IF $take { (SELECT ${rowFields} FROM type::table($sheet.table_name) ORDER BY id LIMIT ${MAX_VOTING_ROSTER + 1}) } ELSE { [] },
    submissions: IF $take { (SELECT ${submissionFields} FROM claim_submission WHERE status != 'draft') } ELSE { [] },
    decisions: IF $take { (SELECT ${decisionFields} FROM claim_decision) } ELSE { [] },
    header: IF $take { (SELECT VALUE content FROM ONLY $snapshotId) },
    parts: IF $take { (SELECT id, digest FROM ${PART_TABLE} WHERE meeting = $meeting) } ELSE { [] },
    passes: IF $take { (SELECT VALUE id FROM roster_meeting_pass WHERE meeting = $meeting AND status = 'active' AND lease_state = 'admitted') } ELSE { [] },
    voters: IF $take { $voters } ELSE { [] }
  };
  RETURN { capture: $captured };
  COMMIT;`;

const writeSql = `BEGIN;
  ${scopeSql}
  IF !$authority.normal OR $receipt.closed_at != NONE { THROW 'poll-workspace-read-only'; };
  IF ($stored.revision ?? 0) != $revision { THROW 'snapshot-superseded'; };
  IF $digest != NONE {
    UPSERT $snapshotId CONTENT { workspace: $workspace, database: $database, meeting: $meetingText, digest: $digest,
      revision: $revision + 1, captured_at: $at };
  };
  IF array::len($voters) > 0 {
    LET $admissions = $voters.map(|$voter| { id: $voter.id, workspace: $workspace, database: $database, meeting: $meetingText,
      pass: $voter.pass, admitted_at: time::now() });
    INSERT INTO ${VOTER_TABLE} $admissions ON DUPLICATE KEY UPDATE admitted_at = admitted_at RETURN NONE;
  };
  USE DB $database;
  FOR $part IN $parts { UPSERT $part.id CONTENT { meeting: $meeting, content: $part.content, digest: $part.digest } RETURN NONE; };
  IF $digest != NONE { UPSERT $snapshotId CONTENT { meeting: $meeting, content: $content, captured_at: $at } RETURN NONE; };
  USE DB _system;
  COMMIT;`;

// 事前核对和提交事务各执行一次。摘要不同说明期间有改动，提交必须回滚。
const voteSourceSql = `
  ${scopeSql}
  LET $admitted = SELECT VALUE admitted_at FROM ONLY $voterId;
  USE DB $database;
  LET $now = time::now();
  ${rulesSql}
  LET $pollRow = SELECT ${pollFields} FROM ONLY $poll WHERE meeting = $meeting;
  LET $row = IF $safe AND record::tb($subject) = $sheet.table_name { (SELECT ${rowFields} FROM ONLY $subject) };
  LET $direct = SELECT ${submissionFields} FROM claim_submission WHERE roster_id = $subject AND status != 'draft';
  LET $identity = [$row.identity_code, $row.identity_number, $row.check_value]
    .filter(|$value| type::is_string($value)).map(|$value| string::uppercase(string::trim($value))).filter(|$value| $value != '')[0];
  LET $submissions = IF array::len($direct) > 0 { $direct } ELSE IF $row != NONE AND $identity != NONE {
    (SELECT ${submissionFields} FROM claim_submission WHERE status != 'draft' AND string::uppercase(string::trim(identity_code)) = $identity)
  } ELSE { [] };
  LET $submissionIds = $submissions.map(|$submission| $submission.id);
  LET $source = {
    poll: $pollRow, rules: $rules, row: $row, submissions: $submissions,
    decisions: IF array::len($submissionIds) > 0 { (SELECT ${decisionFields} FROM claim_decision WHERE submission_id INSIDE $submissionIds) } ELSE { [] },
    header: (SELECT VALUE content FROM ONLY $snapshotId), part: (SELECT VALUE content FROM ONLY $partId)
  };
  LET $proof = crypto::sha256(<string>[$source, $stored, $admitted]);`;

const leaseSql = `SELECT VALUE id FROM $pass WHERE meeting = $meeting AND roster_row = $subject AND status = "active"
  AND lease_state = "admitted" AND lease_generation = $generation AND expires_at > $now`;

/**
 * 工作区自然到期后，继续完成到期前已发布的表决。
 *
 * 到期前：发布时采集快照，巡检按需刷新；系统库保存摘要，工作区保存明细。
 * 到期后：重新读取现状，与快照逐项比较，在同一事务内写入选票。
 * 所有语句固定，浏览器不能选择表或语句。
 */
export class RosterBallotContinuity {
  private readonly run: RosterQuery["query"];
  private readonly preserving = new Map<string, Promise<boolean>>();
  /** 计票依据写入后不变，按编号缓存解析结果。 */
  private readonly bases = new Map<string, FrozenVotingBasis>();

  constructor(run: RosterQuery["query"]) {
    this.run = async (sql, vars) => {
      try { return await run(sql, vars); }
      catch (error) {
        if (error instanceof Error && error.message.includes("poll-workspace-read-only")) throw readOnly();
        throw error;
      }
    };
  }

  private scope(database: string, meeting: string) {
    if (!/^ws_[a-z0-9_]+$/u.test(database)) throw readOnly();
    const key = meetingKey(database, meeting);
    return { database, meeting: meetingId(meeting), meetingText: meeting, snapshotId: new RecordId(TABLE, key),
      receiptId: new RecordId("roster_meeting_settlement", key) };
  }

  /** 到期前已开始、未结束的会议，以及工作区剩余可写时间。 */
  async active(): Promise<ActiveBallotMeeting[]> {
    const result = await this.run(`SELECT database, meeting, fn::hosted_workspace_write_state(workspace).writable_until AS until, time::now() AS at
      FROM roster_meeting_settlement WHERE started_at != NONE AND closed_at = NONE AND completed_at = NONE
      AND workspace.status = 'active' AND workspace.db_name = database;`);
    const found = (Array.isArray(result) ? result.at(-1) : []) as Array<{ database: string; meeting: string; until?: DateTime; at: DateTime }>;
    return found.map(({ database, meeting, until, at }) => ({ database, meeting,
      remaining: until ? dateTimeTimestamp(until) - dateTimeTimestamp(at) : undefined }));
  }

  /** 采集或刷新一场会议的快照。内容没有变化时不产生任何写入。 */
  async capture(database: string, meeting: string): Promise<CaptureOutcome> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.captureOnce(database, meeting); }
      catch (error) {
        // 并发刷新只接受一个版本，落后的一方必须重新读取。
        if (attempt >= 3 || !(error instanceof Error) || !error.message.includes("snapshot-superseded")) throw error;
      }
    }
  }

  private async captureOnce(database: string, meeting: string): Promise<CaptureOutcome> {
    const scope = this.scope(database, meeting);
    const result = await this.run(captureSql, { ...scope, templateVersion: SNAPSHOT_TEMPLATE_VERSION });
    const source = pick<{ capture: CaptureSource }>(result, "capture")?.capture;
    if (!source) throw new Error("表决快照读取结果无效");
    if (!source.normal || source.closed || !source.open) return "skipped";
    if (!source.ready) return "unready";
    if (!source.rules || !source.polls.length) return "unbound";
    if (source.rows.length > MAX_VOTING_ROSTER) throw new HttpError(409, "meeting-archive-roster-limit", "此会议名册超过归档人数上限，请缩小名册范围");

    const claimFor = createCaseClaimResolver({ claimSubmissions: source.submissions, claimDecisions: source.decisions });
    const groups = new Map<string, string[]>();
    for (const row of source.rows) {
      const part = partOf(String(row.id));
      const entries = groups.get(part) ?? [];
      entries.push(canonical(voterContent(row, claimFor(row))));
      groups.set(part, entries);
    }
    const parts = [...groups].map(([part, entries]) => {
      const content = `[${entries.sort().join(",")}]`;
      return { part, id: new RecordId(PART_TABLE, `${scope.snapshotId.id}_${part}`), content, digest: sha256(content) };
    });
    const content = canonical({
      meeting, rules: source.rules, weightKeys: source.weightKeys,
      polls: Object.fromEntries(source.polls.map((poll) => [String(poll.id), pollContent(poll)])),
      parts: Object.fromEntries(parts.map(({ part, digest }) => [part, digest])), voters: source.rows.length,
    } satisfies SnapshotContent);
    const digest = sha256(content);
    const saved = new Map(source.parts.map((part) => [String(part.id), part.digest]));
    const changedParts = parts.filter((part) => saved.get(String(part.id)) !== part.digest);
    const changed = source.stored?.digest !== digest || source.header !== content || changedParts.length > 0;
    const known = new Set(source.voters);
    // 编号统一用 SDK 写法。SurrealQL 的字符串转换使用另一种引号，会算出不同的登记编号。
    const voters = source.passes.map(String).filter((pass) => !known.has(pass)).map((pass) => ({ id: voterKey(database, meeting, pass), pass }));
    if (!changed && !voters.length) return "unchanged";
    await writeVotingTransaction({ query: this.run }, writeSql, {
      ...scope, at: source.at, revision: source.stored?.revision ?? 0, digest: changed ? digest : undefined, content, voters,
      parts: changedParts.map(({ id, content, digest }) => ({ id, content, digest })),
    });
    return "written";
  }

  /** 只读核对：已有快照是否完整，并覆盖全部未截止的表决。 */
  async coverage(database: string, meeting: string): Promise<BallotCoverage> {
    const source = pick<{ coverage: { eligible: boolean; polls: PollRow[]; stored?: Stored; header?: string } }>(await this.run(`BEGIN;
      ${scopeSql}
      LET $eligible = $receipt.closed_at = NONE AND ($authority.normal OR (${graceSql}));
      USE DB $database;
      LET $ready = ((SELECT VALUE version FROM ONLY schema_version:current) ?? 0) >= $templateVersion;
      RETURN { coverage: { eligible: $eligible, stored: $stored,
        polls: (SELECT ${pollFields} FROM roster_meeting_poll WHERE meeting = $meeting AND deadline > time::now()),
        header: IF $ready { (SELECT VALUE content FROM ONLY $snapshotId) } } };
      COMMIT;`, { ...this.scope(database, meeting), templateVersion: SNAPSHOT_TEMPLATE_VERSION }), "coverage")?.coverage;
    if (!source) throw new Error("表决快照读取结果无效");
    if (!source.eligible || !source.polls.length) return "none";
    if (!source.header || !source.stored || sha256(source.header) !== source.stored.digest) return "missing";
    const { polls } = JSON.parse(source.header) as SnapshotContent;
    return source.polls.every((poll) => canonical(pollContent(poll)) === JSON.stringify(polls[String(poll.id)])) ? "covered" : "missing";
  }

  /** 登记到期前已核验并获准入场的凭证。工作区到期后不会新增。 */
  async rememberVoter(database: string, meeting: string, pass: string) {
    await writeVotingTransaction({ query: this.run }, `BEGIN;
      ${scopeSql}
      IF $authority.normal AND $receipt.closed_at = NONE AND !record::exists($voterId) {
        CREATE $voterId SET workspace = $workspace, database = $database, meeting = $meetingText, pass = $passText, admitted_at = time::now();
      };
      COMMIT;`, { ...this.scope(database, meeting), voterId: voterKey(database, meeting, pass), passText: pass });
  }

  /** 到期后的投票。工作区已续费时返回 false，由普通规则处理。 */
  async cast(database: string, meeting: string, write: BallotWrite): Promise<boolean> {
    const subject = String(write.subject);
    const scope = this.scope(database, meeting);
    const vars = { ...scope, ...write, meeting: scope.meeting, voterId: voterKey(database, meeting, String(write.pass)),
      partId: new RecordId(PART_TABLE, `${scope.snapshotId.id}_${partOf(subject)}`) };
    for (let attempt = 0; ; attempt++) {
      const weightKeys = await this.weightKeys(scope);
      if (!weightKeys) return false;
      const state = pick<{ vote: VoteState }>(await this.run(`BEGIN;
        ${voteSourceSql}
        RETURN { vote: { normal: $authority.normal, cutoff: $authority.cutoff, now: $now, eligible: ${graceSql},
          stored: $stored, admitted: $admitted, source: $source, proof: $proof } };
        COMMIT;`, { ...vars, weightKeys }), "vote")?.vote;
      if (!state) throw new Error("表决快照核对结果无效");
      if (state.normal) return false;
      const poll = this.verify(state, meeting, String(write.poll), subject);
      if (!poll.options.some(({ key }) => key === write.choice)) throw badChoice();
      // 先保留到期时的计票依据，投票事务只登记它已被使用。
      const basisId = basisKey(database, meeting, state.stored!.digest);
      await this.preserve(database, meeting);
      try {
        await writeVotingTransaction({ query: this.run }, `BEGIN TRANSACTION;
          ${voteSourceSql}
          IF $authority.normal OR $proof != $expectedProof { THROW 'snapshot-superseded'; };
          IF !(${graceSql}) OR $bound.status != 'open' OR ($bound.ends_at != NONE AND $bound.ends_at <= $now)
            OR $pollRow.deadline <= $now { THROW 'poll-closed'; };
          IF !(${leaseSql} AND lease_expires_at > $now)[0] { THROW 'poll-identity-denied'; };
          LET $allow = $pollRow.allow_change;
          LET $weightKey = $pollRow.weight_key;
          LET $rawWeight = IF $weightKey != NONE { $row.weights[array::find_index($weightKeys, $weightKey)] };
          ${ballotWriteSql}
          LET $votedAfterExpiry = (SELECT VALUE at FROM $ballot)[0] >= $authority.cutoff;
          USE DB _system;
          LET $basis = SELECT used_at, cutoff FROM ONLY $basisId;
          IF $basis = NONE OR $basis.cutoff != $authority.cutoff { THROW 'snapshot-superseded'; };
          IF $votedAfterExpiry AND ($basis.used_at = NONE OR $basis.used_at < $authority.cutoff) { UPDATE $basisId SET used_at = $now RETURN NONE; };
          COMMIT TRANSACTION;`, { ...vars, weightKeys, basisId, expectedProof: state.proof });
        return true;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("snapshot-superseded")) throw error;
        if (attempt >= 2) throw busy();
      }
    }
  }

  /**
   * 到期后把最后一份快照单独保留，续费后的刷新不会覆盖它。重复调用不产生写入。
   * 返回 true 表示已有人在本次到期后投票，此依据将用于计票。
   */
  preserve(database: string, meeting: string): Promise<boolean> {
    const key = meetingKey(database, meeting);
    let pending = this.preserving.get(key);
    if (!pending) {
      pending = this.preserveOnce(database, meeting).finally(() => { this.preserving.delete(key); });
      this.preserving.set(key, pending);
    }
    return pending;
  }

  private async preserveOnce(database: string, meeting: string): Promise<boolean> {
    const scope = this.scope(database, meeting);
    const [stored] = rowsOf<{ digest: string }>(await this.run("SELECT digest FROM $snapshotId;", scope));
    if (!stored) return false;
    const basisId = basisKey(database, meeting, stored.digest);
    const result = await retryAtomicConflict(() => this.run(`BEGIN;
      ${scopeSql}
      LET $eligible = ${graceSql} AND $stored.digest = $digest AND $stored.captured_at < $authority.cutoff;
      LET $basis = SELECT used_at, cutoff FROM ONLY $basisId;
      LET $fresh = $eligible AND ($basis = NONE OR $basis.cutoff != $authority.cutoff);
      USE DB $database;
      LET $ready = ((SELECT VALUE version FROM ONLY schema_version:current) ?? 0) >= $templateVersion;
      IF $fresh AND $ready AND !record::exists($basisId) {
        LET $header = SELECT VALUE content FROM ONLY $snapshotId;
        IF $header = NONE OR crypto::sha256($header) != $digest { THROW 'ballot-basis-changed'; };
        CREATE $basisId SET meeting = $meeting, content = $header RETURN NONE;
        LET $copies = SELECT type::record('${BASIS_PART_TABLE}', string::concat(record::id($basisId), '_', record::id(id))) AS id,
          $basisId AS basis, content, digest FROM ${PART_TABLE} WHERE meeting = $meeting;
        INSERT INTO ${BASIS_PART_TABLE} $copies RETURN NONE;
      };
      -- 发布交接期间旧版后端接受的到期后投票没有登记，在此补登。
      LET $voted = $eligible AND $ready AND (SELECT VALUE id FROM roster_meeting_ballot WHERE meeting = $meeting AND at >= $authority.cutoff LIMIT 1)[0] != NONE;
      USE DB _system;
      -- 续费后内容未变时会沿用同一份依据，以本次到期后是否使用过为准。
      LET $used = $basis.used_at != NONE AND $basis.used_at >= $authority.cutoff;
      IF $fresh AND $ready {
        UPSERT $basisId MERGE { workspace: $workspace, database: $database, meeting: $meetingText, digest: $digest,
          captured_at: $stored.captured_at, cutoff: $authority.cutoff } RETURN NONE;
      };
      IF $voted AND !$used { UPDATE $basisId SET used_at = time::now() RETURN NONE; };
      RETURN { preserved: { used: $voted OR $used } };
      COMMIT;`, { ...scope, basisId, digest: stored.digest, templateVersion: SNAPSHOT_TEMPLATE_VERSION })).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes("ballot-basis-changed")) throw contentChanged();
      throw error;
    });
    return pick<{ preserved: { used: boolean } }>(result, "preserved")?.preserved.used === true;
  }

  /** 有人在到期后投过票的计票依据，按最近一次使用的先后排列。内容与系统库摘要不符时拒绝计票。 */
  async frozen(database: string, meeting: string): Promise<FrozenVotingBasis[]> {
    this.scope(database, meeting);
    const used = rowsOf<{ id: RecordId; digest: string; captured_at: DateTime }>(await this.run(
      `SELECT id, digest, captured_at, used_at FROM ${BASIS_TABLE} WHERE database = $database AND meeting = $meetingText AND used_at != NONE ORDER BY used_at;`,
      { database, meetingText: meeting },
    ));
    const found: FrozenVotingBasis[] = [];
    for (const { id, digest, captured_at } of used) {
      const key = String(id);
      const basis = this.bases.get(key) ?? await this.readBasis(database, id, digest);
      this.bases.delete(key);
      this.bases.set(key, basis);
      if (this.bases.size > 8) this.bases.delete(this.bases.keys().next().value!);
      found.push({ ...basis, capturedAt: new Date(dateTimeTimestamp(captured_at)).toISOString() });
    }
    return found;
  }

  private async readBasis(database: string, basisId: RecordId, digest: string): Promise<FrozenVotingBasis> {
    const basis = pick<{ basis: { header?: string; parts: Array<{ content: string }> } }>(await this.run(`BEGIN;
      USE DB $database;
      LET $basis = { header: (SELECT VALUE content FROM ONLY $basisId), parts: (SELECT content FROM ${BASIS_PART_TABLE} WHERE basis = $basisId) };
      USE DB _system;
      RETURN { basis: $basis };
      COMMIT;`, { database, basisId }), "basis")?.basis;
    if (!basis?.header || sha256(basis.header) !== digest) throw basisChanged();
    const { polls, parts, rules } = JSON.parse(basis.header) as SnapshotContent & { rules: Rules };
    const contents = new Map(basis.parts.map(({ content }) => [sha256(content), content]));
    const voters = Object.values(parts).flatMap((part) => {
      const content = contents.get(part);
      if (!content) throw basisChanged();
      return (JSON.parse(content) as Array<FrozenVoter & { identity?: string; weights?: unknown }>)
        .map(({ identity: _identity, weights: _weights, ...voter }) => voter);
    });
    return { capturedAt: "", pollIds: Object.keys(polls), hasWeightField: rules.weight !== undefined, procedureType: rules.procedure,
      votingSettings: rules.settings, employeeTotalAmount: rules.employee, voters };
  }

  /** 权重列以快照为准，现状缺列时比较结果必然不同。返回 undefined 表示工作区已恢复正常。 */
  private async weightKeys(scope: ReturnType<RosterBallotContinuity["scope"]>): Promise<string[] | undefined> {
    const entry = pick<{ entry: { normal: boolean; expired: boolean; header?: string } }>(await this.run(`BEGIN;
      ${scopeSql}
      USE DB $database;
      LET $ready = ((SELECT VALUE version FROM ONLY schema_version:current) ?? 0) >= $templateVersion;
      RETURN { entry: { normal: $authority.normal, expired: $authority.cutoff != NONE,
        header: IF $ready { (SELECT VALUE content FROM ONLY $snapshotId) } } };
      COMMIT;`, { ...scope, templateVersion: SNAPSHOT_TEMPLATE_VERSION }), "entry")?.entry;
    if (!entry) throw new Error("表决快照读取结果无效");
    if (entry.normal) return undefined;
    if (!entry.expired) throw readOnly();
    if (!entry.header) throw noSnapshot();
    try { return (JSON.parse(entry.header) as SnapshotContent).weightKeys ?? []; }
    catch { throw contentChanged(); }
  }

  private verify(state: VoteState, meeting: string, pollId: string, subject: string): PollRow {
    const { cutoff, now, stored, source } = state;
    if (!cutoff) throw readOnly();
    const cutoffAt = dateTimeTimestamp(cutoff);
    if (dateTimeTimestamp(now) >= cutoffAt + DAY) throw closed();
    if (!state.eligible) throw readOnly();
    if (!stored || dateTimeTimestamp(stored.captured_at) >= cutoffAt) throw noSnapshot();
    if (!source.header || sha256(source.header) !== stored.digest) throw contentChanged();
    const snapshot = JSON.parse(source.header) as SnapshotContent;
    if (snapshot.meeting !== meeting) throw contentChanged();
    const poll = source.poll;
    const saved = snapshot.polls[pollId];
    if (!saved) throw noSnapshot();
    if (!poll || canonical(pollContent(poll)) !== JSON.stringify(saved)) throw contentChanged();
    if (dateTimeTimestamp(poll.created_at) >= cutoffAt) throw noSnapshot();
    if (dateTimeTimestamp(poll.deadline) <= dateTimeTimestamp(now)) throw closed();
    if (!source.rules || canonical(source.rules) !== JSON.stringify(snapshot.rules)) throw contentChanged();
    if (!state.admitted || dateTimeTimestamp(state.admitted) >= cutoffAt) throw notAdmitted();
    const partDigest = snapshot.parts[partOf(subject)];
    if (!partDigest) throw notListed();
    if (!source.part || sha256(source.part) !== partDigest) throw contentChanged();
    const voter = (JSON.parse(source.part) as Array<{ subject: string }>).find((entry) => entry.subject === subject);
    if (!voter) throw notListed();
    const claim = source.row && createCaseClaimResolver({ claimSubmissions: source.submissions, claimDecisions: source.decisions })(source.row);
    if (!source.row || canonical(voterContent(source.row, claim)) !== JSON.stringify(voter)) throw voterChanged();
    return poll;
  }

  /**
   * 参会会话最长两小时。到期后，同一凭证可重新核验以完成已发布的表决。
   * 只更新会话字段；没有到期前登记、已撤销或被移出的凭证不能使用。
   */
  async renewLease(database: string, meeting: string, lease: {
    pass: RecordId; subject: RecordId; generation: number; session: string; until: DateTime; actor: string; name: string; replaced: boolean;
  }): Promise<boolean> {
    const result = await retryAtomicConflict(() => this.run(`BEGIN TRANSACTION;
      ${scopeSql}
      LET $admitted = SELECT VALUE admitted_at FROM ONLY $voterId;
      LET $allowed = ${graceSql} AND $admitted != NONE AND $admitted < $authority.cutoff
        AND $stored != NONE AND $stored.captured_at < $authority.cutoff;
      USE DB $database;
      LET $now = time::now();
      LET $live = $allowed AND (SELECT VALUE id FROM $meeting WHERE status = 'open' AND (ends_at = NONE OR ends_at > $now))[0] != NONE
        AND (SELECT VALUE id FROM roster_meeting_poll WHERE meeting = $meeting AND deadline > $now LIMIT 1)[0] != NONE
        AND (${leaseSql})[0] != NONE;
      IF $live {
        UPDATE $pass SET lease_generation = $generation + 1, lease_session = $leaseId, lease_verified_at = $now,
          lease_expires_at = time::min([$until, $authority.cutoff + ${GRACE}]), failure_count = 0, last_attempt_at = NONE,
          failure_window_at = NONE, locked_until = NONE;
        CREATE roster_meeting_audit SET action = 'verify_ok', target = $pass, actor = $actor;
        CREATE roster_meeting_event SET meeting = $meeting, pass = $pass, subject = $subject, kind = 'verified', name = $name, at = $now;
        IF $replaced {
          CREATE roster_meeting_audit SET action = 'replaced', target = $pass, actor = $actor;
          CREATE roster_meeting_event SET meeting = $meeting, pass = $pass, subject = $subject, kind = 'replaced', at = $now;
        };
      };
      USE DB _system;
      RETURN { renewed: $live };
      COMMIT TRANSACTION;`, {
      ...this.scope(database, meeting), voterId: voterKey(database, meeting, String(lease.pass)), pass: lease.pass, subject: lease.subject,
      generation: lease.generation, leaseId: lease.session, until: lease.until, actor: lease.actor, name: lease.name, replaced: lease.replaced,
    }));
    return pick<{ renewed: boolean }>(result, "renewed")?.renewed === true;
  }
}

const rowsOf = <T>(result: unknown): T[] => Array.isArray(result) && Array.isArray(result.at(-1)) ? result.at(-1) as T[] : [];

/** 事务结果含 BEGIN、COMMIT 等空值，只取带指定键的返回对象。 */
function pick<T extends object>(result: unknown, key: keyof T & string): T | undefined {
  return Array.isArray(result)
    ? result.find((value): value is T => value !== null && typeof value === "object" && key in value) : undefined;
}
