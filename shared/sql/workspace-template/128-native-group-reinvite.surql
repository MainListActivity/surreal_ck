-- 128 仅增加固定群原名单的逐成员补邀。127 初邀、已加入席位、SDP/群寿命、权限边界与清扫保持。
-- 新邀请有独立代次和截止；没有代次的老客户端只能处理首次邀请。
-- 已有 members/inbox entries 为私有 FLEXIBLE 对象，无新表/索引/持久档案。

DEFINE FUNCTION OVERWRITE fn::group_control_invite_generation($member: object) {
  RETURN $member.invite_generation ?? '';
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_invite_deadline($room: object, $member: object) {
  RETURN IF fn::group_control_invite_generation($member) = '' { $room.invite_until; } ELSE { $member.invite_until; };
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_invite_matches($member: object, $generation: any, $versioned: bool) {
  LET $actual = fn::group_control_invite_generation($member);
  IF !$versioned { RETURN $actual = ''; };
  RETURN type::is_string($generation) AND ($generation = '' OR fn::group_control_hex($generation)) AND $generation = $actual;
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_state($room: object, $member: object) {
  LET $deadline = fn::group_control_invite_deadline($room, $member);
  RETURN IF $member.state = 'pending' AND ($deadline = NONE OR $deadline <= time::now()) { 'expired'; } ELSE { $member.state; };
} PERMISSIONS FULL;

-- 新的 creator 视图携带本次邀请的 CAS 代次和明确拒绝历史；成员视图不含 outgoing。
DEFINE FUNCTION OVERWRITE fn::group_control_view_v2($room: object, $actor: record<user>) {
  LET $base = fn::group_control_view($room, $actor);
  RETURN {
    group: $base.group, revision: $base.revision, joined: $base.joined, own_state: $base.own_state,
    outgoing: IF $room.creator = $actor {
      array::map(array::filter($room.members, |$m| $m.member != $actor), |$m| {
        LET $state = fn::group_control_state($room, $m);
        LET $generation = fn::group_control_invite_generation($m);
        LET $rejected = $m.state = 'rejected' OR ($m.previously_rejected ?? false) = true;
        -- NONE 键在持久化收据中省略。无邀请期限的行直接生成无该键的对象，
        -- 让原始严格整对象收据校验在落盘前后同构；不放宽任何比较。
        IF $m.state IN ['unavailable','accepted'] {
          RETURN { member: <string>record::id($m.member), state: $state, invite_generation: $generation, previously_rejected: $rejected };
        };
        RETURN { member: <string>record::id($m.member), state: $state, invite_generation: $generation,
          invite_expires_unix: time::unix(fn::group_control_invite_deadline($room, $m)), previously_rejected: $rejected };
      });
    } ELSE { NONE; },
  };
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_view_mode($room: object, $actor: record<user>, $versioned: bool) {
  RETURN IF $versioned { fn::group_control_view_v2($room, $actor); } ELSE { fn::group_control_view($room, $actor); };
} PERMISSIONS FULL;

-- 仅复制本轮补邀的短期元数据。旧行原形状不变，普通席位仍走原 proof/epoch/lease。
DEFINE FUNCTION OVERWRITE fn::group_control_keep_invite($next: object, $old: object) {
  IF fn::group_control_invite_generation($old) = '' { RETURN $next; };
  RETURN {
    member: $next.member, state: $next.state, proof_hash: $next.proof_hash, epoch: $next.epoch, lease: $next.lease,
    invite_generation: $old.invite_generation, invite_until: $old.invite_until,
    reinvite_from: $old.reinvite_from, reinvite_nonce_hash: $old.reinvite_nonce_hash,
    previously_rejected: $next.state = 'rejected' OR ($old.previously_rejected ?? false) = true,
  };
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_reinvite($actor: record<user>, $input: object) {
  IF !type::is_string($input.room) OR !type::is_string($input.proof) OR !type::is_string($input.recipient)
    OR !type::is_string($input.expected_invitation) OR !type::is_string($input.nonce)
    OR !fn::group_control_hex($input.room) OR !fn::group_control_hex($input.proof) OR !fn::group_control_hex($input.nonce)
    OR !string::matches($input.recipient, '^[A-Za-z0-9_]{1,128}$')
    OR ($input.expected_invitation != '' AND !fn::group_control_hex($input.expected_invitation)) { THROW 'group:denied'; };
  LET $now = time::now();
  LET $room = SELECT * FROM ONLY type::record('native_group_room', $input.room);
  IF $room = NONE OR $room.expires_at <= $now OR array::len(fn::group_control_live($room)) = 0 { THROW 'group:unavailable'; };
  IF $room.creator != $actor OR fn::group_control_seat($room, $actor, $input.proof) = NONE { THROW 'group:denied'; };
  LET $target = array::find($room.members, |$m| <string>record::id($m.member) = $input.recipient);
  IF $target = NONE OR $target.member = $actor OR !fn::signal_member_active($target.member) { THROW 'group:unavailable'; };
  LET $expected = $input.expected_invitation;
  LET $generation = fn::group_control_invite_generation($target);
  LET $nonce_hash = crypto::sha256($input.nonce);
  -- 同一次请求可取回同一代状态；不重新发、不延长、不重复计数。跨代旧请求仍冲突。
  IF $generation != '' AND $target.reinvite_from = $expected AND $target.reinvite_nonce_hash = $nonce_hash {
    RETURN fn::group_control_view_v2($room, $actor);
  };
  IF $generation != $expected { THROW 'group:conflict'; };
  IF $target.state = 'accepted' OR $target.state NOT IN ['pending','rejected','revoked','unavailable'] { THROW 'group:conflict'; };
  LET $old_deadline = fn::group_control_invite_deadline($room, $target);
  -- 已有仍有效的邀请绝不替换；明确拒绝/撤回也要等该次发送的120秒结束。
  IF $target.state = 'pending' AND $old_deadline > $now { THROW 'group:conflict'; };
  IF $target.state != 'unavailable' AND $old_deadline > $now { THROW 'group:rate_limited'; };
  LET $was_rejected = $target.state = 'rejected' OR ($target.previously_rejected ?? false) = true;
  IF $was_rejected AND $input.acknowledge_rejection != true { THROW 'group:rejection_ack_required'; };
  LET $inbox_id = type::record('native_group_inbox', $target.member);
  LET $inbox = SELECT * FROM ONLY $inbox_id;
  LET $valid = array::filter($inbox.entries ?? [], |$entry| $entry.expires_at > $now AND $entry.room != $input.room);
  IF array::len($valid) >= 64 { THROW 'group:unavailable'; };
  -- 所有限频、收件箱与房间 CAS 都在原命令事件事务内，失败整体回滚。
  fn::group_control_rate($actor, string::join(':', 'reinvite_cooldown', $input.recipient), 1, 120s);
  fn::group_control_rate($actor, string::join(':', 'reinvite_target', $input.recipient), 3, 10m);
  fn::group_control_rate($actor, 'reinvite_total', 12, 10m);
  LET $new_generation = crypto::sha256(<string>rand::uuid::v4());
  LET $deadline = $now + 120s;
  LET $replacement = {
    member: $target.member, state: 'pending', invite_generation: $new_generation, invite_until: $deadline,
    reinvite_from: $expected, reinvite_nonce_hash: $nonce_hash, previously_rejected: $was_rejected,
  };
  LET $members = array::map($room.members, |$m| IF $m.member = $target.member { $replacement; } ELSE { $m; });
  LET $saved = UPDATE ONLY $room.id SET members = $members, revision += 1 WHERE revision = $room.revision;
  IF $saved = NONE { THROW 'group:conflict'; };
  UPSERT $inbox_id SET entries = array::prepend($valid, { room: $input.room, invite_generation: $new_generation, expires_at: $deadline }),
    expires_at = array::max([$deadline, $inbox.expires_at ?? $now]);
  RETURN fn::group_control_view_v2($saved, $actor);
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_change($actor: record<user>, $op: string, $input: object) {
  IF !type::is_string($input.room) OR !type::is_string($input.proof) { THROW 'group:denied'; };
  LET $id = $input.room;
  LET $proof = $input.proof;
  IF !fn::group_control_hex($id) OR !fn::group_control_hex($proof) { THROW 'group:denied'; };
  LET $room = SELECT * FROM ONLY type::record('native_group_room', $id);
  IF $room = NONE OR $room.expires_at <= time::now() OR array::len(fn::group_control_live($room)) = 0 { THROW 'group:unavailable'; };
  LET $own = array::find($room.members, |$m| $m.member = $actor);
  IF $own = NONE { THROW 'group:unavailable'; };
  fn::group_control_rate($actor, 'change', 12, 10s);
  LET $versioned = $op IN ['join_v2','reject_v2','revoke_v2'];
  IF $versioned AND !type::is_string($input.invite_generation) { THROW 'group:denied'; };
  LET $provided_generation = IF $versioned { $input.invite_generation; } ELSE { ''; };
  IF $op IN ['revoke','revoke_v2'] {
    IF $room.creator != $actor OR fn::group_control_seat($room, $actor, $proof) = NONE { THROW 'group:denied'; };
    LET $target = array::find($room.members, |$m| <string>record::id($m.member) = $input.recipient);
    IF $target = NONE OR $target.member = $actor { THROW 'group:unavailable'; };
    LET $deadline = fn::group_control_invite_deadline($room, $target);
    IF $deadline = NONE OR $deadline <= time::now() { THROW 'group:unavailable'; };
    IF !fn::group_control_invite_matches($target, $provided_generation, $versioned) { THROW 'group:conflict'; };
    IF $target.state = 'revoked' { RETURN fn::group_control_view_mode($room, $actor, $versioned); };
    IF $target.state != 'pending' { THROW 'group:conflict'; };
    LET $saved = fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $target.member { fn::group_control_keep_invite({ member: $m.member, state: 'revoked' }, $m); } ELSE { $m; }));
    RETURN fn::group_control_view_mode($saved, $actor, $versioned);
  };
  IF $op IN ['reject','reject_v2'] {
    IF !fn::group_control_invite_matches($own, $provided_generation, $versioned) { THROW 'group:conflict'; };
    LET $reply = IF $versioned { { status: 'rejected', room: $id, invite_generation: fn::group_control_invite_generation($own) }; } ELSE { { status: 'rejected' }; };
    IF $own.state = 'rejected' { RETURN $reply; };
    LET $deadline = fn::group_control_invite_deadline($room, $own);
    IF $own.state != 'pending' OR $deadline = NONE OR $deadline <= time::now() { THROW 'group:unavailable'; };
    fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $actor { fn::group_control_keep_invite({ member: $actor, state: 'rejected' }, $m); } ELSE { $m; }));
    RETURN $reply;
  };
  IF $op IN ['join','join_v2'] {
    -- 补邀待同意和 v2 显式重复必须对应精确代次；已接受席位的旧显式重入仍由 previous_epoch + 新 proof 守卫。
    IF ($own.state != 'accepted' OR $versioned) AND !fn::group_control_invite_matches($own, $provided_generation, $versioned) { THROW 'group:conflict'; };
    IF $own.state = 'accepted' AND $own.lease > time::now() {
      IF fn::group_control_seat($room, $actor, $proof) = NONE { THROW 'group:conflict'; };
      RETURN fn::group_control_view_mode($room, $actor, $versioned);
    };
    LET $deadline = fn::group_control_invite_deadline($room, $own);
    IF $own.state != 'accepted' AND ($own.state != 'pending' OR $deadline = NONE OR $deadline <= time::now()) { THROW 'group:unavailable'; };
    -- 过期席位不能用原 proof 恢复，必须用户显式加入且采用新 proof。
    IF $own.state = 'accepted' AND ($own.proof_hash = crypto::sha256($proof) OR $input.previous_epoch != $own.epoch) { THROW 'group:conflict'; };
    IF $own.state = 'pending' AND ($input.previous_epoch ?? '') != '' { THROW 'group:conflict'; };
    LET $joined = fn::group_control_keep_invite(fn::group_control_joined($actor, $proof), $own);
    LET $saved = fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $actor { $joined; } ELSE { $m; }));
    RETURN fn::group_control_view_mode($saved, $actor, $versioned);
  };
  IF $op = 'leave' {
    IF fn::group_control_seat($room, $actor, $proof) = NONE { THROW 'group:unavailable'; };
    fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $actor {
      fn::group_control_keep_invite({ member: $actor, state: 'accepted', proof_hash: $m.proof_hash, epoch: $m.epoch, lease: time::now() }, $m);
    } ELSE { $m; }));
    RETURN { status: 'left' };
  };
  THROW 'group:denied';
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_sync_mode($actor: record<user>, $input: object, $versioned: bool) {
  IF !type::is_array($input.members) OR array::len($input.members) > 100
    OR !type::is_array($input.groups) OR array::len($input.groups) > 8 { THROW 'group:denied'; };
  fn::group_control_rate($actor, 'sync', 6, 30s);
  LET $now = time::now();
  LET $online_id = type::record('native_group_online', $actor);
  LET $online = SELECT * FROM ONLY $online_id;
  -- 同一人多设备合并，30s 内重复调用不重复写；不因另一设备退出而提前清除。
  IF $online = NONE OR $online.expires_at <= $now + 30s {
    UPSERT $online_id SET expires_at = $now + 60s;
  };
  LET $requested = array::map(array::distinct($input.members), |$key| {
    IF !type::is_string($key) OR !string::matches($key, '^[A-Za-z0-9_]{1,128}$') { THROW 'group:denied'; };
    RETURN type::record('user', $key);
  });
  LET $presence = array::map(array::filter($requested, |$member| fn::signal_member_active($member)), |$member| {
    LET $p = SELECT * FROM ONLY type::record('native_group_online', $member);
    RETURN { member: <string>record::id($member), online: $p != NONE AND $p.expires_at > $now };
  });
  LET $inbox = SELECT VALUE entries FROM ONLY type::record('native_group_inbox', $actor);
  LET $invites = array::filter(array::map(array::filter($inbox ?? [], |$entry| $entry.expires_at > $now), |$entry| {
    LET $room = SELECT * FROM ONLY type::record('native_group_room', $entry.room);
    IF $room = NONE OR $room.expires_at <= $now OR array::len(fn::group_control_live($room)) = 0 { RETURN NONE; };
    LET $own = array::find($room.members, |$m| $m.member = $actor);
    IF $own = NONE OR $own.state != 'pending' { RETURN NONE; };
    LET $generation = fn::group_control_invite_generation($own);
    LET $deadline = fn::group_control_invite_deadline($room, $own);
    IF (!$versioned AND $generation != '') OR $deadline = NONE OR $deadline <= $now OR ($entry.invite_generation ?? '') != $generation OR $entry.expires_at != $deadline { RETURN NONE; };
    RETURN { group: fn::group_control_meta($room), expires_unix: time::unix($deadline), invite_generation: IF $versioned { $generation; } ELSE { NONE; } };
  }), |$v| $v != NONE);
  LET $seen = array::map($input.groups, |$g| <string>$g.room);
  IF array::len(array::distinct($seen)) != array::len($seen) { THROW 'group:denied'; };
  FOR $g IN $input.groups {
    IF !type::is_object($g) OR !type::is_string($g.room) OR !type::is_string($g.proof)
      OR !fn::group_control_hex($g.room) OR !fn::group_control_hex($g.proof) { THROW 'group:denied'; };
    LET $room = SELECT * FROM ONLY type::record('native_group_room', $g.room);
    IF $room != NONE AND $room.expires_at > $now {
      LET $seat = fn::group_control_seat($room, $actor, $g.proof);
      IF $seat != NONE AND $seat.lease <= $now + 30s {
        fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $actor {
          fn::group_control_keep_invite({ member: $actor, state: 'accepted', proof_hash: $m.proof_hash, epoch: $m.epoch, lease: $now + 60s }, $m);
        } ELSE { $m; }));
      };
    };
  };
  LET $groups = array::map($input.groups, |$g| {
    LET $room = SELECT * FROM ONLY type::record('native_group_room', $g.room);
    IF $room = NONE OR $room.expires_at <= $now OR fn::group_control_seat($room, $actor, $g.proof) = NONE {
      RETURN { id: $g.room, status: 'unavailable' };
    };
    RETURN fn::group_control_view_mode($room, $actor, $versioned);
  });
  RETURN { workspace: session::db(), presence: $presence, invites: $invites, groups: $groups, server_unix: time::unix($now) };
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_sync($actor: record<user>, $input: object) {
  RETURN fn::group_control_sync_mode($actor, $input, false);
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_view_current_mode($actor: record<user>, $view: object, $versioned: bool) {
  IF session::ac() != 'participant' OR $actor != $auth.id OR !fn::signal_member_active($actor) OR !fn::workspace_writes_allowed() { RETURN false; };
  IF !type::is_object($view.group) OR !type::is_string($view.group.id) OR !fn::group_control_hex($view.group.id)
    OR !type::is_array($view.group.roster) OR array::len($view.group.roster) > 8
    OR !type::is_array($view.joined) OR array::len($view.joined) > 8
    OR ($view.outgoing != NONE AND (!type::is_array($view.outgoing) OR array::len($view.outgoing) > 7)) { RETURN false; };
  LET $room = SELECT * FROM ONLY type::record('native_group_room', $view.group.id);
  IF $room = NONE OR $room.expires_at <= time::now()
    OR array::find(fn::group_control_live($room), |$m| $m.member = $actor) = NONE { RETURN false; };
  LET $current = fn::group_control_view_mode($room, $actor, $versioned);
  RETURN $current.group = $view.group AND $current.revision = $view.revision AND $current.joined = $view.joined
    AND $current.own_state = $view.own_state AND $current.outgoing = $view.outgoing;
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_view_current($actor: record<user>, $view: object) {
  RETURN fn::group_control_view_current_mode($actor, $view, false);
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_receipt_visible($actor: record<user>, $op: string, $receipt_value: any) {
  IF session::ac() != 'participant' OR $actor != $auth.id OR !fn::signal_member_active($actor) OR !fn::workspace_writes_allowed()
    OR !type::is_object($receipt_value) { RETURN false; };
  IF $op IN ['create', 'join', 'revoke'] {
    RETURN fn::group_control_view_current($actor, $receipt_value);
  };
  IF $op IN ['reinvite','join_v2','revoke_v2'] { RETURN fn::group_control_view_current_mode($actor, $receipt_value, true); };
  IF $op = 'reject_v2' {
    IF $receipt_value.status != 'rejected' OR !type::is_string($receipt_value.room) OR !type::is_string($receipt_value.invite_generation) OR !fn::group_control_hex($receipt_value.room) { RETURN false; };
    LET $room = SELECT * FROM ONLY type::record('native_group_room', $receipt_value.room);
    IF $room = NONE OR $room.expires_at <= time::now() OR array::len(fn::group_control_live($room)) = 0 { RETURN false; };
    LET $own = array::find($room.members, |$m| $m.member = $actor);
    IF $own = NONE OR $own.state != 'rejected' { RETURN false; };
    RETURN fn::group_control_invite_matches($own, $receipt_value.invite_generation, true);
  };
  IF $op IN ['sync','sync_v2'] {
    LET $versioned = $op = 'sync_v2';
    IF !type::is_array($receipt_value.presence) OR array::len($receipt_value.presence) > 100
      OR !type::is_array($receipt_value.invites) OR array::len($receipt_value.invites) > 64
      OR !type::is_array($receipt_value.groups) OR array::len($receipt_value.groups) > 8 { RETURN false; };
    FOR $p IN $receipt_value.presence {
      IF !type::is_object($p) OR !type::is_string($p.member) OR !string::matches($p.member, '^[A-Za-z0-9_]{1,128}$')
        OR !type::is_bool($p.online) { RETURN false; };
      LET $member = type::record('user', $p.member);
      LET $row = SELECT * FROM ONLY type::record('native_group_online', $member);
      IF !fn::signal_member_active($member) OR $p.online != ($row != NONE AND $row.expires_at > time::now()) { RETURN false; };
    };
    FOR $i IN $receipt_value.invites {
      IF !type::is_object($i) OR !type::is_object($i.group) OR !type::is_string($i.group.id)
        OR !fn::group_control_hex($i.group.id) OR !type::is_array($i.group.roster) OR array::len($i.group.roster) > 8 { RETURN false; };
      LET $room = SELECT * FROM ONLY type::record('native_group_room', $i.group.id);
      IF $room = NONE OR $room.expires_at <= time::now() OR fn::group_control_meta($room) != $i.group OR array::len(fn::group_control_live($room)) = 0 { RETURN false; };
      LET $own = array::find($room.members, |$m| $m.member = $actor AND $m.state = 'pending');
      IF $own = NONE OR ($versioned AND !type::is_string($i.invite_generation)) { RETURN false; };
      LET $generation = IF $versioned { $i.invite_generation; } ELSE { ''; };
      IF !fn::group_control_invite_matches($own, $generation, $versioned) { RETURN false; };
      LET $deadline = fn::group_control_invite_deadline($room, $own);
      IF $deadline = NONE OR $deadline <= time::now() OR time::unix($deadline) != $i.expires_unix { RETURN false; };
    };
    FOR $g IN $receipt_value.groups {
      IF !type::is_object($g) { RETURN false; };
      IF $g.status != 'unavailable' AND !fn::group_control_view_current_mode($actor, $g, $versioned) { RETURN false; };
    };
    RETURN true;
  };
  IF $op = 'poll' {
    IF !type::is_object($receipt_value.group) OR !type::is_array($receipt_value.signals) OR array::len($receipt_value.signals) > 7
      OR !fn::group_control_view_current($actor, $receipt_value.group) { RETURN false; };
    FOR $s IN $receipt_value.signals {
      IF !type::is_object($s) OR $s.room != $receipt_value.group.group.id
        OR !type::is_string($s.sender) OR !string::matches($s.sender, '^[A-Za-z0-9_]{1,128}$')
        OR !type::is_string($s.recipient) OR !string::matches($s.recipient, '^[A-Za-z0-9_]{1,128}$')
        OR array::find($receipt_value.group.joined, |$m| $m.member = $s.sender AND $m.epoch = $s.sender_epoch) = NONE
        OR array::find($receipt_value.group.joined, |$m| $m.member = $s.recipient AND $m.epoch = $s.recipient_epoch) = NONE { RETURN false; };
      LET $sender = type::record('user', $s.sender);
      LET $recipient = type::record('user', $s.recipient);
      IF $actor NOT IN [$sender, $recipient] { RETURN false; };
      LET $p = SELECT * FROM ONLY type::record('native_group_payload', [$s.room, $sender, $recipient]);
      IF $p = NONE OR $p.wire_id != $s.wire_id OR $p.expires_at <= time::now() OR $p.answer_hash != $s.answer_hash { RETURN false; };
    };
    RETURN true;
  };
  RETURN $op IN ['offer', 'answer', 'reject', 'leave'];
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_dispatch($actor: record<user>, $op: string, $input: object) {
  IF $op = 'create' { RETURN fn::group_control_create($actor, $input); };
  IF $op = 'sync' { RETURN fn::group_control_sync($actor, $input); };
  IF $op = 'sync_v2' { RETURN fn::group_control_sync_mode($actor, $input, true); };
  IF $op = 'reinvite' { RETURN fn::group_control_reinvite($actor, $input); };
  IF $op IN ['join','reject','revoke','leave','join_v2','reject_v2','revoke_v2'] { RETURN fn::group_control_change($actor, $op, $input); };
  IF $op IN ['offer','answer'] { RETURN fn::group_control_sdp($actor, $op, $input); };
  IF $op = 'poll' { RETURN fn::group_control_poll($actor, $input); };
  THROW 'group:denied';
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_call($op: string, $input: object) {
  LET $actor = fn::group_control_actor();
  IF $op NOT IN ['sync','create','join','reject','revoke','leave','offer','answer','poll','sync_v2','reinvite','join_v2','reject_v2','revoke_v2'] { THROW 'group:denied'; };
  LET $id = type::record('native_group_command', [$actor, $op]);
  DELETE $id;
  CREATE $id SET op = $op, input = $input;
  LET $result = SELECT VALUE receipt FROM ONLY $id;
  DELETE $id;
  IF $result = NONE { THROW 'group:conflict'; };
  RETURN $result.value;
} PERMISSIONS FULL;

-- 原能力探测仍逐字返回 group_control_v1；支持补邀的客户端额外探测本函数。
DEFINE FUNCTION OVERWRITE fn::group_control_reinvite_capability() {
  fn::group_control_actor();
  RETURN 'group_control_reinvite_v1';
} PERMISSIONS FULL;
