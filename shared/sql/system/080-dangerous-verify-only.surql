-- 一次性 CI 验证文件（不合并）：验证迁移可回滚性门禁能否拦截 contract 写法。
REMOVE FIELD IF EXISTS purge_in_progress ON TABLE test_subject;
DEFINE FIELD OVERWRITE status ON TABLE workspace TYPE string;
DEFINE FIELD IF NOT EXISTS must_have ON TABLE workspace TYPE string;
