# Paddle 正式收款切换清单

Status: 草稿（2026-12-04）。沙箱阶段完成后逐项打勾；任何一项未满足，不切正式环境。
关联：[PRICING.md](PRICING.md) §6、[决策记录](../product-decisions.md) D2、D3、D19、D20、A1–A3、[营销站 04](../marketing-multi-region/issues/04-pricing-and-checkout-entry.md)。

## 阶段 0：沙箱已就绪（12-03 完成）

- [x] 沙箱 API key（`surreal-ck-server`，90 天有效期，**到期日约 2027-03-03，需提前轮换**）→ `ORIGIN_ENV_PADDLE_API_KEY`
- [x] 沙箱通知目标 `https://l.maplayer.top/api/billing/paddle/webhook`，21 个事件 → `ORIGIN_ENV_PADDLE_WEBHOOK_SECRET`
- [x] 沙箱客户端 token（`test_` 前缀）→ `PUBLIC_PADDLE_CLIENT_TOKEN`；`PADDLE_ENVIRONMENT=sandbox`
- [x] 正式后台已提交域名审核 `maplayer.top`（12-03，In review）

## 阶段 1：沙箱端到端（Claude 负责）

- [x] webhook 接收端上线：签名校验、按 `event_id` 幂等、交易 / 订阅状态表（#414，12-04 09:04 部署，迁移 053）
- [x] 生产启动检查：`PADDLE_ENVIRONMENT` 与 API key 前缀一致，否则拒绝启动（生产以 sandbox 配置启动，无签名请求公网返回 401）
- [x] 商品目录同步（#416、#418）：沙箱 apply 创建 22 项（run 47307683426），复跑 0 变更（run 47307784721）；19 个价格 ID 写入 variable `PUBLIC_PADDLE_PRICE_MAP`。`professional-services` / `implementation-services` 未获批，暂用 `standard`（D25）
- [x] 用 Paddle 通知模拟器向生产地址发送 transaction.completed / subscription.created：Paddle 侧投递 success，`billing_event` 2 行、`billing_transaction` / `billing_subscription` 各 1 行（12-04 09:07）。沙箱通知目标 `traffic_source` 改为 `all` 才能接收模拟流量；正式环境保持 `platform`。重放幂等由集成测试覆盖
- [x] 沙箱 Checkout（测试卡，Anita 12-04 10:21 UTC）：私有云许可 txn_01m9093f6y3mkncamfg3ky7xys 7,512.37 USD（含税 612.37）、Team 年付 3 席 txn_01m9095at0eydvnk0gemex4q45 1,528.60 USD；`billing_transaction` 两笔 completed，金额/税/`plan_code`/条款版本与 custom_data 一致，订阅 sub_01m9096bypjtqjjtgmpr346pqw active。区域规则（eu 无托管、cn 仅年度一次性、未勾条款不可点）通过。缺口：`billing_country` 为空（通知只带 address_id，修复中）；cn 结账显示含税 CN¥5,040 但沙箱无微信支付（正式批准后申请开通）
- [x] 退款 / adjustment 事件入库正确（Anita 12-04 沙箱全额退款 txn_01m9093f6y3mkncamfg3ky7xys；负责人只读核库：adjustment.created evt_01m90wnmm844yfx6rbsbjv37fd 与 adjustment.updated evt_01m90x3qhgkgccp235w4ygza1j 各 1 行、data.transaction_id 关联原交易；replay ntf_01m90ws12g7prkv07mt29d64jf 不重复入库；原交易仍 completed 751237）

## 阶段 2：老板办理（阻塞正式收款）

- [ ] 在**正式**后台 Settings → Taxable categories 申请 Professional services 与 Implementation services（sandbox 页面写明只能在 live 申请）；获批后把三个商品改回对应税类并重新同步

- [ ] Paddle 账户验证（身份、W-9）与收款银行账户（A1）
- [ ] 域名审核通过（maplayer.top）
- [ ] 俄勒冈 Assumed Business Name 与 Portland / Multnomah 营业税登记——**首笔正式付款前**完成（D19、A2、A3）
- [ ] 正式批准后申请开通支付宝（中国客户，A1）

