import { createHash, randomUUID } from "node:crypto";
import { DateTime, RecordId, TextCodec } from "surrealdb";
import { withRootDatabaseSessions } from "../db/root-connection";
import { env } from "../env";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { HttpError } from "../http-error";
import { RosterBallotAlertStore } from "./roster-ballot-monitor";
import { RosterBallotContinuity } from "./roster-ballot-continuity";
import { recordDigest } from "./roster-votes";
import type { RosterQuery } from "./roster-gateway";
import { settlementArchiveSql } from "./roster-settlement-archive";
import { toIsoDateTimeString } from "../db/surreal-values";

export type SettlementBinding = { id: string; table: string };
export type SettlementBindings = { roster: SettlementBinding; attendance?: SettlementBinding; vote?: SettlementBinding; ballot?: SettlementBinding };
export type SettlementReceipt = {
  id: RecordId; database: string; meeting: string; room?: string; started_at?: DateTime;
  start_token?: string; start_reserved_at?: DateTime; pending_room?: string; bindings?: SettlementBindings;
  archived_at?: DateTime; closed_at?: DateTime; closed_by?: string; grace_cutoff?: DateTime; completed_at?: DateTime;
  lease_token?: string; lease_until?: DateTime; next_check_at: DateTime; attempts: number;
};
const denied = () => new HttpError(409, "workspace-read-only", "托管订阅已失效，工作区目前只读，仍可查看和导出数据。");
const conflict = () => new HttpError(409, "meeting-roster-conflict", "会议状态已改变，请刷新后重试");
const unavailable = () => new HttpError(503, "meeting-settlement-unavailable", "会议收尾暂不可用，请稍后重试");
function last<T>(result: unknown): T | undefined {
  if (!Array.isArray(result)) throw unavailable();
  return result.at(-1) as T | undefined;
}
function key(database: string, meeting: string) {
  if (!/^ws_[a-z0-9_]+$/u.test(database)) throw denied();
  const id = TextCodec.parseRecordId(meeting);
  if (id.table.name !== "roster_meeting" || String(id) !== meeting) throw denied();
  return new RecordId("roster_meeting_settlement", recordDigest(database, meeting));
}
const attendeeKey = (database: string, meeting: string, room: string, pass: string, generation: number) =>
  new RecordId("roster_meeting_settlement_attendee", recordDigest(database, meeting, room, pass, String(generation)));
const selectTarget = `LET $workspace = SELECT VALUE id FROM ONLY workspace WHERE db_name = $database AND status = 'active' LIMIT 1;
IF $workspace = NONE { THROW 'settlement-denied'; };
LET $authority = fn::roster_settlement_authority($workspace);
LET $receipt = SELECT * FROM ONLY $id FOR UPDATE;`;
const naturalGrace = `$authority.cutoff != NONE AND $receipt.started_at != NONE AND $receipt.started_at < $authority.cutoff`;
// Cross-database mutations are fixed statements; neither the browser nor a
// caller supplies a query or selects a table. Every mutation checks the
// protected receipt and current entitlement in the same transaction.
export class RosterSettlementStore {
  /** 到期前已发布表决的快照与续投，和收尾共用同一受保护会话。 */
  readonly ballots: RosterBallotContinuity;
  readonly ballotAlerts: RosterBallotAlertStore;

  constructor(private readonly run: RosterQuery["query"] = (sql, vars) => withRootDatabaseSessions(async get =>
    (await get("_system", env.SURREAL_NS)).query(sql, vars).collect())) {
    this.ballots = new RosterBallotContinuity(run);
    this.ballotAlerts = new RosterBallotAlertStore(run);
  }

  private async query(sql: string, vars: Record<string, unknown>) {
    try { return await retryAtomicConflict(() => this.run(sql, vars)); }
    catch (error) {
      if (error instanceof Error) {
        if (error.message.includes("settlement-denied")) throw denied();
        if (error.message.includes("settlement-conflict")) throw conflict();
      }
      throw error;
    }
  }
  private scope(database: string, meeting: string) { return { database, meeting, id: key(database, meeting) }; }

