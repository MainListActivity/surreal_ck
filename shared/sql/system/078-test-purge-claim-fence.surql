-- purge 认领栅栏（078）：test_subject / workspace 的 TTL 清理与续期互斥。
-- reaper 选中候选后先条件UPDATE 取得持久认领（仍在清理窗口内才算数）；
-- 续期用条件UPDATE 拒绝已被认领的主体/工作区。两侧都是单语句原子条件更新，
-- 消解「选中后、删除前被续期」的竞态（2026-12-10 dot 复核阻断项）。

DEFINE FIELD IF NOT EXISTS purge_claimed_until ON TABLE test_subject TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS purge_claimed_until ON TABLE workspace TYPE option<datetime>;
