DEFINE TABLE IF NOT EXISTS marketing_trial_request SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS organization ON marketing_trial_request TYPE string;
DEFINE FIELD IF NOT EXISTS contact_name ON marketing_trial_request TYPE string;
DEFINE FIELD IF NOT EXISTS contact ON marketing_trial_request TYPE string;
DEFINE FIELD IF NOT EXISTS scenes ON marketing_trial_request TYPE array<string>;
DEFINE FIELD IF NOT EXISTS page ON marketing_trial_request TYPE string;
DEFINE FIELD IF NOT EXISTS received_at ON marketing_trial_request TYPE datetime READONLY;
DEFINE FIELD IF NOT EXISTS expires_at ON marketing_trial_request TYPE datetime READONLY;
DEFINE INDEX IF NOT EXISTS marketing_trial_request_expiry ON marketing_trial_request COLUMNS expires_at;
