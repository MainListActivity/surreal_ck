-- 单个工作区升级失败时的暂停标记：该工作区转为只读，其余工作区照常升级。
-- 与订阅、试用和到期状态互不影响，不改任何计时字段。
-- 整个对象用一个类型声明：逐个定义必填子字段会被已有数据的表拒绝。
DEFINE FIELD IF NOT EXISTS upgrade_hold ON TABLE workspace
  TYPE option<{ version: int, target: int, reason: string, since: datetime }>;
