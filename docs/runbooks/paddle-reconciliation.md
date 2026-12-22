# Paddle 对账运维手册

对账比对 Paddle 通知日志（7 天窗）与 `_system.billing_event` 的入库记录，以及权益指针与订阅快照的一致性。漂移写入公司 `ops_alert`；默认和手动对账都**只读**。按下文启用首购兜底后，自动扫描可以把通过核验的原事件写入现有付款队列。

## 自动扫描

托管服务启动时扫描一次，每轮结束后等待 6 小时再扫。需 `PADDLE_ENVIRONMENT`、`PADDLE_API_KEY` 和 `PADDLE_WEBHOOK_SECRET` 齐备；私有化和测试环境默认不启动。只看该环境唯一启用的业务 webhook 目的地，扫描预算 120 秒，7 天回看且暂不处理发生未满 15 分钟的事件。没有专门的存活仪表接口。

## 首购漏通知自动补录（默认关闭）

1. 先按环境核对 [Paddle 目的地](https://developer.paddle.com/api-reference/notification-settings/list-notification-settings/)：必须是该 SaaS 环境**唯一启用**的业务 webhook，完整 HTTPS URL 精确匹配、无 URL 参数，且 `traffic_source=platform`。确认为 `sandbox` 或 `production` 后，由授权运维在 Origin 运行配置设置 `PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL`（发布链把 `ORIGIN_ENV_PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL` secret 转发给 Origin；随下一次已授权发布生效）。正式环境只有 `PADDLE_LIVE_AUTO_PROVISION=on` 才会自动补录。关闭或清空该 URL 即停止**新的**补录；正常验签收件和已入队事件不停止。
2. 此路径只用当前环境 Paddle API 的原始响应，不发 replay、不重新付款。核对 API key 具备 `notification_setting.read`、`notification.read`、`transaction.read`、`adjustment.read`（交易读回的 `include=adjustments`）及循环订阅的 `subscription.read`。[Paddle 权限文档](https://developer.paddle.com/api-reference/about/permissions/)说明关联实体也要求只读权限。不授予 `notification.write`；不要把配置或密钥放在报告里。
3. 已有本工作区结账、在有效期内实际扣款的 Team/Business 首购才参与补录。一次性年购要求原 `transaction.completed`；循环订阅还要求同一交易、客户、订阅对应的原 `subscription.created`。目标、原 event/notification ID、归属、价格、币种、席位、当前交易/订阅状态和退款/拒付均须对上。遇证据不全、目的地不匹配、款项调整、权限/API/存储失败，不猜、不拼事件、不手工补权益，继续告警人工处理。普通 Webhook 仍须验签；补录复用可靠收件箱的原 ID、队列和既有投影，不直接改权益。
4. 健康且无积压、两条原事件已经在 Paddle 可见的条件下：15 分钟留给正常通知，最长近一轮 6 小时，加前后轮最多各 2 分钟的扫描预算（合计约 6 小时 19 分钟到收件箱），之后另加队列投影时间。每轮最多核验 20 笔，从上次进度向后巡回，不让老的异常单独占下轮。不是客户 SLA：缺少 Paddle 通知记录、事件在 7 天窗以外、读权限或服务持续故障、队列阻塞/终态失败，仍没有固定的自动开通上限。
5. 按脱敏告警核查：`paddle-reconciliation:scan-failed:<env>` 是通知扫描失败（正式为 critical）；`paddle-reconciliation:first-payment-recovery-failed:<env>` 是自动补录失败或目标不符；未补录事件继续走原缺失告警。已补入箱只代表排队，之后要在 `billing_event_state` 核对到 processed，并独立核对已有付款认领及权益，不要只看事件入库。没有本目的地的通知记录时，原扫描无法发现缺项；用 Paddle 控制台核查原交易与事件，按下面的人工处置处理，不要求客户重新付款。

## 付款返回后的单笔快补录

启用上面的 URL 后，再在同一环境配置 `PADDLE_FIRST_PAYMENT_RECOVERY_NOTIFICATION_SETTING_ID`（用发布链 `ORIGIN_ENV_` secret 转发）。只用同环境的精确目的地；首购没有回到应用、仍只有历史结账凭证、未核实实际扣款或关联不成立时，不走快路径，仍由原验签收件或 6 小时整体对账兜底。

- 客户本人通过现有账单返回的认证、管理员/工作区、固定交易和实际扣款读回后，登记一条增量迁移 103 的耐久复核请求。首次约在扣款后 2 分钟；空闲时后台约每 15 秒看一次索引，每单最多每分钟查一次，局部错误隔分钟重试，刷新、关页或后端重启不重置已持久化的节流。
- 只 GET 指定 `/notification-settings/{id}`，并按指定目的地及完整交易号 GET `/notifications?notification_setting_id=…&filter=…`。不会全量扫，仍要检验供应商原事件及当前资格，复用同一可靠收件箱和既有付款队列。正常通知晚到或两轮撞到一起，按原事件 ID 去重。
- 健康 provider 和数据库、原事件可见且付款队列无积压时，目标是客户在返回后 10 分钟内开通，不是 SLA。登记后到 10 分钟仍核对不出，停止单笔 API 重试，写一条公司告警（未确认送达则重试告警）；整体扫描仍继续。如果没有通知记录、原事件或授权不可用，或终端处理失败，仍需人工处理，不会让客户重付。
- 复核表只保存已有 attempt 引用、环境、调度和状态。不要直接改调度或写入任何支持票据；关闭目标配置停止新的快速登记与查询，不关闭普通验签和队列处理，不删除仍有助于核对的旧记录。

## 手动对账端点

```
POST /api/ops/paddle-reconciliation/run
Authorization: Bearer <平台运营 token>
```

- **所需能力**：`reconcile.audit`（平台运营能力，由平台运营身份持有）。
- **授予方式**：截至 2026-12-15，尚无运营身份持有该能力。由老板确定负责对账的运营身份（候选为公司侧 incident 角色）后，在 `_system` 平台控制面为该身份授予 `reconcile.audit`；不要为了测试临时授予 QA 账号，也不要用老板个人账号执行。
- **限频**：每环境 10 分钟一次。超限返回 `429 paddle-reconciliation-rate-limited` 与 `Retry-After` 头；限频是进程内存态，服务重启后重置。
- **未配置**（缺 `PADDLE_ENVIRONMENT` 或 `PADDLE_API_KEY`）：`503 paddle-reconciliation-not-configured`。
- **响应**：恒 `200`（扫描本身执行了的话），`ok` 字段表示结果；两侧各自独立报告：

```json
{
  "ok": true,
  "notifications": { "status": "ok", "missing": [], "alerted": false },
  "entitlements": { "status": "ok", "stale": 0, "alerted": false },
  "durationMs": 0
}
```

单侧扫描失败时该侧为 `{ "status": "failed", "reason": ..., "alerted": true }` 并另发失败告警，`ok` 为 `false`——**失败绝不报成零漂移**。`missing` 每项含 `event_id` / `notification_id`，后者用于 replay。

## 漂移处置

1. `critical` 告警 key `paddle-reconciliation:missing-events:<env>`：先核对告警中的 `notification_id` 对应原通知、目的地正确且已 delivered/failed，再在 Paddle 执行 [replay](https://developer.paddle.com/api-reference/notifications/replay-notification/)；仍在自动重投时不手工叠加。replay 产生**新 notification_id、原 event_id**——对账按 `event_id` 匹配，replay 入库只关闭“未收件”漂移，仍需核对队列和权益。Paddle 通知保留 90 天，超期或未生成通知时走人工核对。
2. replay 重入库的事件受 `occurred_at` 单调守卫约束，不会把权益回写到旧状态；重复 replay 幂等。
3. 权益指针漂移（`paddle-reconciliation:stale-entitlements`）：先查该工作区订阅快照与投影日志，不要直接改指针。
