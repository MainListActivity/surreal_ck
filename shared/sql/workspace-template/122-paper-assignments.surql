-- An intake-only member remains scoped after the last task is withdrawn.
DEFINE TABLE IF NOT EXISTS claim_paper_clerk SCHEMAFULL
  PERMISSIONS FOR select WHERE session::ac()="participant" AND member=$auth.id
    FOR create, update, delete NONE;
DEFINE FIELD IF NOT EXISTS member ON claim_paper_clerk TYPE record<user> READONLY;
DEFINE INDEX IF NOT EXISTS clerk_member ON claim_paper_clerk FIELDS member UNIQUE;
DEFINE FUNCTION OVERWRITE fn::paper_team_access() -> bool {
  IF session::ac() != "participant" { RETURN true; };
  RETURN (SELECT id FROM claim_paper_clerk WHERE member=$auth.id LIMIT 1) = [];
} PERMISSIONS FULL;

DEFINE TABLE IF NOT EXISTS claim_paper_task SCHEMAFULL
  PERMISSIONS FOR select WHERE session::ac()="participant" AND fn::record_member_active()
    AND $auth.is_admin=false AND member=$auth.id AND actor=$auth.subject AND state="open"
    FOR create, update, delete NONE;
DEFINE FIELD IF NOT EXISTS roster ON claim_paper_task TYPE record<creditor_roster> READONLY;
DEFINE FIELD IF NOT EXISTS member ON claim_paper_task TYPE record<user> READONLY;
DEFINE FIELD IF NOT EXISTS actor ON claim_paper_task TYPE string READONLY;
DEFINE FIELD IF NOT EXISTS creditor ON claim_paper_task TYPE string READONLY;
DEFINE FIELD IF NOT EXISTS identity_code ON claim_paper_task TYPE string READONLY;
DEFINE FIELD IF NOT EXISTS assigned_by ON claim_paper_task TYPE string READONLY;
DEFINE FIELD IF NOT EXISTS assigned_at ON claim_paper_task TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS state ON claim_paper_task TYPE string ASSERT $value IN ["open","withdrawn","done"];
DEFINE FIELD IF NOT EXISTS closed_at ON claim_paper_task TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS closed_by ON claim_paper_task TYPE option<string>;
DEFINE FIELD IF NOT EXISTS touched_at ON claim_paper_task TYPE datetime VALUE time::now();
DEFINE INDEX IF NOT EXISTS paper_task_member ON claim_paper_task FIELDS member,state;
DEFINE INDEX IF NOT EXISTS paper_task_roster ON claim_paper_task FIELDS roster,state;
DEFINE FIELD IF NOT EXISTS paper_task ON claim_submission TYPE option<record<claim_paper_task>> READONLY PERMISSIONS NONE;

-- Serialize assignment, withdrawal and intake on a per-roster record.
DEFINE TABLE IF NOT EXISTS claim_paper_slot SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS task ON claim_paper_slot TYPE record<claim_paper_task>;
DEFINE FIELD IF NOT EXISTS touched_at ON claim_paper_slot TYPE datetime VALUE time::now();

DEFINE EVENT OVERWRITE paper_task_guard ON claim_paper_task THEN {
  IF $event = "DELETE" OR $before.state IN ["done","withdrawn"] { THROW "paper-conflict"; };
  IF $event = "CREATE" OR $after.state = "withdrawn" {
    LET $u = fn::current_user();
    IF session::ac() != "admin" OR $u.is_admin != true OR $u.disabled_at != NONE
      OR !fn::workspace_writes_allowed() { THROW "paper-conflict"; };
    IF $event = "CREATE" {
      LET $r = $after.roster;
      LET $m = $after.member;
      IF $after.state!="open" OR $after.assigned_by!=$u.subject OR $m.kind!="human"
        OR $m.is_admin!=false OR $m.subject!=$after.actor OR $m.disabled_at!=NONE
        OR $r.name!=$after.creditor OR $r.identity_code!=$after.identity_code
        OR $r.employee_claim_id!=NONE OR $r.transfer_identity_pending=true
        OR (SELECT id FROM claim_submission WHERE roster_id=$r AND
          (status!="draft" OR paper_task=NONE OR paper_actor!=$after.actor OR identity_code!=$r.identity_code) LIMIT 1)!=[] {
        THROW "paper-conflict";
      };
      INSERT INTO claim_paper_clerk {member:$m} ON DUPLICATE KEY UPDATE member=member;
    } ELSE {
      IF $after.closed_by!=$u.subject OR $after.closed_at=NONE { THROW "paper-conflict"; };
      LET $slot = type::record("claim_paper_slot",record::id($after.roster));
      UPDATE $slot SET touched_at=time::now() WHERE task=$after.id;
    };
  };
};
DEFINE EVENT OVERWRITE paper_task_intake ON claim_submission
  WHEN $after.paper_task!=NONE AND ($event="CREATE" OR $before.status="draft") THEN {
  LET $r = $after.roster_id;
  LET $slot = type::record("claim_paper_slot",record::id($r));
  LET $t = $slot.task;
  IF ($event="CREATE" AND $after.paper_task!=$t) OR $t.state!="open" OR $t.roster!=$r OR $t.actor!=$after.paper_actor
    OR $t.member.subject!=$t.actor OR $t.member.disabled_at!=NONE OR $t.member.is_admin!=false
    OR $t.identity_code!=$r.identity_code OR $t.creditor!=$r.name OR $r.transfer_identity_pending=true
    OR !fn::workspace_writes_allowed() { THROW "paper-conflict"; };
  UPDATE $slot SET touched_at=time::now();
  IF $after.status="submitted" {
    UPDATE $t SET state="done",closed_by=$after.paper_actor,closed_at=time::now();
  };
};


-- A filing started through another channel also takes the roster slot.
DEFINE EVENT OVERWRITE paper_task_alternate ON claim_submission WHEN $event="CREATE" AND $after.paper_task=NONE THEN {
  LET $slot = type::record("claim_paper_slot",record::id($after.roster_id));
  IF $slot.task.state="open" {
    LET $t = $slot.task;
    UPDATE $slot SET touched_at=time::now();
    UPDATE $t SET state="done",closed_at=time::now();
  };
};
