-- 仅受理和撤回。不允许这里改变工作区、身份或对象生命周期。
DEFINE FIELD IF NOT EXISTS exit_subject ON TABLE privacy_request TYPE option<string>;
DEFINE FIELD IF NOT EXISTS exit_workspace ON TABLE privacy_request TYPE option<record<workspace>>;
DEFINE FIELD IF NOT EXISTS exit_cooling_days ON TABLE privacy_request TYPE option<int>;
DEFINE FIELD IF NOT EXISTS exit_withdrawn_at ON TABLE privacy_request TYPE option<datetime>;
DEFINE TABLE IF NOT EXISTS exit_intake_slot SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS latest ON TABLE exit_intake_slot TYPE record<privacy_request>;
