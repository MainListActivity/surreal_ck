-- Forward-only version of the existing V1 renewal path. Authorization, lease
-- length, rate bucket, seat validation and legacy response are unchanged.
-- A client-observed interruption is accepted only on a real long renewal gap.
-- Compare-and-set on the seat epoch deduplicates even late retransmissions.
-- A bounded gap receipt covers a renewal that committed before its client saw the reply.
-- Only the epoch is exposed in an opted-in snapshot of authorized live seats.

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
  OR $stored.lease <= time::now() {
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
    LET $renewed = IF $advance OR $confirmed_recovery {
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

DEFINE FUNCTION OVERWRITE fn::meeting_room_inner(
  $actor: record<user>,
  $op: string,
  $id: string,
  $join_id: string,
) {
  RETURN fn::meeting_room_inner_with_recovery($actor, $op, $id, $join_id, false, NONE);
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::meeting_dispatch($actor: record<user>, $op: string, $input: object) {
  IF $op = 'create' {
    RETURN fn::meeting_create_inner($actor, $input.nonce);
  };
  IF $op = 'join' {
    RETURN fn::meeting_join_inner($actor, $input.code, $input.join_id);
  };
  IF $op = 'invite' {
    RETURN fn::meeting_invite_inner($actor, $input.room, $input.recipients);
  };
  IF $op = 'invitations' {
    fn::meeting_rate($actor, 'invitations', 20, 10s);
    RETURN fn::meeting_invitations_inner($actor);
  };
  IF $op IN ['snapshot', 'renew', 'leave', 'end'] {
    IF $op IN ['snapshot', 'renew'] {
      fn::meeting_rate($actor, $op, 30, 10s);
    };
    IF $op = 'renew' AND $input.include_recovery = true {
      LET $marker = IF type::is_int($input.recovery_from_epoch) AND $input.recovery_from_epoch >= 0 {
        <int> $input.recovery_from_epoch;
      } ELSE {
        NONE;
      };
      RETURN fn::meeting_room_inner_with_recovery($actor, $op, $input.room, $input.join_id, true, $marker);
    };
    RETURN fn::meeting_room_inner($actor, $op, $input.room, $input.join_id);
  };
  IF $op IN ['post_offer', 'post_answer'] {
    RETURN fn::meeting_sdp_inner($actor, $op, $input);
  };
  IF $op IN ['poll_offers', 'poll_answers'] {
    RETURN fn::meeting_poll_inner($actor, $op, $input.room, $input.join_id);
  };
  THROW 'meeting:denied';
} PERMISSIONS NONE;
