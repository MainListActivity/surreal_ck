DEFINE FIELD IF NOT EXISTS test_kit_recovery_input ON TABLE ops_invitation TYPE option<object> FLEXIBLE READONLY;
DEFINE FIELD IF NOT EXISTS test_kit_recovery_attempts ON TABLE ops_invitation TYPE option<int>;
DEFINE FIELD IF NOT EXISTS test_kit_recovery_failed ON TABLE ops_invitation TYPE option<bool>;
DEFINE FIELD IF NOT EXISTS test_kit_recovery_blocked ON TABLE ops_invitation TYPE option<string>;
