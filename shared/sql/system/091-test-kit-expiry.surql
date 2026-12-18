-- 仅新开通的 test-kit 行写期限；已约定的存量到期日不迁移。
DEFINE FIELD IF NOT EXISTS test_kit_ttl_hours ON ops_invitation TYPE option<int>
  ASSERT $value = NONE OR ($value >= 1 AND $value <= 48);

-- 独立日认领和主体租约；不得复用用户手动 purge 的认领。
DEFINE TABLE IF NOT EXISTS test_kit_expiry_day SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS started_at ON test_kit_expiry_day TYPE datetime;
DEFINE FIELD IF NOT EXISTS completed_at ON test_kit_expiry_day TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS processed ON test_kit_expiry_day TYPE option<int>;
DEFINE FIELD IF NOT EXISTS failed ON test_kit_expiry_day TYPE option<int>;
DEFINE FIELD IF NOT EXISTS expiry_claim ON test_subject TYPE option<string>;
