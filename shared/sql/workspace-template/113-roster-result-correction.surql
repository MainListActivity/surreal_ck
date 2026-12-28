-- 归档后更正结果。每次更正新增一个版本，首次归档的依据为第 1 版；所有版本只增不改。
DEFINE TABLE IF NOT EXISTS roster_meeting_correction SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_correction TYPE record<roster_meeting>;
DEFINE FIELD IF NOT EXISTS version ON TABLE roster_meeting_correction TYPE int ASSERT $value >= 2;
DEFINE FIELD IF NOT EXISTS base_digest ON TABLE roster_meeting_correction TYPE string ASSERT string::matches($value, '^[a-f0-9]{64}$');
DEFINE FIELD IF NOT EXISTS digest ON TABLE roster_meeting_correction TYPE string ASSERT string::matches($value, '^[a-f0-9]{64}$');
DEFINE FIELD IF NOT EXISTS reason ON TABLE roster_meeting_correction TYPE string ASSERT string::len(string::trim($value)) INSIDE 1..=2000;
-- 更正明细与更正前后结果的 JSON。套用到首次归档的依据即得到该版本。
DEFINE FIELD IF NOT EXISTS outcome ON TABLE roster_meeting_correction TYPE string;
DEFINE FIELD IF NOT EXISTS corrected_by ON TABLE roster_meeting_correction TYPE string ASSERT string::len($value) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS corrected_by_name ON TABLE roster_meeting_correction TYPE string;
DEFINE FIELD IF NOT EXISTS corrected_at ON TABLE roster_meeting_correction TYPE datetime;
DEFINE INDEX IF NOT EXISTS roster_meeting_correction_version ON TABLE roster_meeting_correction FIELDS meeting, version UNIQUE;
DEFINE EVENT OVERWRITE roster_meeting_correction_immutable ON TABLE roster_meeting_correction
  WHEN $event INSIDE ["UPDATE", "DELETE"] THEN { THROW "roster correction: append only"; };
DEFINE EVENT OVERWRITE roster_meeting_tally_immutable ON TABLE roster_meeting_tally
  WHEN $event INSIDE ["UPDATE", "DELETE"] THEN { THROW "roster archive tally: append only"; };
DEFINE EVENT OVERWRITE roster_meeting_tally_part_immutable ON TABLE roster_meeting_tally_part
  WHEN $event INSIDE ["UPDATE", "DELETE"] THEN { THROW "roster archive tally: append only"; };

-- 参会人回执只需要更正时间，更正人和原因不进入会议记录。
DEFINE FIELD IF NOT EXISTS corrected_at ON TABLE roster_meeting TYPE option<datetime>;

DEFINE API OVERWRITE '/internal/roster-meeting/corrections'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $meeting = <record<roster_meeting>>$request.body.meeting;
    RETURN { status: 200, body: (SELECT version, base_digest, digest, reason, outcome, corrected_by, corrected_by_name, corrected_at
      FROM roster_meeting_correction WHERE meeting = $meeting ORDER BY version) };
  } SECURITY DEFINER;

-- 读取首次归档的计票依据和之后的更正。旧归档没有依据，返回表决统计行供核对完整性。
DEFINE API OVERWRITE '/internal/roster-meeting/archived-tally'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $meeting = SELECT id, vote_sheet FROM ONLY <record<roster_meeting>>$request.body.meeting;
    IF $meeting = NONE { RETURN { status: 404 }; };
    LET $kept = SELECT digest FROM ONLY type::record('roster_meeting_tally', record::id($meeting.id));
    IF $kept != NONE {
      RETURN { status: 200, body: { digest: $kept.digest,
        parts: (SELECT position, content FROM roster_meeting_tally_part WHERE meeting = $meeting.id ORDER BY position).content,
        corrections: (SELECT version, digest, outcome, corrected_at FROM roster_meeting_correction WHERE meeting = $meeting.id ORDER BY version) } };
    };
    LET $table = (SELECT VALUE table_name FROM ONLY $meeting.vote_sheet) ?? '';
    IF !string::matches($table, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$') { RETURN { status: 200, body: { rows: [] } }; };
    LET $meeting_id = <string>$meeting.id;
    RETURN { status: 200, body: {
      rows: (SELECT poll_id, option, legal_result FROM type::table($table)
        WHERE meeting_id IN [$meeting_id, string::replace(string::replace($meeting_id, '⟨', ''), '⟩', '')])
    } };
  } SECURITY DEFINER;

