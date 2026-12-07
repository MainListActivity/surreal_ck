-- csp_report_aggregate：CSP Report-Only 违规报告的隐私保护聚合。
-- 只按 host + directive + blocked_uri 计数；blocked_uri 在写入前已由服务端裁剪为
-- inline/eval/self 等固定类别或 URL origin，不保存路径、查询串、片段、sample、原文 policy、
-- IP、账号、文档路径或任何用户标识。expires_at 由写入端滑动设置；过期行由写入/查询路径和
-- origin 的 legal-retention 周期任务清理，保留期有上限。

DEFINE TABLE IF NOT EXISTS csp_report_aggregate SCHEMAFULL PERMISSIONS NONE;

DEFINE FIELD IF NOT EXISTS host ON TABLE csp_report_aggregate TYPE string
  ASSERT $value != NONE AND string::len($value) <= 253;
DEFINE FIELD IF NOT EXISTS directive ON TABLE csp_report_aggregate TYPE string
  ASSERT $value != NONE AND string::len($value) <= 64;
DEFINE FIELD IF NOT EXISTS blocked_uri ON TABLE csp_report_aggregate TYPE string
  ASSERT $value != NONE AND string::len($value) <= 256;
DEFINE FIELD IF NOT EXISTS count ON TABLE csp_report_aggregate TYPE int
  ASSERT $value >= 1;
DEFINE FIELD IF NOT EXISTS first_seen_at ON TABLE csp_report_aggregate TYPE datetime;
DEFINE FIELD IF NOT EXISTS last_seen_at ON TABLE csp_report_aggregate TYPE datetime;
DEFINE FIELD IF NOT EXISTS expires_at ON TABLE csp_report_aggregate TYPE datetime;
DEFINE INDEX IF NOT EXISTS csp_report_aggregate_key ON TABLE csp_report_aggregate COLUMNS host, directive, blocked_uri UNIQUE;
