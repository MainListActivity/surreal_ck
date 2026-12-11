-- purge 持久进行态（079，老板终裁 2026-12-11）：手动 purge 开始前打 purge_in_progress
-- 标记（不自动过期、失败保留、重试幂等），续期事务内条件 UPDATE 见到即拒。
-- 078 的租约栅栏（purge_claimed_until）随自动 TTL 破坏性动作一并裁撤——自动 TTL
-- 不再停用/打标/删库，到期只发 ops_alert 由人手动 purge。

DEFINE FIELD IF NOT EXISTS purge_in_progress ON TABLE test_subject TYPE option<bool>;
REMOVE FIELD IF EXISTS purge_claimed_until ON TABLE test_subject;
REMOVE FIELD IF EXISTS purge_claimed_until ON TABLE workspace;
