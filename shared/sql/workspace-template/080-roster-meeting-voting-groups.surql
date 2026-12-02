-- 计票设置由工作区管理员保存。会议网关只读，自动归档时复用同一套设置。
DEFINE FIELD IF NOT EXISTS voting_settings ON TABLE roster_meeting TYPE option<object> FLEXIBLE
  PERMISSIONS
    FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { fn::is_roster_meeting_gateway() } ELSE {
      fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
    })
    FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
      fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
    });

-- 归档只读取绑定名册的表决份额、案件程序类型和已公示职工债权合计。
DEFINE API OVERWRITE '/internal/roster-meeting/voting-basis'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $meeting = SELECT * FROM ONLY <record<roster_meeting>>$request.body.meeting;
    IF $meeting = NONE { RETURN { status: 404 }; };
    LET $sheet = SELECT table_name, column_defs FROM ONLY $meeting.roster_sheet WHERE workbook.id != NONE;
    IF $sheet = NONE OR !string::matches($sheet.table_name, '^[a-z][a-z0-9_]{0,62}$') { RETURN { status: 404 }; };
    LET $standard_weight = ($sheet.column_defs ?? []).filter(|$column|
      $column.key = 'voting_weight' AND $column.field_type IN ['number', 'decimal']);
    LET $weight = $meeting.vote_weight_key ?? $standard_weight[0].key;
    LET $procedure_type = bankruptcy_case:current.procedure_type;
    LET $threshold = $meeting.voting_settings.threshold ?? $procedure_type;
    RETURN {
      status: 200,
      body: {
        procedureType: $procedure_type,
        votingSettings: $meeting.voting_settings,
        hasWeightField: $weight != NONE,
        employeeTotalAmount: IF $threshold IN ['reorganization', 'reorganization_grouped'] {
          (SELECT VALUE math::sum(total_amount) FROM employee_claim WHERE publicity_status != 'draft' GROUP ALL)[0]
        },
        rows: (SELECT id, IF $weight != NONE { $this[$weight] } AS voting_weight, reorg_group_summary
          FROM type::table($sheet.table_name) ORDER BY id LIMIT 10001)
      }
    };
  } SECURITY DEFINER;

-- 保留 078 的三张归档表校验及事务写入，为赞成选项附上法定计票结果。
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
    UPDATE $meeting.id SET archived_at = time::now(), roster_snapshot = roster_snapshot ?? $body.subjects;
    RETURN { status: 200 };
  } SECURITY DEFINER;
