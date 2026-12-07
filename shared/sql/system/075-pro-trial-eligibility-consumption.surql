DEFINE FIELD IF NOT EXISTS consumed_at ON pro_trial_eligibility TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS consumed_workspace ON pro_trial_eligibility TYPE option<record<workspace>>;
DEFINE FIELD IF NOT EXISTS regranted_at ON pro_trial_eligibility TYPE option<datetime>;
