-- 106 先提交字段回填，再单独建索引。
-- 公司 fork 禁止在包含 MIGRATE EXISTING ROWS 的同一迁移事务里从已提交行建索引。
DEFINE INDEX IF NOT EXISTS workbook_lifecycle ON TABLE workbook COLUMNS lifecycle;
