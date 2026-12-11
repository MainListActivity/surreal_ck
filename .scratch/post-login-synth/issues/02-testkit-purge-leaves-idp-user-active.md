# test-kit purge 不注销 IdP 用户——已 purge 账号仍可登录

Status: needs-triage

## 背景

2026-12-10 生产实证（surreal-ck P0 安全响应期间）：对 probe 账号 `qa-wsprobe1`（subject 0c8b119b-…）执行 test_kit_purge（workspacesPurged=1 读回）后，用其密码登录生产**仍然成功**，落在「还没有工作区」首页。即 purge 删除了 workspace 与 test-kit 登记，但 IdP（ma_hono）用户本体保持激活、密码凭证继续有效。

## 影响

- 凭据轮换语义不成立：泄露后 purge 账号并不能真正切断该密码的登录能力——只是登录后没有工作区。若后续任何流程按邮箱把成员资格绑定给该用户（add_member 首次登录绑定机制），被 purge 主体可重新获得数据面访问。
- 本次 P0 轮换（qa-synthmon → qa-synthmon3）的实际防护依赖「旧密码无处可填」，但旧 IdP 用户仍然存活，属于残留风险面。
- 合成监控排障误判：用已 purge 凭据登录「成功但无工作区」，与「正确账号工作区缺失」无法区分（本次花了数小时定位）。

## 期望

purge 应在 IdP 侧禁用/删除用户（或吊销其全部会话与密码凭证），读回验证登录失败。30 天 reaper 回收同理。

## 证据

- probe 实验：purge 读回 workspacesPurged=1 后，playwright 生产登录 qa-wsprobe1 成功，页面「还没有工作区」（2026-12-10 ~21:00 UTC）
- 同期 qa-synthmon3 数据层全部正确（workspace active、user_workspace_index 绑定正确、quota runtime ready）——证明「无工作区」症状来自登录主体无绑定，而非数据缺失
