-- 页面身份只保存在私有的单次席位记录中。关页不缩短对端看到的续租时间，
-- 避免把有明确意向的离开误报为网络失联。
DEFINE FIELD OVERWRITE page ON native_meeting_join_key TYPE option<string>;
DEFINE FIELD OVERWRITE cancelled ON native_meeting_join_key TYPE option<bool>;

DEFINE FUNCTION OVERWRITE fn::meeting_live($room: object) {
  LET $now = time::now();
  RETURN array::filter($room.members, |$m|
    $m.lease > $now AND ($m.closing_at ?? $m.lease) > $now
    AND fn::meeting_member_allowed($room, $m.member));
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::meeting_page_inner($actor: record<user>, $input: object) {
  LET $id = <string>$input.room;
  LET $join = <string>$input.join_id;
  LET $page = <string>$input.page;
  IF !fn::meeting_valid_hex($id) OR !fn::meeting_valid_hex($join)
    OR !fn::meeting_valid_hex($page) OR $input.action NOT IN ['bind','close','cancel','leave'] {
    THROW 'meeting:denied';
  };
  fn::meeting_rate($actor, 'page', 16, 10s);
  LET $room = fn::meeting_room_row($id);
  LET $now = time::now();
  IF $room = NONE OR $room.status != 'open' OR $room.expires_at <= $now
    OR !fn::meeting_member_allowed($room, $actor) { RETURN false; };
  LET $seat = array::find($room.members, |$m| $m.member = $actor AND $m.join_id = $join);
  IF $seat = NONE OR $seat.lease <= $now OR ($seat.closing_at ?? $seat.lease) <= $now {
    RETURN false;
  };
  LET $key = type::record('native_meeting_join_key', [$id, $join]);
  LET $owner = SELECT * FROM ONLY $key;
  IF $owner = NONE { RETURN false; };
  IF $input.action = 'bind' {
    IF $owner.page = $page { RETURN true; };
    IF ($owner.page ?? '') != $input.previous { RETURN false; };
    UPDATE $key SET page = $page, cancelled = false;
  } ELSE {
    IF $owner.page != $page OR $owner.cancelled = true { RETURN false; };
    IF $input.action = 'leave' {
      fn::meeting_room_inner($actor, 'leave', $id, $join);
      RETURN true;
    };
    IF $input.action = 'cancel' {
      -- 撤回先到时也封住该页面后来才到的关页消息。
      UPDATE $key SET cancelled = true;
    };
  };
  LET $closing = $input.action = 'close';
  IF $closing AND $seat.closing_at != NONE { RETURN true; };
  IF !$closing AND $seat.closing_at = NONE { RETURN true; };
  LET $until = IF $closing { array::min([$now + 4s, $seat.lease]); } ELSE { $seat.lease; };
  UPDATE type::record('native_meeting_presence', $actor) SET expires_at = $until
    WHERE room = $id AND join_id = $join;
  LET $members = array::map($room.members, |$m| IF $m.join_id = $join {
    {
      member: $m.member, join_id: $join, lease: $m.lease,
      recovery_epoch: $m.recovery_epoch, recovery_gap_until: $m.recovery_gap_until,
      closing_at: IF $closing { $until; } ELSE { NONE; },
    };
  } ELSE { $m; });
  UPDATE $room.id SET members = $members,
    next_check_at = array::min(array::map($members, |$m| $m.closing_at ?? $m.lease));
  RETURN true;
} PERMISSIONS NONE;

-- 与 069 同一鉴权与回执通道，其他操作沿用现有分发（含 125 的恢复代次）。
DEFINE EVENT OVERWRITE native_meeting_command_gate ON native_meeting_command
  WHEN $event = 'CREATE'
  THEN {
    LET $actor = fn::meeting_actor();
    IF $after.id != type::record('native_meeting_command', [$actor, $after.op])
    OR $after.receipt != NONE {
      THROW 'meeting:denied';
    };
    LET $response = IF $after.op = 'page' {
      fn::meeting_page_inner($actor, $after.input);
    } ELSE {
      fn::meeting_dispatch($actor, $after.op, $after.input);
    };
    UPDATE $after.id SET input = NONE, receipt = { value: $response };
  };
