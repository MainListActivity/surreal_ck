BEGIN;
LET $matched_invite = (SELECT VALUE id FROM $invite
  WHERE idempotency_key = $key AND operator_subject = $operator AND workspace_slug = $original
    AND idp_user_id = $user AND test_kit_managed = true AND test_kit_cancellation_token != NONE
    AND test_kit_adopted_at = NONE AND test_kit_purged_at = NONE
    AND execution = NONE AND execution_until = NONE AND repair_workspace = NONE
    AND status = "failed"
    AND error_code INSIDE ["invite-interrupted", "invite-provisioning-workspace-provisioning-repair-required"])[0];
IF $matched_invite = NONE OR $original = $quarantine OR $current NOT IN [$original, $quarantine] {
  THROW "legacy-test-kit-invitation-not-verified";
};
LET $isolated = (UPDATE $workspace SET slug = $quarantine
  WHERE slug = $current AND db_name = $database AND owner_subject = $user
    AND status INSIDE ["provisioning", "provisioning_error"]
    AND provisioning_stage = "reserved" AND provisioning_operation = NONE
  RETURN VALUE id)[0];
IF $isolated = NONE { THROW "legacy-test-kit-workspace-not-verified"; };
UPDATE $matched_invite SET repair_workspace = $isolated,
  error_code = "invite-provisioning-workspace-provisioning-repair-required",
  error_message = NONE;
COMMIT;
