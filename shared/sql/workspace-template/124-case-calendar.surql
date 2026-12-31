-- 旧主档不回填。时区与公告确认在主档事务内一并核对。
DEFINE FIELD IF NOT EXISTS zone_confirmation ON bankruptcy_case TYPE option<object> FLEXIBLE;
DEFINE TABLE IF NOT EXISTS case_calendar_log SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS actor ON case_calendar_log TYPE option<record<user>>;
DEFINE FIELD IF NOT EXISTS changed_at ON case_calendar_log TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS previous ON case_calendar_log TYPE option<string>;
DEFINE FIELD IF NOT EXISTS zone ON case_calendar_log TYPE string;
DEFINE FIELD IF NOT EXISTS notices ON case_calendar_log TYPE array<object> FLEXIBLE;

DEFINE EVENT IF NOT EXISTS case_calendar_change ON TABLE bankruptcy_case
WHEN $event = 'CREATE' OR ($event = 'UPDATE' AND $before.paper_zone != $after.paper_zone)
THEN {
  LET $actor = fn::current_user();
  IF $after.paper_zone = NONE {
    IF $event = 'UPDATE' OR $actor != NONE { THROW "case-zone-required"; };
  } ELSE {
    LET $notices = (SELECT <string>id AS notice, filing_deadline AS deadline FROM creditor_announcement
      WHERE status = 'published' AND filing_deadline != NONE ORDER BY notice);
    LET $old = $before.paper_zone ?? 'Asia/Shanghai';
    LET $ack = $after.zone_confirmation;
    IF $old != $after.paper_zone AND array::len($notices) > 0 {
      IF $ack = NONE OR $ack.previous != $old OR $ack.zone != $after.paper_zone
        OR $ack.notices != $notices
        OR $ack = $before.zone_confirmation { THROW "case-zone-confirmation-required"; };
    };
    CREATE case_calendar_log SET actor = $actor, previous = $before.paper_zone, zone = $after.paper_zone,
      notices = $notices;
  };
};
