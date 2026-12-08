-- 闭会回执使用归档时的计票结果。此网关只返回本人匹配议题、选项及版本的计票标记。
DEFINE API OVERWRITE '/internal/roster-meeting/receipt-tally'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $body = $request.body;
    LET $meeting = SELECT id, vote_sheet, roster_sheet FROM ONLY <record<roster_meeting>>$body.meeting
      WHERE status = 'closed' AND archived_at != NONE;
    IF $meeting = NONE OR $meeting.vote_sheet = NONE {
      RETURN { status: 200, body: [] };
    };
    LET $archive = SELECT table_name, workbook FROM ONLY $meeting.vote_sheet;
    LET $roster = SELECT table_name, workbook FROM ONLY $meeting.roster_sheet;
    IF $archive = NONE OR $roster = NONE OR $archive.workbook != $roster.workbook
      OR $archive.table_name = $roster.table_name
      OR !string::matches($archive.table_name, '^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$') {
      RETURN { status: 200, body: [] };
    };
    LET $entries = <array<object>>$body.ballots;
    IF array::len($entries) > 50 { RETURN { status: 400 }; };
    LET $subject = <record>$body.subject;
    LET $meeting_id = <string>$meeting.id;
    LET $tallies = $entries.map(|$entry| {
      IF !string::matches($entry.archiveKey, '^meeting_[a-f0-9]{64}$') { RETURN NONE; };
      LET $ballot = SELECT choice, revision, poll FROM ONLY <record<roster_meeting_ballot>>$entry.id
        WHERE meeting = $meeting.id AND subject = $subject;
      IF $ballot = NONE OR $ballot.poll != <record<roster_meeting_poll>>$entry.poll { RETURN NONE; };
      LET $row = SELECT ballots FROM ONLY type::record($archive.table_name, $entry.archiveKey)
        WHERE meeting_id = $meeting_id AND poll_id = $entry.poll AND option = $ballot.choice AND version = $ballot.poll.version;
      IF $row = NONE OR $row.ballots = NONE { RETURN NONE; };
      LET $stored = <array<object>>encoding::json::decode($row.ballots);
      LET $personal = $stored.filter(|$record| $record.subject = $body.subject)[0];
      LET $final = array::last($personal.revisions ?? []);
      IF $final = NONE OR $final.revision != $ballot.revision OR $final.option != $ballot.choice { RETURN NONE; };
      LET $counted = IF type::is_bool($personal.votingStatus.counted) {
        $personal.votingStatus.counted
      } ELSE IF type::is_object($personal.reorgGroups) {
        array::len(object::values($personal.reorgGroups).filter(|$amount| type::is_number($amount) AND $amount > 0)) > 0
      } ELSE {
        NONE
      };
      IF $counted = NONE { RETURN NONE; };
      RETURN { id: $entry.id, counted: $counted };
    });
    RETURN { status: 200, body: $tallies.filter(|$item| $item != NONE) };
  } SECURITY DEFINER;
