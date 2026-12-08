-- 显示名与案件币种都是可选元数据；保留已有工作簿、业务表和金额。
DEFINE FIELD IF NOT EXISTS label_en ON TABLE workbook_template TYPE option<string>;
DEFINE FIELD IF NOT EXISTS description_en ON TABLE workbook_template TYPE option<string>;
DEFINE FIELD IF NOT EXISTS default_name_en ON TABLE workbook_template TYPE option<string>;

-- 旧库可能是在 012/016 引入数组字段前创建的模板行：schema 默认值不回填
-- 既有行。这里先把本次会触碰的内置模板数组字段补成合法空数组；否则只补
-- 显示名也会触发整行 coerce，并因 quick_tasks/sheet_defs 仍是 NONE 让启动迁移失败。
UPDATE workbook_template SET
  sheet_defs = sheet_defs ?? [],
  quick_tasks = quick_tasks ?? []
WHERE builtin = true
  AND key IN ["bankruptcy-claims", "case", "entity", "compliance", "diligence", "asset"]
  AND (sheet_defs = NONE OR quick_tasks = NONE);

-- 仅补齐未改名的内置模板，保留管理员已经配置的英文显示名。
UPDATE workbook_template SET
  label_en = label_en ?? "Bankruptcy claims management",
  description_en = description_en ?? "Track creditors, claim filings and review progress in one workbook",
  default_name_en = default_name_en ?? "Bankruptcy claims register"
  WHERE builtin = true AND key = "bankruptcy-claims" AND label = "破产债权管理";

UPDATE workbook_template SET
  label_en = label_en ?? "Case management",
  description_en = description_en ?? "Track litigation and insolvency cases",
  default_name_en = default_name_en ?? "Untitled case register"
  WHERE builtin = true AND key = "case" AND label = "案件管理";

UPDATE workbook_template SET
  label_en = label_en ?? "Entity tracking",
  description_en = description_en ?? "Track organizations, individuals and relationships",
  default_name_en = default_name_en ?? "Untitled entity register"
  WHERE builtin = true AND key = "entity" AND label = "实体追踪";

UPDATE workbook_template SET
  label_en = label_en ?? "Compliance",
  description_en = description_en ?? "Track compliance matters and risks",
  default_name_en = default_name_en ?? "Untitled compliance register"
  WHERE builtin = true AND key = "compliance" AND label = "合规";

UPDATE workbook_template SET
  label_en = label_en ?? "Due diligence",
  description_en = description_en ?? "Organize due diligence checklists and supporting materials",
  default_name_en = default_name_en ?? "Untitled due diligence register"
  WHERE builtin = true AND key = "diligence" AND label = "尽调";

UPDATE workbook_template SET
  label_en = label_en ?? "Assets",
  description_en = description_en ?? "Track assets and their disposition",
  default_name_en = default_name_en ?? "Untitled asset register"
  WHERE builtin = true AND key = "asset" AND label = "资产";

DEFINE FIELD IF NOT EXISTS currency_code ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[A-Z]{3}$');
