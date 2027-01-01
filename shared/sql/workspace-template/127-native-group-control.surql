-- 短期在线群聊控制面。仅工作区内 active human participant；062/069 不变。
-- 这里不保存群聊正文、文件、历史、账户密钥，也不建立普通私聊或永久群档案。
DEFINE TABLE OVERWRITE native_group_online SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD OVERWRITE expires_at ON native_group_online TYPE datetime;
DEFINE INDEX OVERWRITE native_group_online_expiry ON native_group_online FIELDS expires_at;

DEFINE TABLE OVERWRITE native_group_room SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD OVERWRITE creator ON native_group_room TYPE record<user>;
DEFINE FIELD OVERWRITE name ON native_group_room TYPE string ASSERT string::len($value) >= 1 AND string::len($value) <= 80;
DEFINE FIELD OVERWRITE members ON native_group_room TYPE array<object> ASSERT array::len($value) >= 3 AND array::len($value) <= 8;
DEFINE FIELD OVERWRITE members.* ON native_group_room TYPE object FLEXIBLE;
DEFINE FIELD OVERWRITE edges ON native_group_room TYPE array<object> DEFAULT [] ASSERT array::len($value) <= 28;
DEFINE FIELD OVERWRITE edges.* ON native_group_room TYPE object FLEXIBLE;
DEFINE FIELD OVERWRITE revision ON native_group_room TYPE int DEFAULT 1;
DEFINE FIELD OVERWRITE invite_until ON native_group_room TYPE datetime;
DEFINE FIELD OVERWRITE expires_at ON native_group_room TYPE datetime;
DEFINE INDEX OVERWRITE native_group_room_expiry ON native_group_room FIELDS expires_at;

DEFINE TABLE OVERWRITE native_group_inbox SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD OVERWRITE entries ON native_group_inbox TYPE array<object> ASSERT array::len($value) <= 64;
DEFINE FIELD OVERWRITE entries.* ON native_group_inbox TYPE object FLEXIBLE;
DEFINE FIELD OVERWRITE expires_at ON native_group_inbox TYPE datetime;
DEFINE INDEX OVERWRITE native_group_inbox_expiry ON native_group_inbox FIELDS expires_at;

DEFINE TABLE OVERWRITE native_group_create_key SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD OVERWRITE room ON native_group_create_key TYPE string;
DEFINE FIELD OVERWRITE expires_at ON native_group_create_key TYPE datetime;
DEFINE INDEX OVERWRITE native_group_create_key_expiry ON native_group_create_key FIELDS expires_at;

DEFINE TABLE OVERWRITE native_group_rate SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD OVERWRITE count ON native_group_rate TYPE int;
DEFINE FIELD OVERWRITE expires_at ON native_group_rate TYPE datetime;
DEFINE INDEX OVERWRITE native_group_rate_expiry ON native_group_rate FIELDS expires_at;

DEFINE TABLE OVERWRITE native_group_payload SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD OVERWRITE room ON native_group_payload TYPE string;
DEFINE FIELD OVERWRITE sender ON native_group_payload TYPE record<user>;
DEFINE FIELD OVERWRITE recipient ON native_group_payload TYPE record<user>;
DEFINE FIELD OVERWRITE sender_epoch ON native_group_payload TYPE string;
DEFINE FIELD OVERWRITE recipient_epoch ON native_group_payload TYPE string;
DEFINE FIELD OVERWRITE attempt ON native_group_payload TYPE int;
DEFINE FIELD OVERWRITE nonce ON native_group_payload TYPE string;
DEFINE FIELD OVERWRITE route ON native_group_payload TYPE 'direct' | 'relay';
DEFINE FIELD OVERWRITE wire_id ON native_group_payload TYPE string;
DEFINE FIELD OVERWRITE offer ON native_group_payload TYPE string ASSERT string::len($value) <= 49152 AND string::matches($value, '^[\\x00-\\x7f]*$');
DEFINE FIELD OVERWRITE offer_hash ON native_group_payload TYPE string;
DEFINE FIELD OVERWRITE answer ON native_group_payload TYPE option<string> ASSERT $value = NONE OR (string::len($value) <= 49152 AND string::matches($value, '^[\\x00-\\x7f]*$'));
DEFINE FIELD OVERWRITE answer_hash ON native_group_payload TYPE option<string>;
DEFINE FIELD OVERWRITE expires_at ON native_group_payload TYPE datetime;
DEFINE INDEX OVERWRITE native_group_payload_expiry ON native_group_payload FIELDS expires_at;

