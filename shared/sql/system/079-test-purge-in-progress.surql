-- purge 持久进行态（079，老板终裁 2026-12-11）：手动 purge 开始前打 purge_in_progress
-- 标记（不自动过期、失败保留、重试幂等），续期事务内条件 UPDATE 见到即拒。
-- 078 的租约栅栏（purge_claimed_until）随自动 TTL 破坏性动作一并裁撤——自动 TTL
-- 不再停用/打标/删库，到期只发 ops_alert 由人手动 purge。

DEFINE FIELD IF NOT EXISTS purge_in_progress ON TABLE test_subject TYPE option<bool>;
-- 打标瞬间的名下库快照（dot 复核 2026-12-11）：中止清标前用它对照当前行与物理库目录，
-- 任一缺失即「删库进度不确定/不可逆」，禁止清标——只允许继续清理。
DEFINE FIELD IF NOT EXISTS purge_workspace_snapshot ON TABLE test_subject TYPE option<array<string>>;
-- 执行轮次与心跳（dot 复核 2026-12-11）：purge 开始前以条件 UPDATE 原子认领轮次——
-- 同一主体同时只有一个活跃轮次，重叠清理在认领处即拒。心跳随每个删除步骤推进；
-- 中止只允许对心跳已停滞（执行进程已死）的轮次，用带轮次条件的单条 UPDATE 原子清标，
-- 运行中的轮次条件不匹配、零写入。
DEFINE FIELD IF NOT EXISTS purge_round ON TABLE test_subject TYPE option<string>;
DEFINE FIELD IF NOT EXISTS purge_round_heartbeat ON TABLE test_subject TYPE option<datetime>;
REMOVE FIELD IF EXISTS purge_claimed_until ON TABLE test_subject;
REMOVE FIELD IF EXISTS purge_claimed_until ON TABLE workspace;