DEFINE API OVERWRITE '/internal/roster-meeting/archive'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $body = $request.body;
    LET $meeting = SELECT * FROM ONLY <record<roster_meeting>>$body.meeting;
    IF $meeting = NONE OR $meeting.attendance_sheet = NONE OR $meeting.vote_sheet = NONE
      OR $meeting.attendance_sheet != $body.attendance.id OR $meeting.vote_sheet != $body.vote.id {
      RETURN { status: 409 };
    };
    IF ($meeting.ballot_sheet = NONE AND $body.ballot != NONE)
      OR ($meeting.ballot_sheet != NONE AND ($body.ballot = NONE OR $meeting.ballot_sheet != $body.ballot.id)) {
      RETURN { status: 409 };
    };
    LET $roster = SELECT workbook, table_name FROM ONLY $meeting.roster_sheet WHERE workbook.id != NONE;
    LET $attendance = SELECT workbook, table_name FROM ONLY $meeting.attendance_sheet;
    LET $vote = SELECT workbook, table_name FROM ONLY $meeting.vote_sheet;
    IF $roster = NONE OR $attendance = NONE OR $vote = NONE
      OR $roster.workbook != $attendance.workbook OR $roster.workbook != $vote.workbook
      OR $roster.table_name IN [$attendance.table_name, $vote.table_name] OR $attendance.table_name = $vote.table_name
      OR !string::matches($attendance.table_name, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$') OR !string::matches($vote.table_name, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$')
      OR $attendance.table_name != $body.attendance.table OR $vote.table_name != $body.vote.table {
      RETURN { status: 409 };
    };
    LET $ballot = IF $meeting.ballot_sheet != NONE {
      (SELECT workbook, table_name FROM ONLY $meeting.ballot_sheet)
    } ELSE { NONE };
    IF $meeting.ballot_sheet != NONE {
      IF $ballot = NONE OR $ballot.workbook != $roster.workbook
        OR $ballot.table_name IN [$roster.table_name, $attendance.table_name, $vote.table_name]
        OR !string::matches($ballot.table_name, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$')
        OR $ballot.table_name != $body.ballot.table {
        RETURN { status: 409 };
      };
    };
    LET $meeting_id = <string>$meeting.id;
    LET $entries = <array<object>>($body.entries ?? []);
    LET $ballot_entries = <array<object>>($body.ballots ?? []);
    IF array::len($ballot_entries) > 0 AND $ballot = NONE {
      RETURN { status: 409 };
    };
    LET $allowed_tables = IF $ballot != NONE {
      [$attendance.table_name, $vote.table_name, $ballot.table_name]
    } ELSE {
      [$attendance.table_name, $vote.table_name]
    };
    FOR $entry IN $entries {
      LET $id = <record>$entry.id;
      IF record::tb($id) NOT IN $allowed_tables
        OR !string::matches(<string>record::id($id), '^meeting_[a-f0-9]{64}$') {
        RETURN { status: 409 };
      };
      LET $current = SELECT id, meeting_id FROM ONLY $id;
      IF $current != NONE AND $current.meeting_id != $meeting_id { RETURN { status: 409 }; };
    };
    FOR $entry IN $ballot_entries {
      LET $id = <record>$entry.id;
      IF $ballot = NONE OR record::tb($id) != $ballot.table_name
        OR !string::matches(<string>record::id($id), '^meeting_[a-f0-9]{64}$') {
        RETURN { status: 409 };
      };
      LET $current = SELECT id, meeting_id FROM ONLY $id;
      IF $current != NONE AND $current.meeting_id != $meeting_id { RETURN { status: 409 }; };
    };
    IF $body.mode = 'existing' {
      LET $all_ids = array::concat($entries.map(|$entry| $entry.id), $ballot_entries.map(|$entry| $entry.id));
      RETURN { status: 200, body: (SELECT VALUE id FROM $all_ids WHERE meeting_id = $meeting_id) };
    };
    IF $body.mode != 'write' { RETURN { status: 400 }; };
    LET $tally_id = type::record('roster_meeting_tally', record::id($meeting.id));
    LET $kept = SELECT digest FROM ONLY $tally_id;
    -- 已归档会议的结果固定。旧版后端或并发请求算出的另一份结果不能覆盖它。
    IF ($kept != NONE AND ($body.tally = NONE OR $kept.digest != $body.tally.digest))
      OR ($body.tally != NONE AND $meeting.status != 'closed') { RETURN { status: 409 }; };
    LET $latest = (SELECT version, digest FROM roster_meeting_correction WHERE meeting = $meeting.id ORDER BY version DESC LIMIT 1)[0];
    LET $correction = $body.correction;
    IF $correction = NONE {
      -- 更正后重新生成须沿用最新版本。不认识更正的旧版后端在此被拒绝。
      IF ($body.version ?? 1) != ($latest.version ?? 1) { RETURN { status: 409 }; };
    } ELSE {
      IF $kept = NONE OR $meeting.archived_at = NONE OR $meeting.settlement_pending = true { RETURN { status: 409 }; };
      IF $correction.version != ($latest.version ?? 1) + 1 OR $correction.base_digest != ($latest.digest ?? $kept.digest) {
        RETURN { status: 409, body: { code: 'roster-correction-stale' } };
      };
    };
    IF !fn::workspace_writes_allowed() { RETURN { status: 409, body: { code: 'workspace-read-only' } }; };
    FOR $entry IN $entries {
      LET $id = <record>$entry.id;
      LET $row = <object>$entry.values;
      IF record::tb($id) = $attendance.table_name {
        UPSERT $id MERGE {
          meeting_id: $meeting_id, subject_id: $row.subject_id, name: $row.name,
          attended: $row.attended, duration_ms: $row.duration_ms, segments: $row.segments, timeline: $row.timeline
        };
      } ELSE IF record::tb($id) = $vote.table_name {
        UPSERT $id MERGE {
          meeting_id: $meeting_id, poll_id: $row.poll_id, title: $row.title, version: $row.version,
          option: $row.option, label: $row.label, count: $row.count, weight: $row.weight, ballots: $row.ballots, legal_result: $row.legal_result
        };
      } ELSE IF $ballot != NONE AND record::tb($id) = $ballot.table_name {
        UPSERT $id MERGE {
          meeting_id: $meeting_id, poll_id: $row.poll_id, poll_title: $row.poll_title,
          attendee_name: $row.attendee_name, identity_hint: $row.identity_hint,
          option_label: $row.option_label, weight: $row.weight,
          voted_at: $row.voted_at, is_final: $row.is_final
        };
      };
    };
    FOR $entry IN $ballot_entries {
      LET $id = <record>$entry.id;
      LET $row = <object>$entry.values;
      UPSERT $id MERGE {
        meeting_id: $meeting_id, poll_id: $row.poll_id, poll_title: $row.poll_title,
        attendee_name: $row.attendee_name, identity_hint: $row.identity_hint,
        option_label: $row.option_label, weight: $row.weight,
        voted_at: $row.voted_at, is_final: $row.is_final
      };
    };
    IF $kept = NONE AND $body.tally != NONE {
      CREATE $tally_id SET meeting = $meeting.id, digest = $body.tally.digest RETURN NONE;
      FOR $part IN <array<object>>$body.tally.parts {
        CREATE type::record('roster_meeting_tally_part', [record::id($meeting.id), $part.position])
          SET meeting = $meeting.id, position = $part.position, content = $part.content RETURN NONE;
      };
    };
    IF $correction != NONE {
      CREATE type::record('roster_meeting_correction', [record::id($meeting.id), $correction.version])
        SET meeting = $meeting.id, version = $correction.version, base_digest = $correction.base_digest, digest = $correction.digest,
          reason = $correction.reason, outcome = $correction.outcome, corrected_by = $correction.corrected_by,
          corrected_by_name = $correction.corrected_by_name, corrected_at = $correction.corrected_at RETURN NONE;
      UPDATE $meeting.id SET corrected_at = $correction.corrected_at RETURN NONE;
    };
    UPDATE $meeting.id SET archived_at = time::now(), roster_snapshot = roster_snapshot ?? $body.subjects;
    RETURN { status: 200 };
  } SECURITY DEFINER;
