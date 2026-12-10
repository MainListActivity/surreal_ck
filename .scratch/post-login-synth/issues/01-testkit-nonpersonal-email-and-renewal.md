# test-kit 支持非个人内部邮箱 + 合成监控账号续期/豁免

Status: needs-triage

## 背景

登录后合成监控（`.github/workflows/post-login-synth.yml`）的 QA 账号由 test-kit 开通。
当前 test-kit 规则的 emailPattern 只允许老板个人 Gmail 的 `+` 别名
（`yyx6953119[+][a-z0-9-]{1,40}@gmail[.]com`），这带来两个结构性问题：

1. **个人身份绑定**：重置密码、通知邮件都进老板个人邮箱。合成监控是基础设施，
   不应绑在个人身份上。老板已明确不接受此为长期方案（2026-12-10），接受为过渡。
2. **30 天静默到期**：test-kit ttlDays=30 由 reaper 回收，无续期/豁免 API
   （工具仅 provision/list/status/purge/add_member）。监控账号 2027-01-09 到期后
   登录失败——告警本身能提醒，但每 30 天人工重开+更新 secret 是持续性 toil。

## 要求（跨团队，需 dbe/公司系统配合）

- test-kit 支持非个人内部邮箱域（如 `qa-*@maplayer.top` 或 `.invalid` 内部域），
  放宽 emailPattern 或加域白名单机制
- 合成监控类长期账号的续期或豁免机制（renew API、reaper 豁免标记均可）
- 完成期限：**2027-01-09 当前账号到期前**

## 过渡方案（已实施，监控不阻塞）

账号 `yyx6953119+qa-synthmon@gmail.com`（工作区 qa-synth），凭据由老板本机钥匙串持有、
GitHub secret 配置。到期前若本 issue 未闭环，监控会因登录失败告警，
届时人工重开账号并更新 secret。

## Comments

- 2026-12-10 登记：dot/老板复核结论，gmail 别名为 test-kit 过渡规则下接受的临时方案。
