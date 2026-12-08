-- 显示名与案件币种都是可选元数据；保留已有工作簿、业务表和金额。
DEFINE FIELD IF NOT EXISTS label_en ON TABLE workbook_template TYPE option<string>;
DEFINE FIELD IF NOT EXISTS description_en ON TABLE workbook_template TYPE option<string>;
DEFINE FIELD IF NOT EXISTS default_name_en ON TABLE workbook_template TYPE option<string>;

-- 既有行漂移修复必须先于任何 UPDATE：SurrealDB 对 UPDATE 做全行类型强制，
-- 016 之前写入的行缺少后加的带 DEFAULT 字段时按 NONE 校验，再小的 UPDATE 也会失败
-- （生产证据：workbook_template 行 quick_tasks 缺失，"Expected `array` but found `NONE`"
-- 导致 ws_d286c8bca83d 迁移中止、发布桥接无法启动）。?? 合流对健康行是幂等 no-op。
UPDATE workbook_template SET
  quick_tasks = quick_tasks ?? [],
  sheet_defs = sheet_defs ?? [],
  column_defs = column_defs ?? [],
  builtin = builtin ?? false,
  sort_order = sort_order ?? 0;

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
