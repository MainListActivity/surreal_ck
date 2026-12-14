DEFINE FIELD IF NOT EXISTS test_kit_cancel_attempt_count ON ops_invitation TYPE option<int>;
DEFINE FIELD IF NOT EXISTS test_kit_cancel_next_attempt_at ON ops_invitation TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS test_kit_cancel_state ON ops_invitation TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE ["cancelled", "disabled", "failed"];
DEFINE FIELD IF NOT EXISTS test_kit_cancel_error ON ops_invitation TYPE option<string>;
