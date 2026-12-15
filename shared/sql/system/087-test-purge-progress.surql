-- purge 进度定位（087）：手动 purge 一旦开始，持久记录当前步骤与最近一次失败。
-- 成功删除 test_subject 行时这些字段随行消亡；失败保留供告警与人工续跑定位。

DEFINE FIELD IF NOT EXISTS purge_step ON TABLE test_subject TYPE option<string>;
DEFINE FIELD IF NOT EXISTS purge_error ON TABLE test_subject TYPE option<string>;
DEFINE FIELD IF NOT EXISTS purge_updated_at ON TABLE test_subject TYPE option<datetime>;