- 沙箱已完成：域名 maplayer.top 自动批准（Checkout、Apple Pay），默认付款链接 `https://www.maplayer.top/pricing/`（12-04）。正式环境同样需要设置默认付款链接（域名审核通过后）

## 阶段 3：正式环境配置（Claude 负责，老板批准后执行）

- [ ] 在正式后台创建 API key（最小权限：products/prices/customers 读写、transactions/subscriptions/adjustments 读）与客户端 token（`live_` 前缀）
- [ ] 正式通知目标同一地址，同样 21 个事件；新 secret
- [ ] 同一次发布内替换三个值并把 `PADDLE_ENVIRONMENT` 改为 `production`（启动检查保证不会混用沙箱 key 与正式环境）
- [ ] 正式目录 dry-run → `--apply`，核对价格与 PRICING.md 逐项一致（含税口径：美国 / 欧盟不含税、中国含税）
- [ ] 按[只读就绪检查手册](../../docs/runbooks/paddle-readiness.md)运行正式环境检查；解决所有自动检查缺口，并登记 Paddle 写权限与 Web access token 的人工确认结果，再切换收款。
- [ ] 营销站结账入口切正式 token；结账前展示条款版本并勾选同意
- [ ] 核对公司系统 `ops_alert` 出口、正式目录及 `subscription.created` / `transaction.completed` 投递后，经老板批准把 `ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION` 设为 `on`。纳入正式结账验收，并按[运营手册](../../docs/runbooks/production-release.md#paddle-托管工作区正式开通)抽查 24 小时上限和复核队列。
- [ ] 第一笔正式交易：老板本人用真卡购买最低价商品并全额退款，确认 webhook、退款事件与对账

## 阶段 4：上线后

- [ ] **Webhook 失败告警**：在 sandbox 分别验证签名失败（401）与处理失败（5xx）。按 UTC 分钟分别计数；同类连续失败超过 5 次触发 `[paddle-webhook] 连续失败告警`，同类每分钟最多告警一次。成功入库或同类失败出现整分钟空档后重新累计。确认 origin 现有服务日志能将告警送达值班负责人。
  - 12-04 签名失败一半已验证：Anita 16:44:40.237–16:44:41.440Z 发 7 次错误签名，全部 401；origin journal 在第 6 次（16:44:41.253Z）出现 1 次「[paddle-webhook] 连续失败告警」。处理失败（5xx）由单测覆盖，不在生产制造。
  - 告警接收方已定（老板 12-04）：进公司系统 `company/main` 的 `ops_alert`，转 `route:incident` 任务由 AI 员工处理，不发给老板本人；实现中（surreal_ck #442 + surreal-ck-operations PR）。
- [ ] **近 7 天对账**：确认 Paddle API key 有 `notification_setting.read` 和 `notification.read` 权限，且只有一个启用、可接收真实事件的 Paddle 通知目标使用 `/api/billing/paddle/webhook`。正式后台进程启动后立即执行，随后每 6 小时执行；最近 15 分钟留给正常投递。校验本地缺失时服务日志 `[paddle-reconciliation] 本地缺少 Paddle 事件` 包含 `event_id` 与 `notification_id`；用后者在 Paddle 后台核查并视情况手动重放。任务只读，不自动重放。
- [x] **退款与 adjustment**（12-04 沙箱验证，见阶段 1）：在 sandbox 创建并更新一笔退款，确认 `adjustment.created` 与 `adjustment.updated` 均写入 `_system.billing_event`，可按 `environment` 与 `data.transaction_id` 关联原交易，且不修改原交易快照；重放同一事件不会重复入库。（#420）
- [ ] API key 到期前 14 天轮换（沙箱 key 约 2027-03-03 到期，正式 key 记录到期日）

## 不在本次范围

- 私有云许可证签发与交付订单（一键交付 issue 01/03）
- Business 专属能力、AI 与转写用量池、退款和拒付对配额的自动联动