DEFINE FUNCTION OVERWRITE fn::group_control_actor() {
  LET $actor = $auth.id;
  IF session::ac() != 'participant' OR $actor = NONE OR record::tb($actor) != 'user' OR !string::matches(<string>record::id($actor), '^[A-Za-z0-9_]{1,128}$') OR !fn::signal_member_active($actor) {
    THROW 'group:denied';
  };
  IF !fn::workspace_writes_allowed() { THROW 'group:read_only'; };
  RETURN $actor;
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_hex($hex_text: string) {
  RETURN string::matches($hex_text, '^[0-9a-f]{64}$');
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_rate($actor: record<user>, $bucket: string, $limit: int, $window: duration) {
  LET $id = type::record('native_group_rate', [$actor, $bucket]);
  LET $old = SELECT * FROM ONLY $id;
  LET $now = time::now();
  IF $old = NONE OR $old.expires_at <= $now {
    UPSERT $id SET count = 1, expires_at = $now + $window;
  } ELSE {
    IF $old.count >= $limit { THROW 'group:rate_limited'; };
    UPDATE $id SET count += 1;
  };
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_live($room: object) {
  IF !type::is_array($room.members) OR array::len($room.members) > 8 { RETURN []; };
  LET $now = time::now();
  RETURN array::filter($room.members, |$m| $m.state = 'accepted' AND $m.lease > $now AND fn::signal_member_active($m.member));
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_seat($room: object, $actor: record<user>, $proof: string) {
  IF !fn::group_control_hex($proof) { RETURN NONE; };
  RETURN array::find(fn::group_control_live($room), |$m| $m.member = $actor AND $m.proof_hash = crypto::sha256($proof));
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_save($room: object, $members: array) {
  LET $leases = array::map(array::filter($members, |$m| $m.state = 'accepted' AND $m.lease > time::now() AND fn::signal_member_active($m.member)), |$m| $m.lease);
  RETURN UPDATE ONLY $room.id SET members = $members, revision += 1,
    expires_at = array::max(array::append($leases, time::now()));
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_meta($room: object) {
  IF !type::is_array($room.members) OR array::len($room.members) > 8 { THROW 'group:denied'; };
  RETURN {
    id: record::id($room.id), name: $room.name, creator: <string>record::id($room.creator),
    roster: array::map($room.members, |$m| <string>record::id($m.member)),
  };
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_state($room: object, $member: object) {
  RETURN IF $member.state = 'pending' AND $room.invite_until <= time::now() {
    'expired';
  } ELSE { $member.state; };
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_view($room: object, $actor: record<user>) {
  RETURN {
    group: fn::group_control_meta($room), revision: $room.revision,
    joined: array::map(fn::group_control_live($room), |$m| { member: <string>record::id($m.member), epoch: $m.epoch, lease_expires_unix: time::unix($m.lease) }),
    own_state: fn::group_control_state($room, array::find($room.members, |$m| $m.member = $actor)),
    outgoing: IF $room.creator = $actor {
      array::map(array::filter($room.members, |$m| $m.member != $actor), |$m| { member: <string>record::id($m.member), state: fn::group_control_state($room, $m) });
    } ELSE { NONE; },
  };
} PERMISSIONS FULL;

-- 每次 Join/显式重新加入都绑定一个新的本机短期 proof 与新的服务端 epoch；proof 只有本机持有。
-- proof 不作为账户凭证，且只保存短期摘要。对端只看 epoch，不看 proof 或其摘要。
DEFINE FUNCTION OVERWRITE fn::group_control_joined($actor: record<user>, $proof: string) {
  RETURN {
    member: $actor, state: 'accepted', proof_hash: crypto::sha256($proof),
    epoch: crypto::sha256(<string>rand::uuid::v4()), lease: time::now() + 60s,
  };
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_create($actor: record<user>, $input: object) {
  LET $nonce = <string>$input.nonce;
  LET $proof = <string>$input.proof;
  IF !type::is_string($input.name) OR !type::is_string($input.nonce) OR !type::is_string($input.proof) { THROW 'group:denied'; };
  LET $name = string::trim($input.name);
  IF !fn::group_control_hex($nonce) OR !fn::group_control_hex($proof) OR string::len($name) < 1 OR string::len($name) > 80
    OR !type::is_array($input.members) OR array::len($input.members) < 2 OR array::len($input.members) > 7
    OR array::len(array::distinct($input.members)) != array::len($input.members) {
    THROW 'group:denied';
  };
  LET $roster = array::sort(array::append($input.members, <string>record::id($actor)));
  LET $members = array::map($roster, |$key| {
    IF !type::is_string($key) OR !string::matches($key, '^[A-Za-z0-9_]{1,128}$') {
      THROW 'group:denied';
    };
    LET $member = type::record('user', $key);
    IF !fn::signal_member_active($member) { THROW 'group:denied'; };
    RETURN $member;
  });
  IF array::len(array::distinct($members)) != array::len($members) { THROW 'group:denied'; };
  LET $key = type::record('native_group_create_key', [$actor, $nonce]);
  LET $old = SELECT * FROM ONLY $key;
  IF $old != NONE AND $old.expires_at > time::now() {
    LET $room = SELECT * FROM ONLY type::record('native_group_room', $old.room);
    IF $room = NONE OR $room.name != $name OR array::map($room.members, |$m| $m.member) != $members
      OR fn::group_control_seat($room, $actor, $proof) = NONE {
      THROW 'group:conflict';
    };
    RETURN fn::group_control_view($room, $actor);
  };
  fn::group_control_rate($actor, 'create', 3, 30s);
  LET $id = crypto::sha256(<string>rand::uuid::v4());
  LET $rid = type::record('native_group_room', $id);
  LET $now = time::now();
  LET $deadline = $now + 120s;
  LET $joined = fn::group_control_joined($actor, $proof);
  LET $rows = array::map($members, |$member| {
    IF $member = $actor { RETURN $joined; };
    -- 每个成员的收件箱有界。个别收件箱忙不阻塞其他成员。
    LET $inbox = SELECT * FROM ONLY type::record('native_group_inbox', $member);
    LET $pending = array::filter($inbox.entries ?? [], |$entry| $entry.expires_at > $now);
    IF array::len($pending) >= 64 { RETURN { member: $member, state: 'unavailable' }; };
    RETURN { member: $member, state: 'pending' };
  });
  FOR $m IN array::filter($rows, |$m| $m.state = 'pending') {
    -- 同一收件人一条 inbox 写栅栏，并发创建不会把上限检查与写入拆开。
    LET $inbox_id = type::record('native_group_inbox', $m.member);
    LET $old_inbox = SELECT * FROM ONLY $inbox_id;
    LET $valid = array::filter($old_inbox.entries ?? [], |$entry| $entry.expires_at > $now);
    IF array::len($valid) >= 64 { THROW 'group:conflict'; };
    UPSERT $inbox_id SET entries = array::prepend($valid, { room: $id, expires_at: $deadline }),
      expires_at = array::max([$deadline, $old_inbox.expires_at ?? $now]);
  };
  LET $room = CREATE ONLY $rid SET creator = $actor, name = $name, members = $rows,
    invite_until = $deadline, expires_at = $joined.lease, edges = [], revision = 1;
  UPSERT $key SET room = $id, expires_at = $now + 5m;
  RETURN fn::group_control_view($room, $actor);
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
  IF $op = 'revoke' {
    IF $room.creator != $actor OR fn::group_control_seat($room, $actor, $proof) = NONE { THROW 'group:denied'; };
    LET $target = array::find($room.members, |$m| <string>record::id($m.member) = $input.recipient);
    IF $target = NONE OR $target.member = $actor OR $room.invite_until <= time::now() { THROW 'group:unavailable'; };
    IF $target.state = 'revoked' { RETURN fn::group_control_view($room, $actor); };
    IF $target.state != 'pending' { THROW 'group:conflict'; };
    LET $saved = fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $target.member { { member: $m.member, state: 'revoked' }; } ELSE { $m; }));
    RETURN fn::group_control_view($saved, $actor);
  };
  IF $op = 'reject' {
    IF $own.state = 'rejected' { RETURN { status: 'rejected' }; };
    IF $own.state != 'pending' OR $room.invite_until <= time::now() { THROW 'group:unavailable'; };
    fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $actor { { member: $actor, state: 'rejected' }; } ELSE { $m; }));
    RETURN { status: 'rejected' };
  };
  IF $op = 'join' {
    IF $own.state = 'accepted' AND $own.lease > time::now() {
      IF fn::group_control_seat($room, $actor, $proof) = NONE { THROW 'group:conflict'; };
      RETURN fn::group_control_view($room, $actor);
    };
    IF $own.state != 'accepted' AND ($own.state != 'pending' OR $room.invite_until <= time::now()) { THROW 'group:unavailable'; };
    -- 过期席位不能用原 proof 恢复，必须用户显式加入且采用新 proof。
    IF $own.state = 'accepted' AND ($own.proof_hash = crypto::sha256($proof) OR $input.previous_epoch != $own.epoch) { THROW 'group:conflict'; };
    IF $own.state = 'pending' AND ($input.previous_epoch ?? '') != '' { THROW 'group:conflict'; };
    LET $joined = fn::group_control_joined($actor, $proof);
    LET $saved = fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $actor { $joined; } ELSE { $m; }));
    RETURN fn::group_control_view($saved, $actor);
  };
  IF $op = 'leave' {
    IF fn::group_control_seat($room, $actor, $proof) = NONE { THROW 'group:unavailable'; };
    fn::group_control_save($room, array::map($room.members, |$m| IF $m.member = $actor {
      { member: $actor, state: 'accepted', proof_hash: $m.proof_hash, epoch: $m.epoch, lease: time::now() };
    } ELSE { $m; }));
    RETURN { status: 'left' };
  };
  THROW 'group:denied';
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_sync($actor: record<user>, $input: object) {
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
    IF $own = NONE OR $own.state != 'pending' OR $room.invite_until <= $now { RETURN NONE; };
    RETURN { group: fn::group_control_meta($room), expires_unix: time::unix($room.invite_until) };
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
          { member: $actor, state: 'accepted', proof_hash: $m.proof_hash, epoch: $m.epoch, lease: $now + 60s };
        } ELSE { $m; }));
      };
    };
  };
  LET $groups = array::map($input.groups, |$g| {
    LET $room = SELECT * FROM ONLY type::record('native_group_room', $g.room);
    IF $room = NONE OR $room.expires_at <= $now OR fn::group_control_seat($room, $actor, $g.proof) = NONE {
      RETURN { id: $g.room, status: 'unavailable' };
    };
    RETURN fn::group_control_view($room, $actor);
  });
  RETURN { workspace: session::db(), presence: $presence, invites: $invites, groups: $groups, server_unix: time::unix($now) };
} PERMISSIONS NONE;

