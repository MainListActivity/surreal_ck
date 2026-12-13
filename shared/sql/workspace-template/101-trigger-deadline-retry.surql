-- deadline 取消重试：看门狗（window-lease-expired）中止是平台自身原因而非
-- 业务失败。runtime 在该类中止且零 committed effect 时把触发回可认领态
-- 重试：last_cancel_reason 记录中止来源（供上限报错的最后原因），
-- run_generation 单调递增——终态 run 不可复用，每次重试换代 run_id
-- （er-<trigger>-g<generation>），storage 里各代快照互不覆盖。

DEFINE FIELD IF NOT EXISTS last_cancel_reason ON TABLE employee_trigger TYPE option<string>;
DEFINE FIELD IF NOT EXISTS run_generation ON TABLE employee_trigger TYPE option<int> DEFAULT 0;
