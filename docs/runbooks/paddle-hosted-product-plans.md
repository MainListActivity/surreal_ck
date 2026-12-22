# Paddle 托管商用套餐

系统库迁移 065 发布 `hosted_team_v1` 和 `hosted_business_v1`，066 增加价格映射与原子绑定；不改变工作区模板。两档均引用 `quota_plan_revision:max_v4`，不自带内容合集。

## 上线前配置

按 Paddle 环境，从 `server/scripts/billing/paddle-catalog.ts` 对应的实际 Paddle 价格取得 `pri_…`。在 `_system` 写入服务端映射，先验沙箱，再配置正式环境；不要从浏览器参数或 checkout 自定义数据推定价格 ID。上线时在接受新托管结账前配置映射。以下是单条示例，替换环境、价格 ID 和价格编码；对 Business 使用 `product_plan_revision:hosted_business_v1`。月付、年付及正在续费的旧价格 ID 均须逐条配置。

```surql
UPSERT paddle_hosted_product_price:["sandbox", "pri_replace"] SET
  price_code = "team_usd_monthly",
  product_revision = product_plan_revision:hosted_team_v1;
```

首次认领只绑定映射指向的已发布修订。同档续费保留原修订，即使同档价格映射改指新版；已认领订阅收到通过目录校验的有效换档通知才绑定新档。映射缺失不会兑换首购凭证或开通资源；运营队列和 `ops_alert` 会提示，按对应环境核对价格后走运营认领（先看[付款未开通处理卡](incident-payment.md)）。已绑定的来源在复核期间维持原窗口，不以未知价格延长。

仅限获授权的运营人员在受控环境执行。先核对环境、付款方、工作区和账单账户的对应关系及原认领状态，无法确认则停止。运行前确认正式环境已启用自动开通路径。以下从仓库根目录运行，尖括号内均为待核实的占位符。一次性年付用交易号，周期订阅把第一项替换为 `--subscription '<订阅号>'`，两者只能选一项。执行后读回实际绑定和生效权益，结果不明时先查原操作，不重复认领。

```sh
bun server/scripts/billing/claim-paddle-subscription.ts \
  --transaction '<交易号>' --customer '<付款方编号>' \
  --workspace '<工作区记录号>' --billing-account '<账单账户记录号>' \
  --actor '<实际操作人>'
```


AI 与转写按计费期起点的 UTC 月周年切桶（月末夹取至当月末日），以当前席位数计算工作区共享额度；年付不跨月结转。转写按送入转写链路的各发言人音频样本计量，断开时归还未消耗的预留额度，进程异常退出最多遗留该连接五秒预留。既有非商用套餐的转写行为不变。

### 用命令批量维护价格映射

核对目标 `_system` 已应用迁移 065 和 066。从同一个 Paddle 环境取得实际 `pri_…`，按 `PUBLIC_PADDLE_PRICE_MAP` 的键名准备仅含托管 Team 和 Business 价格的 JSON 文件。下面用两条示例展示格式，实际配置时填写该环境在售的所有托管价格。

```json
{
  "team_usd_annual": "pri_exampleteam",
  "business_cny_annual_once": "pri_examplebusiness"
}
```

在已配置目标系统库 root 连接的环境中，从 `server/` 执行。先用沙箱文件预览，再切换到正式环境配置并使用对应的文件。已设置 `PADDLE_ENVIRONMENT` 时必须与 `--env` 一致。工具可以通过 `PADDLE_PRICE_MAP_API_KEY` 使用目标环境专用的 `price.read` 密钥，也可以复用当前环境同等权限的 `PADDLE_API_KEY`。两种模式均向目标 Paddle 环境只读查询输入的价格 ID，逐条核对 `custom_data.plan_code`，支持已归档的历史价格。 [Paddle 价格列表](https://developer.paddle.com/api-reference/prices/list-prices/)

```bash
pnpm exec bun scripts/billing/paddle-hosted-price-map.ts --env sandbox --file paddle-sandbox-hosted-prices.json
pnpm exec bun scripts/billing/paddle-hosted-price-map.ts --env production --file paddle-production-hosted-prices.json
```

默认使用同一 SurrealDB 地址的 HTTP 请求范围直接读取 `_system` 并输出 JSON。目标库缺失或被移除时预览失败，目录保持原样。`rows` 中的 `insert` 表示将新增，`exists` 表示编码和修订均匹配，`conflict` 表示同一环境下相同价格 ID 已指向不同编码或修订。冲突行的 `previous` 显示可识别的旧编码和修订，字段为 `null` 时按原记录人工核对。检查配置及冲突后，再用同一文件正式写入。

```bash
pnpm exec bun scripts/billing/paddle-hosted-price-map.ts --env production --file paddle-production-hosted-prices.json --apply
```

`--apply` 在可取消的 WebSocket 事务内选择并检查 `_system`，然后按 `[环境, 价格 ID]` 新增或更新冲突行，并回读核对。已一致的行跳过写入。以退出码 0、`mode: "apply"` 和 `verified: true` 为成功回执。失败时核查报错并先重跑预览。同一套餐编码有多个仍在续费的历史价格 ID 时，放在不同输入文件中分别提交。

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