-- 仅用于本群已同意的两席之间，不能在普通私聊信令中复用。
-- 每对只保留当前代次的轮次水位；SDP 到期可删除，旧轮次仍不能重放。
DEFINE FUNCTION OVERWRITE fn::group_control_sdp($actor: record<user>, $op: string, $input: object) {
  IF !type::is_string($input.room) OR !type::is_string($input.proof) OR !type::is_string($input.peer_epoch)
    OR !type::is_string($input.nonce) OR !type::is_int($input.attempt) OR !type::is_string($input.sdp) OR !type::is_string($input.hash) { THROW 'group:denied'; };
  LET $id = $input.room;
  LET $proof = $input.proof;
  LET $peer_epoch = $input.peer_epoch;
  LET $nonce = $input.nonce;
  LET $attempt = $input.attempt;
  IF !fn::group_control_hex($id) OR !fn::group_control_hex($proof) OR !fn::group_control_hex($peer_epoch)
    OR !fn::group_control_hex($nonce) OR $attempt < 1 OR $attempt > 4294967295 { THROW 'group:denied'; };
  LET $room = SELECT * FROM ONLY type::record('native_group_room', $id);
  IF $room = NONE OR $room.expires_at <= time::now() { THROW 'group:unavailable'; };
  LET $local = fn::group_control_seat($room, $actor, $proof);
  LET $peer = array::find(fn::group_control_live($room), |$m| $m.epoch = $peer_epoch AND $m.member != $actor);
  IF $local = NONE OR $peer = NONE { THROW 'group:unavailable'; };
  LET $offer = $op = 'offer';
  LET $sender = IF $offer { $local; } ELSE { $peer; };
  LET $recipient = IF $offer { $peer; } ELSE { $local; };
  IF <string>record::id($sender.member) >= <string>record::id($recipient.member) { THROW 'group:denied'; };
  LET $kind = IF $offer { 'offer'; } ELSE { 'answer'; };
  LET $raw = <string>$input.sdp;
  LET $hash = <string>$input.hash;
  IF string::len($raw) > 49152 OR !string::matches($raw, '^[\\x00-\\x7f]*$')
    OR crypto::sha256($raw) != $hash OR !fn::meeting_sdp_json($raw) OR !fn::signal_sdp($raw, $kind) { THROW 'group:denied'; };
  -- 仅 data channel 协商；不接受 audio/video 等 media section。
  LET $decoded = encoding::json::decode($raw);
  LET $lines = string::split($decoded.sdp, '\r\n');
  LET $media = array::filter($lines, |$line| string::starts_with($line, 'm='));
  IF array::len($media) != 1 OR !string::starts_with($media[0], 'm=application ')
    OR !string::contains($media[0], 'DTLS/SCTP') { THROW 'group:denied'; };
  fn::group_control_rate($actor, 'sdp', 12, 10s);
  LET $edge = array::find($room.edges, |$e| $e.sender = $sender.member AND $e.recipient = $recipient.member);
  LET $current = IF $edge != NONE AND $edge.sender_epoch = $sender.epoch AND $edge.recipient_epoch = $recipient.epoch { $edge; } ELSE { NONE; };
  LET $payload = type::record('native_group_payload', [$id, $sender.member, $recipient.member]);
  LET $now = time::now();
  IF $offer {
    LET $route = <string>$input.route;
    IF $route NOT IN ['direct', 'relay'] OR ($current = NONE AND $route != 'direct') { THROW 'group:denied'; };
    IF $current != NONE AND $attempt <= $current.attempt { THROW 'group:conflict'; };
    LET $wire = crypto::sha256(string::join(':', $id, $sender.epoch, $recipient.epoch, <string>$attempt, $nonce));
    LET $watermark = { sender: $sender.member, recipient: $recipient.member, sender_epoch: $sender.epoch, recipient_epoch: $recipient.epoch, attempt: $attempt, nonce: $nonce, wire_id: $wire };
    LET $edges = array::append(array::filter($room.edges, |$e| $e.sender != $sender.member OR $e.recipient != $recipient.member), $watermark);
    UPSERT $payload CONTENT {
      room: $id, sender: $sender.member, recipient: $recipient.member,
      sender_epoch: $sender.epoch, recipient_epoch: $recipient.epoch,
      attempt: $attempt, nonce: $nonce, route: $route, wire_id: $wire,
      offer: $raw, offer_hash: $hash, expires_at: array::min([$now + 30s, $sender.lease, $recipient.lease]),
    };
    UPDATE $room.id SET edges = $edges, revision += 1;
  } ELSE {
    LET $row = SELECT * FROM ONLY $payload;
    IF $current = NONE OR $current.attempt != $attempt OR $current.nonce != $nonce
      OR $row = NONE OR $row.expires_at <= $now OR $row.wire_id != $current.wire_id
      OR $row.offer_hash != $input.offer_hash OR $row.answer != NONE { THROW 'group:conflict'; };
    UPDATE $payload SET answer = $raw, answer_hash = $hash;
    UPDATE $room.id SET revision += 1;
  };
  RETURN { status: 'posted', attempt: $attempt };
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_poll($actor: record<user>, $input: object) {
  IF !type::is_string($input.room) OR !type::is_string($input.proof) { THROW 'group:denied'; };
  LET $id = $input.room;
  LET $proof = $input.proof;
  IF !fn::group_control_hex($id) OR !fn::group_control_hex($proof) { THROW 'group:denied'; };
  LET $room = SELECT * FROM ONLY type::record('native_group_room', $id);
  IF $room = NONE OR $room.expires_at <= time::now() { THROW 'group:unavailable'; };
  LET $local = fn::group_control_seat($room, $actor, $proof);
  IF $local = NONE { THROW 'group:unavailable'; };
  fn::group_control_rate($actor, 'poll', 12, 10s);
  LET $live = fn::group_control_live($room);
  LET $rows = array::filter(array::map(array::filter($live, |$m| $m.member != $actor), |$peer| {
    LET $sender = IF <string>record::id($actor) < <string>record::id($peer.member) { $local; } ELSE { $peer; };
    LET $recipient = IF $sender.member = $actor { $peer; } ELSE { $local; };
    LET $row = SELECT * FROM ONLY type::record('native_group_payload', [$id, $sender.member, $recipient.member]);
    IF $row = NONE OR $row.expires_at <= time::now() OR $row.sender_epoch != $sender.epoch OR $row.recipient_epoch != $recipient.epoch { RETURN NONE; };
    RETURN {
      room: $id, wire_id: $row.wire_id, sender: <string>record::id($row.sender), recipient: <string>record::id($row.recipient),
      sender_epoch: $row.sender_epoch, recipient_epoch: $row.recipient_epoch,
      attempt: $row.attempt, nonce: $row.nonce, route: $row.route,
      offer: IF $row.recipient = $actor { $row.offer; } ELSE { NONE; },
      offer_hash: $row.offer_hash, answer: IF $row.sender = $actor { $row.answer; } ELSE { NONE; },
      answer_hash: $row.answer_hash, expires_unix: time::unix($row.expires_at),
    };
  }), |$row| $row != NONE);
  RETURN { group: fn::group_control_view($room, $actor), signals: $rows };
} PERMISSIONS NONE;

-- 回执只在本次 actor、本次允许的操作及短有效期内可见。
-- 返回前重新核对状态/在线租约/群版本与双方代次；不把已撤回、已过期的信息当作新结果。
DEFINE FUNCTION OVERWRITE fn::group_control_view_current($actor: record<user>, $view: object) {
  IF session::ac() != 'participant' OR $actor != $auth.id OR !fn::signal_member_active($actor) OR !fn::workspace_writes_allowed() { RETURN false; };
  IF !type::is_object($view.group) OR !type::is_string($view.group.id) OR !fn::group_control_hex($view.group.id)
    OR !type::is_array($view.group.roster) OR array::len($view.group.roster) > 8
    OR !type::is_array($view.joined) OR array::len($view.joined) > 8
    OR ($view.outgoing != NONE AND (!type::is_array($view.outgoing) OR array::len($view.outgoing) > 7)) { RETURN false; };
  LET $room = SELECT * FROM ONLY type::record('native_group_room', $view.group.id);
  IF $room = NONE OR $room.expires_at <= time::now()
    OR array::find(fn::group_control_live($room), |$m| $m.member = $actor) = NONE { RETURN false; };
  LET $current = fn::group_control_view($room, $actor);
  RETURN $current.group = $view.group AND $current.revision = $view.revision AND $current.joined = $view.joined
    AND $current.own_state = $view.own_state AND $current.outgoing = $view.outgoing;
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_receipt_visible($actor: record<user>, $op: string, $receipt_value: any) {
  IF session::ac() != 'participant' OR $actor != $auth.id OR !fn::signal_member_active($actor) OR !fn::workspace_writes_allowed()
    OR !type::is_object($receipt_value) { RETURN false; };
  IF $op IN ['create', 'join', 'revoke'] {
    RETURN fn::group_control_view_current($actor, $receipt_value);
  };
  IF $op = 'sync' {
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
      IF $room = NONE OR $room.invite_until <= time::now() OR time::unix($room.invite_until) != $i.expires_unix
        OR fn::group_control_meta($room) != $i.group
        OR array::len(fn::group_control_live($room)) = 0 OR array::find($room.members, |$m| $m.member = $actor AND $m.state = 'pending') = NONE { RETURN false; };
    };
    FOR $g IN $receipt_value.groups {
      IF !type::is_object($g) { RETURN false; };
      IF $g.status != 'unavailable' AND !fn::group_control_view_current($actor, $g) { RETURN false; };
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
  IF $op IN ['join','reject','revoke','leave'] { RETURN fn::group_control_change($actor, $op, $input); };
  IF $op IN ['offer','answer'] { RETURN fn::group_control_sdp($actor, $op, $input); };
  IF $op = 'poll' { RETURN fn::group_control_poll($actor, $input); };
  THROW 'group:denied';
} PERMISSIONS NONE;

-- 一个 actor 每种操作最多一个2秒收据槽。所有授权判断与写入在同一事件事务内。
DEFINE TABLE OVERWRITE native_group_command SCHEMAFULL PERMISSIONS FOR select WHERE session::ac() = 'participant' AND actor = $auth.id AND expires_at > time::now() AND fn::group_control_receipt_visible(actor, op, receipt.value) FOR create, delete WHERE session::ac() = 'participant' AND actor = $auth.id AND fn::signal_member_active(actor) AND fn::workspace_writes_allowed() FOR update NONE;
DEFINE FIELD OVERWRITE actor ON native_group_command TYPE record<user> VALUE $auth.id;
DEFINE FIELD OVERWRITE op ON native_group_command TYPE string;
DEFINE FIELD OVERWRITE input ON native_group_command TYPE option<object> FLEXIBLE;
DEFINE FIELD OVERWRITE receipt ON native_group_command TYPE option<object> FLEXIBLE;
DEFINE FIELD OVERWRITE expires_at ON native_group_command TYPE datetime VALUE time::now() + 2s;
DEFINE INDEX OVERWRITE native_group_command_expiry ON native_group_command FIELDS expires_at;
DEFINE EVENT OVERWRITE native_group_command_gate ON native_group_command WHEN $event = 'CREATE' THEN {
  LET $actor = fn::group_control_actor();
  IF $after.id != type::record('native_group_command', [$actor, $after.op]) OR $after.receipt != NONE { THROW 'group:denied'; };
  LET $response = fn::group_control_dispatch($actor, $after.op, $after.input);
  UPDATE $after.id SET input = NONE, receipt = { value: $response };
};

DEFINE FUNCTION OVERWRITE fn::group_control_call($op: string, $input: object) {
  LET $actor = fn::group_control_actor();
  IF $op NOT IN ['sync','create','join','reject','revoke','leave','offer','answer','poll'] { THROW 'group:denied'; };
  LET $id = type::record('native_group_command', [$actor, $op]);
  DELETE $id;
  CREATE $id SET op = $op, input = $input;
  LET $result = SELECT VALUE receipt FROM ONLY $id;
  DELETE $id;
  IF $result = NONE { THROW 'group:conflict'; };
  RETURN $result.value;
} PERMISSIONS FULL;

DEFINE FUNCTION OVERWRITE fn::group_control_capability() {
  fn::group_control_actor();
  RETURN 'group_control_v1';
} PERMISSIONS FULL;

-- 仅维护会话使用；原会议 GC 事件和既有权限均不变。
DEFINE FUNCTION OVERWRITE fn::group_control_has_data() {
  RETURN array::len(SELECT VALUE id FROM native_group_online LIMIT 1) > 0
    OR array::len(SELECT VALUE id FROM native_group_room LIMIT 1) > 0
    OR array::len(SELECT VALUE id FROM native_group_inbox LIMIT 1) > 0
    OR array::len(SELECT VALUE id FROM native_group_create_key LIMIT 1) > 0
    OR array::len(SELECT VALUE id FROM native_group_rate LIMIT 1) > 0
    OR array::len(SELECT VALUE id FROM native_group_payload LIMIT 1) > 0
    OR array::len(SELECT VALUE id FROM native_group_command LIMIT 1) > 0;
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::group_control_gc() {
  -- root维护方只删127已过期临时控制行。不可写工作区不延长其物理保留；
  -- participant业务写权限和旧会议清理条件绝不因此恢复。
  LET $now = time::now();
  LET $online = SELECT VALUE id FROM native_group_online WHERE expires_at <= $now LIMIT 128;
  LET $rooms = SELECT VALUE id FROM native_group_room WHERE expires_at <= $now LIMIT 128;
  LET $inbox = SELECT VALUE id FROM native_group_inbox WHERE expires_at <= $now LIMIT 128;
  LET $keys = SELECT VALUE id FROM native_group_create_key WHERE expires_at <= $now LIMIT 128;
  LET $rates = SELECT VALUE id FROM native_group_rate WHERE expires_at <= $now LIMIT 128;
  LET $payloads = SELECT VALUE id FROM native_group_payload WHERE expires_at <= $now LIMIT 128;
  LET $commands = SELECT VALUE id FROM native_group_command WHERE expires_at <= $now LIMIT 128;
  DELETE $online WHERE expires_at <= $now;
  DELETE $rooms WHERE expires_at <= $now;
  DELETE $inbox WHERE expires_at <= $now;
  DELETE $keys WHERE expires_at <= $now;
  DELETE $rates WHERE expires_at <= $now;
  DELETE $payloads WHERE expires_at <= $now;
  DELETE $commands WHERE expires_at <= $now;
  RETURN array::max([array::len($online), array::len($rooms), array::len($inbox), array::len($keys), array::len($rates), array::len($payloads), array::len($commands)]) = 128;
} PERMISSIONS NONE;
