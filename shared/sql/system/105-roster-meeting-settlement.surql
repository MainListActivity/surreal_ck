-- Control-plane receipts for actual meeting starts and recoverable settlement.
DEFINE TABLE IF NOT EXISTS roster_meeting_settlement SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE roster_meeting_settlement TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS database ON TABLE roster_meeting_settlement TYPE string;
DEFINE FIELD IF NOT EXISTS meeting ON TABLE roster_meeting_settlement TYPE string;
DEFINE FIELD IF NOT EXISTS room ON TABLE roster_meeting_settlement TYPE option<string>;
DEFINE FIELD IF NOT EXISTS started_at ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS start_token ON TABLE roster_meeting_settlement TYPE option<string>;
DEFINE FIELD IF NOT EXISTS start_reserved_at ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS pending_room ON TABLE roster_meeting_settlement TYPE option<string>;
DEFINE FIELD IF NOT EXISTS bindings ON TABLE roster_meeting_settlement TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS archived_at ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS closed_at ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS closed_by ON TABLE roster_meeting_settlement TYPE option<string>;
DEFINE FIELD IF NOT EXISTS grace_cutoff ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS completed_at ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS lease_token ON TABLE roster_meeting_settlement TYPE option<string>;
DEFINE FIELD IF NOT EXISTS lease_until ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS next_check_at ON TABLE roster_meeting_settlement TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS attempts ON TABLE roster_meeting_settlement TYPE int DEFAULT 0;
DEFINE FIELD IF NOT EXISTS last_failure ON TABLE roster_meeting_settlement TYPE option<string>;
DEFINE FIELD IF NOT EXISTS last_alert_at ON TABLE roster_meeting_settlement TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS last_alert_stage ON TABLE roster_meeting_settlement TYPE option<string>;
DEFINE INDEX IF NOT EXISTS roster_meeting_settlement_due ON TABLE roster_meeting_settlement FIELDS next_check_at;
DEFINE INDEX IF NOT EXISTS roster_meeting_settlement_workspace ON TABLE roster_meeting_settlement FIELDS database;
DEFINE TABLE IF NOT EXISTS roster_meeting_settlement_attendee SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS settlement ON TABLE roster_meeting_settlement_attendee TYPE record<roster_meeting_settlement>;
DEFINE FIELD IF NOT EXISTS room ON TABLE roster_meeting_settlement_attendee TYPE string;
DEFINE FIELD IF NOT EXISTS pass ON TABLE roster_meeting_settlement_attendee TYPE string;
DEFINE FIELD IF NOT EXISTS generation ON TABLE roster_meeting_settlement_attendee TYPE int;
DEFINE FIELD IF NOT EXISTS joined_at ON TABLE roster_meeting_settlement_attendee TYPE datetime;


-- The ordinary write-state decision remains authoritative. The additional
-- deadline is derived from the current (or latest naturally expired) grant,
-- including the expired-trial case where the ordinary function has no grant.
DEFINE FUNCTION IF NOT EXISTS fn::roster_settlement_authority($workspace: record<workspace>) -> object {
  LET $state = fn::hosted_workspace_write_state($workspace);
  LET $normal = !$state.read_only AND !($state.hosted AND $workspace.applied_entitlement.service_mode = 'retention');
  IF $normal { RETURN { normal: true }; };
  LET $items = SELECT id, effective_from, effective_until, status, ended_reason,
      subscription.status AS source_status, subscription.trial_end AS trial_end,
      subscription.grace_until AS grace_until
    FROM quota_subscription_item WHERE workspace = $workspace AND status != 'scheduled'
      AND effective_from <= time::now() ORDER BY effective_from DESC, id DESC LIMIT 2;
  LET $item = $items[0];
  IF $item = NONE OR ($items[1] != NONE AND $item.effective_from = $items[1].effective_from)
    OR (!$state.trial AND !fn::is_hosted_workspace_item($item.id)) OR $item.ended_reason INSIDE ['refund', 'chargeback'] { RETURN { normal: false }; };
  IF ($item.status = 'active' AND $item.source_status NOTINSIDE ['active', 'trialing', 'past_due'])
    OR ($item.status = 'ended' AND $item.ended_reason NOTINSIDE ['expired', 'paddle_term_expired']) {
    RETURN { normal: false };
  };
  LET $deadline = IF $state.trial = true AND $item.trial_end != NONE
    AND ($item.effective_until = NONE OR $item.trial_end < $item.effective_until) { $item.trial_end }
    ELSE IF $item.source_status = 'past_due' AND $item.grace_until != NONE
    AND ($item.effective_until = NONE OR $item.grace_until < $item.effective_until) { $item.grace_until }
    ELSE { $item.effective_until };
  IF $deadline = NONE OR $deadline > time::now() { RETURN { normal: false }; };
  RETURN { normal: false, cutoff: $deadline };
} PERMISSIONS NONE;
