-- 沿用案件进度的成员权限，按正式会议的有效开放状态聚合。
DEFINE API OVERWRITE '/internal/creditor-case-meetings'
  FOR post PERMISSIONS WHERE session::ac() INSIDE ["admin", "participant"]
    AND fn::current_user().kind = "human" AND fn::current_user().disabled_at = NONE
  THEN {
    LET $now = time::now();
    LET $counts = SELECT status = "open" AND (ends_at = NONE OR ends_at > $now) AS is_open, count() AS total
      FROM roster_meeting GROUP BY is_open;
    RETURN { status: 200, body: {
      total: math::sum($counts.total),
      open: ($counts.filter(|$group| $group.is_open))[0].total ?? 0,
      latest: (SELECT title, scheduled_at, id FROM roster_meeting
        WHERE status = "open" AND (ends_at = NONE OR ends_at > $now)
        ORDER BY scheduled_at DESC, id DESC LIMIT 1)[0]
    } };
  } SECURITY DEFINER;
