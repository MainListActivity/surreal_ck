# Paddle 正式环境切换清单

## 阶段 4：上线后监控与对账

- [ ] **Webhook 失败告警**：在 sandbox 分别验证签名失败（401）与处理失败（5xx）。按 UTC 分钟分别计数；同类连续失败超过 5 次触发 `[paddle-webhook] 连续失败告警`，同类每分钟最多告警一次。成功入库或同类失败出现整分钟空档后重新累计。确认 origin 现有服务日志能将告警送达值班负责人。
- [ ] **近 7 天对账**：确认 Paddle API key 有 `notification_setting.read` 和 `notification.read` 权限，且只有一个启用、可接收真实事件的 Paddle 通知目标使用 `/api/billing/paddle/webhook`。正式后台进程启动后立即执行，随后每 6 小时执行；最近 15 分钟留给正常投递。校验本地缺失时服务日志 `[paddle-reconciliation] 本地缺少 Paddle 事件` 包含 `event_id` 与 `notification_id`；用后者在 Paddle 后台核查并视情况手动重放。任务只读，不自动重放。
- [ ] **退款与 adjustment**：在 sandbox 创建并更新一笔退款，确认 `adjustment.created` 与 `adjustment.updated` 均写入 `_system.billing_event`，可按 `environment` 与 `data.transaction_id` 关联原交易，且不修改原交易快照；重放同一事件不会重复入库。
