-- 持久「清理中」标记（老板终裁 2026-12-11）：手动 purge 的第一步打标，
-- 不自动过期、失败保留、重试幂等；续期单事务见到即拒。
-- 老板裁决（2026-12-11）：清理一旦开始只能继续直到完成——无中止动作，
-- 卡住就重调 test_kit_purge（幂等），因此不需要轮次/快照/租约。
DEFINE FIELD IF NOT EXISTS purge_in_progress ON TABLE test_subject TYPE option<bool>;
-- 078 的租约字段在终裁后无消费者，移除（IF EXISTS 幂等）。
REMOVE FIELD IF EXISTS ttl_claimed_by ON TABLE test_subject;
REMOVE FIELD IF EXISTS ttl_claimed_until ON TABLE test_subject;
REMOVE FIELD IF EXISTS purge_claimed_by ON TABLE test_subject;
REMOVE FIELD IF EXISTS purge_claimed_until ON TABLE test_subject;
