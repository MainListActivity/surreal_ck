Status: needs-info

# 04 · 首批云模块：AWS、Google Cloud、Azure、阿里云

依赖：02、03

**目标**：每家云完成“授权 → 预检 → 价格预估 → 开通 → 收尾 → 回滚”，输出统一契约（PRD §4），交给 02 的 SSH 部署器。

## 范围

1. 授权方式：AWS 跨账号角色 + External ID（CloudFormation 快速创建链接）；GCP 服务账号模拟（Cloud Shell 脚本）；Azure 多租户应用 + 资源组级角色；阿里云 RAM 角色 AssumeRole。
2. 预检：拒绝根账号；按公布策略逐项 dry-run；vCPU / IP 配额；地域可用。
3. OpenTofu 模块：网络、安全组（22 只对生产出口 IP）、实例、固定 IP、磁盘、存储桶；全部打 `maplayer-order` 标签；state 加密存放在交付服务目录。
4. 收尾：删 22 端口规则、删我方公钥、提示客户撤销角色并提供一键撤销命令。
5. 回滚：按标签删除本单全部资源，回读确认零残留。

## 验收标准

- [ ] 四家云各在测试账号上完成一次全流程与一次回滚。 _阻塞：需四家云测试账号凭证（跨团队/授权级依赖），无决策文档答案，不自行决定。_
- [ ] 收尾后我方凭证无法再访问该账户。 _阻塞：同上，依赖四家云测试账号与凭证回收流程。_

## Comments

- #446 已合入 `deployer/src/cloud/{aws,gcp,azure,aliyun}.ts` 及对应 OpenTofu 模块。#453 的 `deployer/acceptance/delivery-dry-run.integration.test.ts` 使用假云和假主机覆盖成功交接、凭证擦除及失败回滚。
- 待老板指定四家云各自的隔离测试账号、项目或订阅，并确认操作人、预算和验收窗口。经授权的交付负责人按 #446 逐家记录一张成功订单、一张回滚订单、资源零残留及撤权后无法继续访问的回执。
