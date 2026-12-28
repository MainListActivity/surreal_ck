-- 新退休流程保存稳定因果标记；旧员工不推断、回填或改动。
DEFINE FIELD IF NOT EXISTS virtual_profile.retirement_id ON TABLE user TYPE option<string> PERMISSIONS FOR select FULL FOR create, update NONE;
DEFINE FIELD IF NOT EXISTS virtual_profile.retirement_source ON TABLE user TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE ['provisioning', 'active', 'paused']
  PERMISSIONS FOR select FULL FOR create, update NONE;
-- 收据只包含已核实的阶段结果，不能作为登录凭据使用。
DEFINE TABLE IF NOT EXISTS employee_retirement_receipt SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS employee ON TABLE employee_retirement_receipt TYPE record<user>;
DEFINE FIELD IF NOT EXISTS retirement_id ON TABLE employee_retirement_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS source ON TABLE employee_retirement_receipt TYPE string
  ASSERT $value INSIDE ['provisioning', 'active', 'paused'];
DEFINE FIELD IF NOT EXISTS outcome ON TABLE employee_retirement_receipt TYPE string
  ASSERT $value INSIDE ['rotated', 'absent'];
DEFINE FIELD IF NOT EXISTS verified_at ON TABLE employee_retirement_receipt TYPE datetime;
