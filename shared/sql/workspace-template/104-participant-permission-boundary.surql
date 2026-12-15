DEFINE FUNCTION OVERWRITE fn::record_member_active() -> bool {
  LET $member_access = session::ac();
  IF $member_access NOTINSIDE ['participant', 'employee'] {
    RETURN true;
  };
  RETURN record::tb($auth) = 'user' AND $auth.disabled_at = NONE AND (
    ($member_access = 'participant' AND $auth.kind = 'human')
    OR ($member_access = 'employee' AND $auth.kind = 'virtual' AND $auth.virtual_profile.status = 'active')
  );
} PERMISSIONS FULL;

ALTER FIELD employee ON TABLE employee_token_usage PERMISSIONS FOR select, create FULL FOR update NONE;
ALTER FIELD employee ON TABLE employee_window PERMISSIONS FOR select, create FULL FOR update NONE;
ALTER FIELD employee ON TABLE employee_effect PERMISSIONS FOR select, create FULL FOR update NONE;

ALTER FIELD supplement_fee_status ON TABLE claim_submission PERMISSIONS
  FOR select WHERE session::ac() != 'roster_meeting_gateway' FOR create, update NONE;
ALTER FIELD supplement_fee_note ON TABLE claim_submission PERMISSIONS
  FOR select WHERE session::ac() != 'roster_meeting_gateway' FOR create, update NONE;
ALTER FIELD voting_settings ON TABLE roster_meeting PERMISSIONS
  FOR select WHERE fn::is_roster_meeting_gateway() FOR create, update NONE;
