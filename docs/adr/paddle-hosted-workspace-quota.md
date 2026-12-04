# ADR · Paddle 托管订阅与工作区资源配额

本 ADR 适用于沙箱阶段，正式销售规则待确认。依据[定价 §3、§6](../../.scratch/pricing/PRICING.md)与[工作区数据库边界](./workspace-as-database.md)。

## 结账与认领

营销站继续传 `plan_code`、`region` 和条款、隐私、退款版本。Paddle 会把结账的 `customData` 复制到订阅，这些浏览器可写字段仅用于对账。运营取得付款方和目标工作区管理员的确认后，在 Paddle Sandbox 核对客户与订阅，再用控制面命令绑定订阅 ID、Paddle 客户 ID、内部测试工作区和计费账户，并记录操作者。绑定仅接受已入账的订阅和仍有效的工作区、计费账户。相同认领可重跑，改绑需运营单独处理。无绑定的订阅记录 `pending_claim`，邮件、工作区名称和浏览器传入的工作区 ID 均无权分配资源。后续自助版本可从已登录的工作区签发一次性认领凭证。 [Paddle 自定义数据](https://developer.paddle.com/build/transactions/custom-data/)

## 席位与有效期

沙箱接受 USD 年付、月付的 Team 和 Business 循环价格。价格取签名通知中 `items[].price.custom_data.plan_code`，席位取唯一目录价格项的整数 `quantity`（3–100）。两档资源容量均固定为 `max_v4`（20 表、每表 24 物理字段、5,000 条记录）。升降席只更新订阅项的席位数。成员准入、AI、转写额度和 Business 专属能力待各自的产品规则。CNY 年付一次性价格走交易事件，先入账，年度有效期与自动开通另行确认。 [Paddle 订阅载荷](https://developer.paddle.com/webhooks/subscriptions/subscription-updated/)

| Paddle 状态 | 沙箱资源权益 |
| --- | --- |
| `active` | 合格且已认领时授予 `max_v4`，有效至当前计费期结束或已排定的暂停、取消中较早者。续费以更新的计费期延续。 |
| `past_due` | 已授予的席位和资源容量保留至首次接受的 `past_due` 事件发生后 72 小时，已排定的更早暂停或取消优先。重复欠费事件沿用同一截止时间，欠费期间不新开通或升席。 |
| `paused` / `canceled` | 结束 Paddle 自己的活跃项。恢复为 `active` 的暂停订阅可重新授予。 |
| `trialing` | 应用内 `trial_v4` 试用沿原有效期运行。Paddle 此状态只入账。 |

未授予、容量到期或订阅结束时，资源权益由现有解析器决定。没有其他有效来源时进入保留模式，原生配额约束后续净增长。实际服务结束后的数据导出与留存由运营按手册确认。签名的 `adjustment.created`、`adjustment.updated` 继续入账，退款、贷记或拒付经核查后由运营在 Paddle 变更订阅或提交运营意图。 [数据留存手册](../runbooks/legal-data-retention.md) · [Paddle 状态与投递顺序](https://developer.paddle.com/build/subscriptions/provision-access-webhooks/) · [Paddle 调整事件](https://developer.paddle.com/webhooks/adjustments/adjustment-updated/)

## 写入与优先级

同一 `_system` 事务登记 `billing_event`、按 `billing_subscription.occurred_at` 严格递增更新快照，并投影已认领的订阅。重复事件按 `event_id` 去重，同时间与旧事件仅留存账单流水。认领时在同一事务投影当前快照，随后由现有配额生命周期 worker 重算并物化原生策略。订阅项、席位和待刷新标记一起提交，失败可以重试。

运营手工分配、企业合同和其他已分配的付款来源优先。合格 Paddle 订阅可转换同一计费账户下的本地试用，保留试用来源审计，取消后不重新启动试用。运营仍可用 `subscription_upsert` 覆盖 Paddle 分配；Webhook 只更新属于该 Paddle 订阅的项，保留运营对该项做的套餐修订。没有可用目录价格、席位、有效期或匹配计费账户时记录待核查。正式环境的通知继续入账。

日常认领在运营控制台「留存与计费」完成。持 `billing.paddle.claim` 的真人运营人员选择沙箱待认领订阅、工作区与计费账户，核实对应关系后确认。若结果提示已有分配优先或需要复核，认领关系已登记，需按提示跟进资源授予。查询 `_system.billing_subscription.quota_state` 可核对各状态。迁移前入账的订阅在收到更新的沙箱订阅通知后可认领。

需要手工认领时，从仓库根目录运行同一认领流程。

```sh
pnpm --filter @surreal-ck/server exec bun run --env-file=../.env scripts/billing/claim-paddle-subscription.ts \
  --subscription sub_example --customer ctm_example \
  --workspace workspace:example --billing-account billing_account:example --actor operator-subject
```

正式销售前需确认自助认领与计费账户权限、CNY 一次性年度开通、Business 专属能力、席位准入与用量池、账期和退款联动、宽限期与客户提醒。