  async lookup(database: string, meeting: string): Promise<SettlementReceipt | undefined> {
    return last(await this.query("SELECT * FROM ONLY $id;", this.scope(database, meeting)));
  }
  async reserveStart(database: string, meeting: string): Promise<string> {
    const token = randomUUID();
    await this.query(`BEGIN;
      ${selectTarget}
      IF !$authority.normal { THROW 'settlement-denied'; };
      IF $receipt.closed_at != NONE OR $receipt.start_token != NONE { THROW 'settlement-conflict'; };
      UPSERT $id SET workspace = $workspace, database = $database, meeting = $meeting,
        start_token = $startProof, start_reserved_at = time::now(), pending_room = NONE,
        next_check_at = time::now() + 1m, last_failure = NONE;
      COMMIT;`, { ...this.scope(database, meeting), startProof: token });
    return token;
  }
  async registerRoom(database: string, meeting: string, token: string, room: string) {
    const result = await this.query(`UPDATE $id SET pending_room = $room WHERE start_token = $startProof RETURN id;`,
      { ...this.scope(database, meeting), startProof: token, room });
    if (!Array.isArray(last(result)) || (last(result) as unknown[]).length !== 1) throw conflict();
  }
  async confirmStart(database: string, meeting: string, token: string, room: string, bindings: SettlementBindings) {
    await this.query(`BEGIN;
      ${selectTarget}
      IF !$authority.normal OR $receipt.start_token != $startProof OR $receipt.pending_room != $room { THROW 'settlement-denied'; };
      LET $started = time::now();
      USE DB $database;
      LET $bound = SELECT room_id, status FROM ONLY type::record($meeting);
      IF $bound.status != 'open' OR $bound.room_id != $room { THROW 'settlement-conflict'; };
      USE DB _system;
      UPDATE $id SET room = $room, started_at = $receipt.started_at ?? $started, bindings = $bindings,
        start_token = NONE, start_reserved_at = NONE, pending_room = NONE, next_check_at = time::now() + 30s;
      COMMIT;`, { ...this.scope(database, meeting), startProof: token, room, bindings });
  }
  async failedStart(database: string, meeting: string, token: string, cleaned: boolean) {
    await this.query(`UPDATE $id SET last_failure = 'start', next_check_at = time::now() + 30s,
      start_token = IF $cleaned { NONE } ELSE { start_token }, pending_room = IF $cleaned { NONE } ELSE { pending_room }
      WHERE start_token = $startProof;`, { ...this.scope(database, meeting), startProof: token, cleaned });
  }

  /** Existing verified attendees only; callers still apply the ordinary
   * identity, generation, room, and operation-specific checks. */
  async rememberAttendee(database: string, meeting: string, room: string, pass: RecordId, generation: number) {
    await this.query(`BEGIN;
      ${selectTarget}
      IF $authority.normal AND $receipt.started_at != NONE AND $receipt.room = $room AND $receipt.closed_at = NONE {
        INSERT INTO roster_meeting_settlement_attendee { id: $attendee, settlement: $id, room: $room,
          pass: <string>$pass, generation: $generation, joined_at: time::now() }
          ON DUPLICATE KEY UPDATE joined_at = joined_at;
      };
      COMMIT;`, { ...this.scope(database, meeting), room, pass, generation,
      attendee: attendeeKey(database, meeting, room, String(pass), generation) });
  }
  async pending(database: string): Promise<Set<string>> {
    const result = await this.query(`SELECT VALUE meeting FROM roster_meeting_settlement WHERE database = $database
      AND closed_at != NONE AND completed_at = NONE;`, { database });
    return new Set(last<string[]>(result) ?? []);
  }
  async grace(database: string, meeting: string, room: string, participant?: { pass: RecordId; generation: number }, hostJoinedAt?: DateTime): Promise<boolean> {
    const result = await this.query(`BEGIN;
      ${selectTarget}
      LET $joined = IF $attendee != NONE { SELECT * FROM ONLY $attendee } ELSE { NONE };
      RETURN $receipt != NONE AND $receipt.room = $room AND $receipt.closed_at = NONE AND $receipt.start_token = NONE
        AND ($authority.normal OR ((${naturalGrace}) AND time::now() < $authority.cutoff + 24h
          AND ($attendee = NONE OR ($joined != NONE AND $joined.settlement = $id AND $joined.joined_at < $authority.cutoff))
          AND ($hostJoinedAt = NONE OR $hostJoinedAt < $authority.cutoff)));
      COMMIT;`, { ...this.scope(database, meeting), room, attendee: participant && attendeeKey(database, meeting, room, String(participant.pass), participant.generation), hostJoinedAt });
    // Transaction returns one explicit boolean; BEGIN/COMMIT return null.
    return Array.isArray(result) && result.includes(true);
  }

