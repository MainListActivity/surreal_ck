// Fixed archive projection for the authorized settlement transaction. The
// historical ordinary gateway remains governed by workspace_write_state.
// This branch rechecks the concrete sheet and table bindings captured at start.
export const settlementArchiveSql = `
    LET $body = $archiveBody;
    LET $meeting = SELECT * FROM ONLY <record<roster_meeting>>$body.meeting;
    IF $meeting = NONE OR $meeting.attendance_sheet = NONE OR $meeting.vote_sheet = NONE
      OR $meeting.attendance_sheet != $body.attendance.id OR $meeting.vote_sheet != $body.vote.id {
      THROW 'settlement-conflict:archive-binding-1';
    };
    IF ($meeting.ballot_sheet = NONE AND $body.ballot != NONE)
      OR ($meeting.ballot_sheet != NONE AND ($body.ballot = NONE OR $meeting.ballot_sheet != $body.ballot.id)) {
      THROW 'settlement-conflict:archive-binding-2';
    };
    LET $roster = SELECT workbook, table_name FROM ONLY $meeting.roster_sheet WHERE workbook.id != NONE;
    LET $attendance = SELECT workbook, table_name FROM ONLY $meeting.attendance_sheet;
    LET $vote = SELECT workbook, table_name FROM ONLY $meeting.vote_sheet;
    IF $roster = NONE OR $attendance = NONE OR $vote = NONE
      OR $roster.workbook != $attendance.workbook OR $roster.workbook != $vote.workbook
      OR $roster.table_name IN [$attendance.table_name, $vote.table_name] OR $attendance.table_name = $vote.table_name
      OR !string::matches($attendance.table_name, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$') OR !string::matches($vote.table_name, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$')
      OR $attendance.table_name != $body.attendance.table OR $vote.table_name != $body.vote.table {
      THROW 'settlement-conflict:archive-binding-3';
    };
    LET $ballot = IF $meeting.ballot_sheet != NONE {
      (SELECT workbook, table_name FROM ONLY $meeting.ballot_sheet)
    } ELSE { NONE };
    IF $meeting.ballot_sheet != NONE {
      IF $ballot = NONE OR $ballot.workbook != $roster.workbook
        OR $ballot.table_name IN [$roster.table_name, $attendance.table_name, $vote.table_name]
        OR !string::matches($ballot.table_name, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$')
        OR $ballot.table_name != $body.ballot.table {
        THROW 'settlement-conflict:archive-binding-4';
      };
    };
    IF $receipt.bindings = NONE OR $receipt.bindings.roster.id != <string>$meeting.roster_sheet
      OR $receipt.bindings.roster.table != $roster.table_name
      OR $receipt.bindings.attendance.id != <string>$meeting.attendance_sheet OR $receipt.bindings.attendance.table != $attendance.table_name
      OR $receipt.bindings.vote.id != <string>$meeting.vote_sheet OR $receipt.bindings.vote.table != $vote.table_name
      OR ($ballot != NONE AND ($receipt.bindings.ballot = NONE OR $receipt.bindings.ballot.id != <string>$meeting.ballot_sheet OR $receipt.bindings.ballot.table != $ballot.table_name))
      OR ($ballot = NONE AND $receipt.bindings.ballot != NONE) { THROW 'settlement-conflict:archive-binding-5'; };
    LET $meeting_id = <string>$meeting.id;
    LET $entries = <array<object>>($body.entries ?? []);
    LET $ballot_entries = <array<object>>($body.ballots ?? []);
    IF array::len($ballot_entries) > 0 AND $ballot = NONE {
      THROW 'settlement-conflict:archive-binding-6';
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
        THROW 'settlement-conflict:archive-binding-7';
      };
      LET $current = SELECT id, meeting_id FROM ONLY $id;
      IF $current != NONE AND $current.meeting_id != $meeting_id { THROW 'settlement-conflict:archive-binding-8'; };
    };
    FOR $entry IN $ballot_entries {
      LET $id = <record>$entry.id;
      IF $ballot = NONE OR record::tb($id) != $ballot.table_name
        OR !string::matches(<string>record::id($id), '^meeting_[a-f0-9]{64}$') {
        THROW 'settlement-conflict:archive-binding-9';
      };
      LET $current = SELECT id, meeting_id FROM ONLY $id;
      IF $current != NONE AND $current.meeting_id != $meeting_id { THROW 'settlement-conflict:archive-binding-10'; };
    };
    IF $body.mode != 'write' { THROW 'settlement-conflict:archive-mode'; };
    LET $tally_id = type::record('roster_meeting_tally', record::id($meeting.id));
    LET $kept = SELECT digest FROM ONLY $tally_id;
    IF $kept != NONE AND ($body.tally = NONE OR $kept.digest != $body.tally.digest) { THROW 'settlement-conflict:archive-tally'; };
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
    UPDATE $meeting.id SET archived_at = time::now(), roster_snapshot = roster_snapshot ?? $body.subjects;
`;
