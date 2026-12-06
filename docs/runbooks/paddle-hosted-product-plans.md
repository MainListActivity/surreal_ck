# Paddle 托管商用套餐

系统库迁移 065 发布 `hosted_team_v1` 和 `hosted_business_v1`，066 增加价格映射与原子绑定；不改变工作区模板。两档均引用 `quota_plan_revision:max_v4`，不自带内容合集。

## 上线前配置

按 Paddle 环境，从 `server/scripts/billing/paddle-catalog.ts` 对应的实际 Paddle 价格取得 `pri_…`。在 `_system` 写入服务端映射，先验沙箱，再配置正式环境；不要从浏览器参数或 checkout 自定义数据推定价格 ID。上线时在接受新托管结账前配置映射。以下是单条示例，替换环境、价格 ID 和价格编码；对 Business 使用 `product_plan_revision:hosted_business_v1`。月付、年付及正在续费的旧价格 ID 均须逐条配置。

```surql
UPSERT paddle_hosted_product_price:["sandbox", "pri_replace"] SET
  price_code = "team_usd_monthly",
  product_revision = product_plan_revision:hosted_team_v1;
```

首次认领只绑定映射指向的已发布修订。同档续费保留原修订，即使同档价格映射改指新版；已认领订阅收到通过目录校验的有效换档通知才绑定新档。映射缺失不会兑换首购凭证或开通资源；运营队列和 `ops_alert` 会提示，按对应环境核对价格后走运营认领（一次性年付使用 `server/scripts/billing/claim-paddle-subscription.ts --transaction …`）。已绑定的来源在复核期间维持原窗口，不以未知价格延长。

AI 与转写按计费期起点的 UTC 月周年切桶（月末夹取至当月末日），以当前席位数计算工作区共享额度；年付不跨月结转。转写按送入转写链路的各发言人音频样本计量，断开时归还未消耗的预留额度，进程异常退出最多遗留该连接五秒预留。既有非商用套餐的转写行为不变。

## 存量盘点和回填

在已配置目标系统库连接的服务器上，从 `server/` 执行。先对首个样本 `qa-billing-1206` 只读确认，再明确开启写入：

```bash
pnpm exec bun scripts/billing/backfill-paddle-hosted-products.ts --workspace qa-billing-1206
pnpm exec bun scripts/billing/backfill-paddle-hosted-products.ts --workspace qa-billing-1206 --apply
```

省略 `--workspace` 只读列出全部存量；全部写入必须显式使用 `--all --apply`。`review_required` 表示缺少可信价格或发布修订，需要先人工核对。回填仅写入仍符合条件且尚未绑定的有效 Paddle 订阅项，排队刷新权益；重跑不会覆盖修订。

## Business 功能影响盘点

外部协作者门户、名册核验会议及表决、会议存证目前没有产品套餐级权益开关。本次只声明 Business 权益，不收回原有权限。任何后续门控需先清点已有使用记录的非 Business 工作区并确认。

1. 在 `_system` 用 `SELECT id, db_name FROM workspace WHERE status = "active" AND test_origin = NONE AND test_expires_at = NONE;` 取工作区，以 `quota_subscription_item.active_workspace` 关联当期活动项，排除 `product_plan_revision.plan.plan_key = "hosted_business"` 且有效的订阅项。
2. 切到每个候选的工作区库，用 `INFO FOR DB` 确认表存在；对下列各表执行 `SELECT VALUE id FROM <table> LIMIT 1;`。只统计有记录的工作区数，不读取个人信息和会议内容：
   - 门户：`claim_access_token`、`claim_submission`、`observer_access_token` 任一有记录。
   - 名册核验与表决：`roster_meeting` 有记录。
   - 存证：`meeting_evidence_archive` 有记录。
3. 分别统计各功能工作区数及并集，并注明这是已有记录的下界，而非未来潜在影响。门控方案获批前不要改变原有调用路径。