  async requestClose(database: string, meeting: string, room: string, actor: string, automatic = false, legacyAt?: DateTime): Promise<SettlementReceipt> {
    await this.query(`BEGIN;
      ${selectTarget}
      IF $receipt.start_token != NONE OR ($receipt.room != NONE AND $receipt.room != $room) { THROW 'settlement-conflict'; };
      LET $newClose = $receipt.closed_at = NONE;
      IF $newClose AND $automatic {
        IF !(${naturalGrace}) OR time::now() < $authority.cutoff + 24h { THROW 'settlement-denied'; };
      } ELSE IF $newClose AND !$authority.normal AND !(( ${naturalGrace} ) AND time::now() < $authority.cutoff + 24h) {
        THROW 'settlement-denied';
      };
      USE DB $database;
      LET $bound = SELECT id, room_id, ended_at, roster_sheet, attendance_sheet, vote_sheet, ballot_sheet FROM ONLY type::record($meeting) FOR UPDATE;
      IF $bound.room_id != $room { THROW 'settlement-conflict'; };
      LET $at = $bound.ended_at ?? IF $legacyAt != NONE AND $legacyAt <= time::now() { $legacyAt } ELSE { time::floor(time::now(), 1ms) };
      LET $bindings = IF $authority.normal {
        { roster: (SELECT <string>id AS id, table_name AS table FROM ONLY $bound.roster_sheet),
          attendance: IF $bound.attendance_sheet != NONE { SELECT <string>id AS id, table_name AS table FROM ONLY $bound.attendance_sheet },
          vote: IF $bound.vote_sheet != NONE { SELECT <string>id AS id, table_name AS table FROM ONLY $bound.vote_sheet },
          ballot: IF $bound.ballot_sheet != NONE { SELECT <string>id AS id, table_name AS table FROM ONLY $bound.ballot_sheet } }
      } ELSE { $receipt.bindings };
      IF $newClose { UPDATE $bound.id SET settlement_pending = true; };
      USE DB _system;
      IF $newClose {
        UPSERT $id SET workspace = $workspace, database = $database, meeting = $meeting,
          room = $room, closed_by = $actor, closed_at = $at, grace_cutoff = $authority.cutoff, bindings = $bindings,
          next_check_at = time::now();
      };
      COMMIT;`, { ...this.scope(database, meeting), room, actor, automatic, legacyAt });
    const receipt = await this.lookup(database, meeting);
    if (!receipt?.closed_at || receipt.room !== room) throw unavailable();
    return receipt;
  }

