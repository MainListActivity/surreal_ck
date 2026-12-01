-- PR 1：名册会议三表多维归档、决议公告分类与参会人书面发言/现场提问通道。

-- 1. 债权人公告分类扩展支持 "resolution"（会议决议公告）。
DEFINE FIELD OVERWRITE category ON TABLE creditor_announcement TYPE string
  ASSERT $value INSIDE ["acceptance", "meeting", "correction", "general", "resolution"];

-- 2. 名册会议新增逐票明细归档表绑定字段（沿用 074 对网关更新的限制）。
DEFINE FIELD IF NOT EXISTS ballot_sheet ON TABLE roster_meeting TYPE option<record<sheet>>
  PERMISSIONS FOR select, create FULL FOR update NONE;

-- 3. 扩展 /internal/roster-meeting/sheets 投影范围以包含 ballot_sheet。
DEFINE API OVERWRITE '/internal/roster-meeting/sheets'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $meeting = SELECT * FROM ONLY <record<roster_meeting>>$request.body.meeting;
    RETURN { status: 200, body: (
      SELECT id, workbook, table_name, column_defs FROM sheet
      WHERE id INSIDE [$meeting.roster_sheet, $meeting.attendance_sheet, $meeting.vote_sheet, $meeting.ballot_sheet]
        AND workbook.id != NONE
    ) };
  } SECURITY DEFINER;

-- 4. 扩展 /internal/roster-meeting/archive：支持可选 ballot_sheet 与 ballots 幂等写入，保留无 ballot_sheet 时的向后兼容。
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
      OR !string::matches($attendance.table_name, '^ent_[a-z0-9_]{1,59}$') OR !string::matches($vote.table_name, '^ent_[a-z0-9_]{1,59}$')
      OR $attendance.table_name != $body.attendance.table OR $vote.table_name != $body.vote.table {
      RETURN { status: 409 };
    };
    LET $ballot = IF $meeting.ballot_sheet != NONE {
      (SELECT workbook, table_name FROM ONLY $meeting.ballot_sheet)
    } ELSE { NONE };
    IF $meeting.ballot_sheet != NONE {
      IF $ballot = NONE OR $ballot.workbook != $roster.workbook
        OR $ballot.table_name IN [$roster.table_name, $attendance.table_name, $vote.table_name]
        OR !string::matches($ballot.table_name, '^ent_[a-z0-9_]{1,59}$')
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
          option: $row.option, label: $row.label, count: $row.count, weight: $row.weight, ballots: $row.ballots
        };
      } ELSE IF $ballot != NONE AND record::tb($id) = $ballot.table_name {
        UPSERT $id MERGE {
          meeting_id: $meeting_id, meeting_title: $row.meeting_title, poll_id: $row.poll_id, poll_title: $row.poll_title,
          pass_id: $row.pass_id, attendee_name: $row.attendee_name, identity_hint: $row.identity_hint,
          option_key: $row.option_key, option_label: $row.option_label, weight: $row.weight,
          voted_at: $row.voted_at, is_final: $row.is_final
        };
      };
    };
    FOR $entry IN $ballot_entries {
      LET $id = <record>$entry.id;
      LET $row = <object>$entry.values;
      UPSERT $id MERGE {
        meeting_id: $meeting_id, meeting_title: $row.meeting_title, poll_id: $row.poll_id, poll_title: $row.poll_title,
        pass_id: $row.pass_id, attendee_name: $row.attendee_name, identity_hint: $row.identity_hint,
        option_key: $row.option_key, option_label: $row.option_label, weight: $row.weight,
        voted_at: $row.voted_at, is_final: $row.is_final
      };
    };
    UPDATE $meeting.id SET archived_at = time::now(), roster_snapshot = roster_snapshot ?? $body.subjects;
    RETURN { status: 200 };
  } SECURITY DEFINER;

-- 5. 参会者「书面发言 / 现场提问」只追加表及网关/主持人权限。
DEFINE TABLE IF NOT EXISTS roster_meeting_statement SCHEMAFULL
  PERMISSIONS
    FOR select, create WHERE fn::is_roster_meeting_gateway()
    FOR update, delete NONE;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_statement TYPE record<roster_meeting> READONLY;
DEFINE FIELD IF NOT EXISTS pass ON TABLE roster_meeting_statement TYPE record<roster_meeting_pass> READONLY;
DEFINE FIELD IF NOT EXISTS attendee_name ON TABLE roster_meeting_statement TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=200;
DEFINE FIELD IF NOT EXISTS identity_hint ON TABLE roster_meeting_statement TYPE string READONLY
  ASSERT string::len($value) <= 64;
DEFINE FIELD IF NOT EXISTS kind ON TABLE roster_meeting_statement TYPE string READONLY
  ASSERT $value INSIDE ["question", "statement"];
DEFINE FIELD IF NOT EXISTS content ON TABLE roster_meeting_statement TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=2000;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE roster_meeting_statement TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX IF NOT EXISTS roster_meeting_statement_meeting ON TABLE roster_meeting_statement COLUMNS meeting, created_at;
DEFINE EVENT IF NOT EXISTS roster_meeting_statement_immutable ON TABLE roster_meeting_statement
  WHEN $event INSIDE ["UPDATE", "DELETE"] THEN { THROW "roster meeting statement: append only"; };
