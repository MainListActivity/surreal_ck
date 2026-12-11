-- 幂等保存（2026-12-11 批准方案返工）：saveId 键绑主体+会话推导确定性行 id，
-- 同键重放需比对请求摘要——同内容回原结果、异内容拒绝（绝不静默覆盖）。
DEFINE FIELD IF NOT EXISTS save_digest ON TABLE resource_item TYPE option<string>;
