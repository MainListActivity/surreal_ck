-- 清理早期非用户会话写入的 chat_delivery 孤儿行。生产证据（ws_d286c8bca83d，老板裁定删除）：
-- 3 行 owner_user IS NONE、status="running"、无 created_at、无 envelope，对任何用户不可见
-- （SELECT 权限要求 owner_user = fn::current_user()）且永远不会完成。
--
-- 收窄条件三元组缺一不可：owner_user IS NONE 但已有 created_at/envelope 或已终态的行
-- 形态不同，仍属人工裁定类，不在本迁移范围内。
--
-- >>preflight-repair-begin
-- 本块由发布前漂移预检幂等执行（扫描前），解决「修复在迁移里、预检先于迁移」的死锁；
-- 语句本身幂等（收窄 DELETE 重复执行为 no-op），迁移体再次执行同样 no-op。
-- 表存在守卫：fork 对不存在表的 DELETE 直接报错（实测），残缺状态库（修复重放等）
-- 可能没有 chat_delivery；正常迁移流中 048 必先于 094 建表，此处 IF NOT EXISTS 为 no-op。
DEFINE TABLE IF NOT EXISTS chat_delivery SCHEMAFULL;
DELETE FROM chat_delivery WHERE owner_user IS NONE AND status = "running" AND created_at IS NONE;
-- >>preflight-repair-end
