// Only interpolate inside the final purge transaction, before removing the
// verified personal account. Claims and jobs have no independent origin field.
export const purgeTestKitTrial = `
  IF string::starts_with($origin ?? "", "test-kit:") AND
     array::len((SELECT id FROM test_subject WHERE subject=$trialSubject AND origin=$origin AND purge_in_progress=true))=1 {
    LET $trialAccounts = (SELECT VALUE id FROM billing_account
      WHERE id IN $bids AND kind="personal" AND account_key=$personal AND account_key=("personal:" + $trialSubject));
    LET $approved = (SELECT VALUE billing_account FROM pro_trial_eligibility
      WHERE billing_account IN $trialAccounts AND approved_by="test-kit");
    IF array::len($approved)=1 {
      LET $trialClaims = (SELECT VALUE id FROM pro_trial_claim WHERE subject=$trialSubject AND billing_account IN $approved);
      DELETE pro_trial_slot WHERE billing_account IN $approved AND current_claim IN $trialClaims;
      DELETE pro_trial_job WHERE subject=$trialSubject AND account_key=$personal;
      DELETE pro_trial_claim WHERE id IN $trialClaims;
      DELETE pro_trial_eligibility WHERE billing_account IN $approved AND approved_by="test-kit";
    };
  };
`;