  async due(): Promise<SettlementReceipt[]> {
    const result = await this.query(`SELECT * FROM roster_meeting_settlement WHERE completed_at = NONE AND next_check_at <= time::now()
      AND (start_token != NONE OR started_at != NONE OR closed_at != NONE OR (last_failure = 'start' AND last_alert_at = NONE))
      AND workspace.status = 'active' AND workspace.db_name = database
      ORDER BY next_check_at LIMIT 50;`, {});
    return last<SettlementReceipt[]>(result) ?? [];
  }
  async attention(receipt: SettlementReceipt): Promise<{ automatic: boolean; pendingStart: boolean; closed: boolean }> {
    const result = await this.query(`BEGIN;
      ${selectTarget}
      RETURN { automatic: (${naturalGrace}) AND time::now() >= $authority.cutoff + 24h,
        pendingStart: ($receipt.start_token != NONE AND $receipt.start_reserved_at + 2m < time::now())
          OR ($receipt.last_failure = 'start' AND $receipt.last_alert_at = NONE), closed: $receipt.closed_at != NONE };
      COMMIT;`, this.scope(receipt.database, receipt.meeting));
    if (!Array.isArray(result)) throw unavailable();
    const value = result.find(x => x && typeof x === "object" && "automatic" in x);
    if (!value) throw unavailable();
    return value as { automatic: boolean; pendingStart: boolean; closed: boolean };
  }
  async recordFailure(receipt: SettlementReceipt, stage: "start" | "close") {
    await this.query(`UPDATE $id SET last_failure = $stage WHERE completed_at = NONE;`, { ...this.scope(receipt.database, receipt.meeting), stage });
  }
  async alertDue(receipt: SettlementReceipt, stage: "start" | "close"): Promise<boolean> {
    const r = await this.query(`SELECT VALUE last_alert_at = NONE OR last_alert_stage != $stage OR last_alert_at + 15m < time::now() FROM ONLY $id;`,
      { ...this.scope(receipt.database, receipt.meeting), stage });
    return last<boolean>(r) === true;
  }
  async markAlerted(receipt: SettlementReceipt, stage: "start" | "close") {
    await this.query(`UPDATE $id SET last_alert_at = time::now(), last_alert_stage = $stage;`, { ...this.scope(receipt.database, receipt.meeting), stage });
  }
  async defer(receipt: SettlementReceipt) {
    await this.query(`UPDATE $id SET next_check_at = time::now() + 30s WHERE completed_at = NONE;`,
      this.scope(receipt.database, receipt.meeting));
  }
  async claim(receipt: SettlementReceipt): Promise<string | undefined> {
    const lease = randomUUID();
    const result = await this.query(`UPDATE $id SET lease_token = $lease, lease_until = time::now() + 5m,
      attempts += 1 WHERE closed_at != NONE AND completed_at = NONE AND (lease_until = NONE OR lease_until <= time::now()) RETURN id;`,
      { ...this.scope(receipt.database, receipt.meeting), lease });
    return last<unknown[]>(result)?.length === 1 ? lease : undefined;
  }
  async renew(receipt: SettlementReceipt, lease: string) {
    const result = await this.query(`UPDATE $id SET lease_until = time::now() + 5m WHERE lease_token = $lease AND completed_at = NONE RETURN id;`,
      { ...this.scope(receipt.database, receipt.meeting), lease });
    if (last<unknown[]>(result)?.length !== 1) throw conflict();
  }
  async fail(receipt: SettlementReceipt, lease: string) {
    await this.query(`UPDATE $id SET lease_token = NONE, lease_until = NONE, last_failure = 'settlement', next_check_at = time::now() + 30s
      WHERE lease_token = $lease AND completed_at = NONE;`, { ...this.scope(receipt.database, receipt.meeting), lease });
  }
  async complete(receipt: SettlementReceipt, lease: string, proof: boolean) {
    await this.query(`BEGIN;
      ${selectTarget}
      IF $receipt.lease_token != $lease OR $receipt.completed_at != NONE { THROW 'settlement-conflict'; };
      USE DB $database;
      LET $bound = SELECT id, status, room_id, archived_at, attendance_sheet, vote_sheet FROM ONLY type::record($meeting);
      IF $bound.status != 'closed' OR $bound.room_id != $receipt.room
        OR ($receipt.bindings.attendance != NONE AND $receipt.bindings.vote != NONE AND ($bound.archived_at = NONE OR $receipt.archived_at = NONE)) OR !$proof {
        THROW 'settlement-conflict'; };
      UPDATE $bound.id SET settlement_pending = false;
      USE DB _system;
      UPDATE $id SET completed_at = time::now(), lease_token = NONE, lease_until = NONE, last_failure = NONE,
        next_check_at = d'9999-12-31T00:00:00Z';
      COMMIT;`, { ...this.scope(receipt.database, receipt.meeting), lease, proof });
  }
  async archive(receipt: SettlementReceipt, lease: string, body: Record<string, unknown>) {
    await this.query(`BEGIN;
      ${selectTarget}
      IF $receipt.closed_at = NONE OR $receipt.room != $room OR $receipt.completed_at != NONE
        OR $receipt.lease_token != $lease OR $receipt.lease_until <= time::now()
        OR !($authority.normal OR (${naturalGrace})) OR <record<roster_meeting>>$archiveBody.meeting != type::record($meeting) { THROW 'settlement-denied'; };
      USE DB $database;
      LET $bound = SELECT status, room_id FROM ONLY type::record($meeting) FOR UPDATE;
      IF $bound.status != 'closed' OR $bound.room_id != $room { THROW 'settlement-conflict'; };
      ${settlementArchiveSql}
      USE DB _system;
      UPDATE $id SET archived_at = time::now();
      COMMIT;`, { ...this.scope(receipt.database, receipt.meeting), room: receipt.room, lease, archiveBody: body });
  }
  async publishEvidence(receipt: SettlementReceipt, lease: string, projection: { meeting: string; root_sha256: Uint8Array; sealed_at: DateTime; retain_until: DateTime }) {
    const projectionId = new RecordId("meeting_evidence_archive", createHash("sha256").update(receipt.meeting).digest("hex"));
    await this.query(`BEGIN;
      ${selectTarget}
      IF $receipt.closed_at = NONE OR $receipt.room != $room OR $receipt.completed_at != NONE
        OR $receipt.lease_token != $lease OR $receipt.lease_until <= time::now()
        OR !($authority.normal OR (${naturalGrace})) OR $projection.meeting != $meeting
        OR $projection.sealed_at != time::floor($receipt.closed_at, 1ms) { THROW 'settlement-denied'; };
      USE DB $database;
      LET $bound = SELECT status, room_id FROM ONLY type::record($meeting);
      IF $bound.status != 'closed' OR $bound.room_id != $room { THROW 'settlement-conflict'; };
      LET $before = SELECT * FROM ONLY $projectionId FOR UPDATE;
      IF $before = NONE { CREATE $projectionId CONTENT $projection; }
      ELSE IF $before.meeting != $projection.meeting OR $before.root_sha256 != $projection.root_sha256
        OR $before.sealed_at != $projection.sealed_at OR $before.retain_until != $projection.retain_until { THROW 'settlement-conflict'; };
      USE DB _system;
      COMMIT;`, { ...this.scope(receipt.database, receipt.meeting), room: receipt.room, lease, projectionId, projection });
  }
  async recordPresence(database: string, meeting: string, room: string, event: {
    id: RecordId; pass: RecordId; kind: "joined" | "left" | "raised" | "allowed" | "withdrawn"; at: DateTime; connection?: string; actor?: string; generation: number;
  }) {
    await this.query(`BEGIN;
      ${selectTarget}
      IF $receipt.started_at = NONE OR $receipt.room != $room OR $receipt.completed_at != NONE
        OR !($authority.normal OR (${naturalGrace}))
        OR record::tb($event.id) != 'roster_meeting_event' OR record::tb($event.pass) != 'roster_meeting_pass'
        OR $event.kind NOTINSIDE ['joined','left','raised','allowed','withdrawn']
        OR (!$authority.normal AND $event.at > $authority.cutoff + 24h AND $receipt.closed_at = NONE) { THROW 'settlement-denied'; };
      USE DB $database;
      LET $bound = SELECT room_id FROM ONLY type::record($meeting);
      LET $pass = SELECT id, meeting, roster_row, lease_verified_at, lease_state, lease_generation FROM ONLY $event.pass;
      IF $bound.room_id != $room OR $pass.meeting != type::record($meeting)
        OR (!$authority.normal AND $event.kind = 'joined' AND ($pass.lease_verified_at = NONE
          OR $pass.lease_verified_at >= $authority.cutoff OR $pass.lease_generation != $event.generation)) { THROW 'settlement-denied'; };
      IF !record::exists($event.id) {
        CREATE $event.id SET meeting = $pass.meeting, subject = $pass.roster_row, pass = $pass.id,
          kind = $event.kind, at = $event.at, connection = $event.connection, actor = $event.actor;
      };
      USE DB _system;
      COMMIT;`, { ...this.scope(database, meeting), room, event });
  }
  /** Only pending, protected closures may write the existing meeting row. */
  async closeMeeting(receipt: SettlementReceipt, lease: string) {
    await this.query(`BEGIN;
      ${selectTarget}
      IF $receipt.closed_at = NONE OR $receipt.room != $room OR $receipt.completed_at != NONE
        OR $receipt.lease_token != $lease OR $receipt.lease_until <= time::now()
        OR !($authority.normal OR (${naturalGrace})) { THROW 'settlement-denied'; };
      USE DB $database;
      LET $meetingRow = SELECT id, room_id, status, ended_at FROM ONLY type::record($meeting) FOR UPDATE;
      IF $meetingRow.room_id != $room OR ($meetingRow.ended_at != NONE AND $meetingRow.ended_at != $receipt.closed_at) {
        THROW 'settlement-conflict';
      };
      UPDATE $meetingRow.id SET status = 'closed', ended_at = $receipt.closed_at, settlement_pending = true;
      USE DB _system;
      COMMIT;`, { ...this.scope(receipt.database, receipt.meeting), room: receipt.room, lease });
  }
}

export function settlementDate(receipt: SettlementReceipt) {
  const value = toIsoDateTimeString(receipt.closed_at);
  if (!value) throw unavailable();
  return value;
}
