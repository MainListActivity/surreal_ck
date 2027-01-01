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

-- 统一关页、接管、续租、进出和清扫的检查期限。
DEFINE FUNCTION OVERWRITE fn::meeting_next_check($members: array) {
  RETURN array::min(array::map($members, |$m| $m.closing_at ?? $m.lease));
} PERMISSIONS NONE;

-- 沿用 069 的保存逻辑，仅调整下次检查时间。
DEFINE FUNCTION OVERWRITE fn::meeting_save_members($room: object, $members: array, $bump: bool) {
  LET $next = fn::meeting_next_check($members);
  RETURN UPDATE ONLY $room.id SET
    members = $members,
    next_check_at = IF array::len($members) > 0 {
      $next;
    } ELSE {
      NONE;
    },
    status = IF array::len($members) > 0 {
      'open';
    } ELSE {
      'ended';
    },
    version += IF $bump {
      1;
    } ELSE {
      0;
    };
} PERMISSIONS NONE;

-- 沿用 125 的恢复代次、授权及返回结构，增加关闭期限判断和续租保护。
DEFINE FUNCTION OVERWRITE fn::meeting_room_inner_with_recovery(
  $actor: record<user>,
  $op: string,
  $id: string,
  $join_id: string,
  $include_recovery: bool,
  $recovery_from_epoch: option<int>,
) {
  IF !fn::meeting_valid_hex($id) OR !fn::meeting_valid_hex($join_id) {
    THROW 'meeting:not_found';
  };
  LET $room = fn::meeting_room_row($id);
  IF $room = NONE OR !fn::meeting_member_allowed($room, $actor) {
    THROW 'meeting:not_found';
  };
  LET $stored = array::find(
    $room.members,
    |$m| $m.member = $actor
    AND $m.join_id = $join_id
  );
  IF $op = 'leave'
  AND $stored = NONE {
    RETURN NONE;
  };
  IF $stored = NONE {
    THROW 'meeting:not_found';
  };
  IF $op = 'end'
  AND $room.host != $actor {
    THROW 'meeting:denied';
  };
  IF $room.status = 'ended' {
    IF $op = 'end'
    OR $op = 'leave' {
      RETURN NONE;
    };
    IF $op = 'snapshot' {
      RETURN fn::meeting_room_view($room, $join_id, []);
    };
    THROW 'meeting:expired';
  };
  IF $room.expires_at <= time::now()
  OR $stored.lease <= time::now()
  OR ($stored.closing_at != NONE AND $stored.closing_at <= time::now()) {
    IF $op = 'leave' {
      RETURN NONE;
    };
    THROW 'meeting:expired';
  };
  LET $active = fn::meeting_live($room);
  LET $pruned = array::len($active) != array::len($room.members);
  IF $op = 'snapshot' {
    LET $saved = IF $pruned {
      fn::meeting_save_members($room, $active, true);
    } ELSE {
      $room;
    };
    RETURN fn::meeting_room_view($saved, $join_id, $active);
  };
  IF $op = 'renew' {
    LET $now = time::now();
    LET $lease = array::min([$now + 45s, $room.expires_at]);
    LET $advance = $lease > $stored.lease + 5s;
    LET $gap_until = IF $lease >= $stored.lease + 25s {
      $now + 12s;
    } ELSE {
      $stored.recovery_gap_until;
    };
    LET $confirmed_recovery = $recovery_from_epoch != NONE
      AND ($stored.recovery_epoch ?? 0) = $recovery_from_epoch
      AND $gap_until != NONE
      AND $gap_until > $now;
    -- 在途续租仍可获得快照，但不重建待离开席位，也不延长其 presence。
    -- 只有页面撤回或新页面接管才能恢复续租。
    LET $renewed = IF $stored.closing_at = NONE AND ($advance OR $confirmed_recovery) {
      IF $advance {
        UPDATE type::record('native_meeting_presence', $actor) SET
          expires_at = $lease
        WHERE
          room = $id
          AND join_id = $join_id;
      };
      array::map(
        $active,
        |$m| IF $m.member = $actor {
          {
            member: $actor,
            join_id: $join_id,
            lease: IF $advance { $lease; } ELSE { $m.lease; },
            recovery_epoch: ($m.recovery_epoch ?? 0) + IF $confirmed_recovery { 1; } ELSE { 0; },
            recovery_gap_until: IF $confirmed_recovery OR $gap_until = NONE OR $gap_until <= $now { NONE; } ELSE { $gap_until; },
          };
        } ELSE {
          $m;
        }
      );
    } ELSE {
      $active;
    };
    LET $saved = IF $pruned
    OR $renewed != $active {
      fn::meeting_save_members($room, $renewed, $pruned);
    } ELSE {
      $room;
    };
    LET $view = fn::meeting_room_view($saved, $join_id, $saved.members);
    IF $include_recovery {
      RETURN {
        workspace: $view.workspace,
        room: $view.room,
        local_join: $view.local_join,
        members: $view.members,
        server_unix: $view.server_unix,
        recovery_epochs: array::map($saved.members, |$m| {
          join_id: $m.join_id,
          epoch: $m.recovery_epoch ?? 0,
        }),
      };
    };
    RETURN $view;
  };
  IF $op = 'leave' {
    DELETE type::record('native_meeting_presence', $actor)
    WHERE
      room = $id
      AND join_id = $join_id;
    fn::meeting_save_members(
      $room,
      array::filter($active, |$m| $m.member != $actor),
      true
    );
    RETURN NONE;
  };
  IF $op = 'end' {
    UPDATE $room.id SET
      status = 'ended',
      version += 1,
      members = $active,
      next_check_at = NONE
    WHERE status = 'open';
    RETURN NONE;
  };
  THROW 'meeting:denied';
} PERMISSIONS NONE;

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
    next_check_at = fn::meeting_next_check($members);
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
