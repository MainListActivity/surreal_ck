-- 成员清理范围单独持久化（已有物理库清单不变）。缺少历史证据保持 NONE。
DEFINE FIELD IF NOT EXISTS purge_member_manifest ON TABLE test_subject TYPE option<array<object>>;
-- 4.0 兼容级别下已有记录必须允许 NONE；应用严格核对新清单各项必有合法引用和库名。
DEFINE FIELD IF NOT EXISTS purge_member_manifest.*.ref ON TABLE test_subject TYPE option<string>;
DEFINE FIELD IF NOT EXISTS purge_member_manifest.*.database ON TABLE test_subject TYPE option<string>;
DEFINE FIELD IF NOT EXISTS test_kit_member_cleanup_at ON TABLE ops_invitation TYPE option<datetime>;
