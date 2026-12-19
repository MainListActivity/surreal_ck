# ADR · Paddle 托管订阅与工作区资源配额

本 ADR 适用于 Paddle 沙箱及正式环境的托管订阅与配额。依据[定价 §3、§6](../../.scratch/pricing/PRICING.md)与[工作区数据库边界](./workspace-as-database.md)。

## 结账与认领

工作区管理员从设置页点击「升级到付费」。Bun 后端按 OIDC subject 查询目标工作区的有效管理员身份。工作区已有可转换试用或过往的 Paddle 付款来源时，发起人还需是该计费账户的有效 owner 或 admin。没有既有付款主体的工作区使用发起人的个人计费账户。已有生效或排期商业分配时，升级交由计费管理员处理。

后端用 IdP 签发的已验证邮箱在当前 Paddle 环境查询或创建 customer，先固定 customer ID，再签发有效期 30 分钟的一次性随机凭证。系统库保存凭证摘要、Paddle 环境、工作区、OIDC subject、计费账户、customer ID 和有效期。部署需核对 IdP 的 `email_verified` claim 和当前 Paddle API key 的 `customer.read`、`customer.write` 权限。[Paddle 客户 API](https://developer.paddle.com/build/customers/create-update-customers/)

Web 应用通过 URL 片段跳到现有营销站价格页。这个入口复用原先的区域可售策略、价格配置、条款确认和已核准的结账域名。营销站读取后立即清除片段，仅向托管版 Paddle.js 结账传入预绑定的 customer ID、`workspace_claim_token`、`plan_code`、`region` 和条款、隐私、退款版本。浏览器可写的工作区、价格和区域提示用于对账，资源权益依据签名通知和系统库凭证决定。[Paddle Checkout](https://developer.paddle.com/paddle-js/methods/paddle-checkout-open/) · [Paddle 自定义数据](https://developer.paddle.com/build/transactions/custom-data/)

Webhook 在同一事务复核工作区及计费账户权限、通知的 customer ID、通知时间与兑换时间、令牌的未使用状态和有效期。符合条件时消费凭证并绑定同一工作区。原始凭证从本地 `billing_event` 的 `custom_data` 移除。缺失、过期、重放、权限已撤回或客户不匹配的凭证保留运营认领路径。运营核对付款方与工作区管理员后，可用下方命令绑定已入账的付款。

### 营销站直购

价格页直接购买托管版时，Paddle 结账完成后进入中英文付款成功页。客户用付款邮箱登录或注册，再从 `/billing/claim` 的指引通过吉吉客服提供 Paddle 交易编号和目标工作区。资料齐全后预计一个工作日内回复，由运营核对并完成绑定。已有工作区凭证的结账沿用预绑定流程。正式收款入口由原发布开关和结账门禁控制。[Paddle 结账成功页](https://developer.paddle.com/build/checkout/handle-success-post-checkout/)

直购由运营核对付款归属。OIDC 的 `email_verified` 能确认调用者控制登录邮箱。Paddle 客户邮箱是可更新的计费联系字段，共享邮箱、团队代付或邮箱变更时，仅比较这两个地址无法确认订单授权和目标工作区。未来自助认领需要与具体付款和同一 Paddle 环境绑定的单次证明，并在消费时复核已验证邮箱、当前工作区和计费账户权限。当前继续使用 `billing.paddle.claim` 人工核对。[Paddle 客户字段](https://developer.paddle.com/api-reference/customers/update-customer/)

## 客户门户

「订阅与账单」只向仍在任的工作区管理员开放。「管理订阅」还要求操作者是工作区所有者或订阅认领所用计费账户的有效 owner/admin。服务端只使用当前 `PADDLE_ENVIRONMENT` 已认领且与账单快照一致的客户；如果该客户还有不能确认属于此工作区的订阅或交易，则不开放整个客户门户。部署需给当前环境的 Paddle API 密钥配置 `customer_portal_session.write` 权限。每次点击都创建新会话，不缓存会话链接。[Paddle 客户门户会话](https://developer.paddle.com/api-reference/customer-portals/create-customer-portal-session)

重开结账可留下一条尚未付款的 `ready` 交易。只有验签收件箱和原认领记录能证明它属于当前工作区、同一计费账户、客户和环境，且为自动结账、事件在凭证的有效时间内、没有冲突时，才允许进入客户门户。缺失或被清理的来源记录、未知归属、手工发票、已付款的未认领交易和冲突仍阻断；不把待付款当成付费或加入工作区交易历史，不影响权益投影。无法打开门户时，联系付款方办理。

付款方式及取消由 Paddle 门户管理。Paddle 的换档与数量调整依赖该环境启用并配置 Product Collections；应用不提供自己实现的换档表单，也不把 Paddle 的通用能力等同于本环境已开放。Paddle 确认的实际变更仍通过签名 `subscription.updated` 更新。用供应商明确的生效时间区分立即变更和期末变更；不能仅凭下期计费就判断权益何时变动。[Paddle 客户门户](https://developer.paddle.com/concepts/sell/customer-portal/) · [Paddle 自助换档配置](https://developer.paddle.com/build/subscriptions/customer-portal-upgrades-downgrades/)

## 席位与有效期

托管目录包含 USD 年付、月付的 Team 和 Business 循环价格。CNY 的 `team_cny_annual_once` 和 `business_cny_annual_once` 采用一次性付款，需要无订阅关联的 `transaction.completed`。系统以签名通知中 `items[].price.custom_data.plan_code` 识别目录价格，以对应价格项的整数 `quantity` 记录 3 至 100 个席位。CNY 一次性交易限一个合格目录价格项，交易币种与价格币种均须为 CNY。两档资源容量使用 `max_v4`，包含 20 表、每表 24 物理字段、5,000 条记录。[Paddle 订阅载荷](https://developer.paddle.com/webhooks/subscriptions/subscription-updated/) · [Paddle 完成交易载荷](https://developer.paddle.com/webhooks/transactions/transaction-completed/)

| 付款或订阅状态 | 已认领付款的资源权益 |
| --- | --- |
| `active` | 合格且已认领时授予 `max_v4`，有效至当前计费期结束或已排定的暂停、取消中较早者。续费以更新的计费期延续。 |
| `past_due` | 已授予的席位和资源容量保留至首次接受的 `past_due` 事件发生后 72 小时，已排定的更早暂停或取消优先。重复欠费事件沿用同一截止时间，欠费期间停止新开通和升席。 |
| `paused` / `canceled` | 结束该 Paddle 来源的活跃项。暂停订阅恢复为 `active` 后可重新授予。 |
| `trialing` | 应用内 `trial_v4` 试用沿原有效期运行。Paddle 此状态只入账。 |
| CNY 一次性付款完成 | 已认领时授予 `max_v4` 和购买席位，截止时间为完成通知时间起 12 个 UTC 日历月。闰日遇到平年时，截止日为 2 月末。到期后由现有配额生命周期处理，可用同一计费账户重新购买。 |

席位包括所有未停用的真人成员，含管理员及已预创建、尚未首次登录的成员。普通的成员邀请与添加接口共用准入事务，检查当前付费席位后再同写工作区成员和系统库索引。满席、降席超额或原付费席位已到期时，新增与恢复停用成员返回 HTTP 409 和 `member-seat-limit-reached`。设置页显示当前席位和用量，邀请弹窗展示拒绝原因。现有成员、改角色和移除操作继续可用。有效运营分配或从未购买席位的工作区沿用现有成员规则。

未授予、容量到期或订阅结束时，资源权益由现有解析器决定。没有其他有效来源时进入保留模式，原生配额约束后续净增长。服务结束后的数据导出与留存由运营按手册确认。签名的 `adjustment.created`、`adjustment.updated` 继续入账，退款、贷记或拒付经核查后由运营在 Paddle 变更订阅或提交运营意图。[数据留存手册](../runbooks/legal-data-retention.md) · [Paddle 状态与投递顺序](https://developer.paddle.com/build/subscriptions/provision-access-webhooks/) · [Paddle 调整事件](https://developer.paddle.com/webhooks/adjustments/adjustment-updated/)

## 写入与优先级

同一事务登记 `billing_event`、更新账单快照、兑换凭证与投影配额。重复通知按 `event_id` 去重，最新账单状态的 `occurred_at` 严格前进。CNY 一次性有效期由该交易的首个合格完成通知固定，较晚的交易状态、迟到通知或相同交易 ID 的重复完成通知均保留原期限。认领、席位、配额订阅项和待刷新标记一起提交，现有配额生命周期 worker 重算并物化原生策略。

运营手工分配、企业合同和其他已分配的付款来源优先。合格 Paddle 付款可转换同一计费账户下的本地试用，保留试用来源审计，取消后停止该来源。运营仍可用 `subscription_upsert` 覆盖 Paddle 分配。Webhook 更新属于该 Paddle 付款来源的项，保留运营对该项做的套餐修订。

## 正式环境开关与首笔保护

`PADDLE_LIVE_AUTO_PROVISION` 默认 `off`。正式环境关闭时，通知入账，运营按原流程手工分配。设为 `on` 后，工作区自助结账、凭证兑换、运营认领和配额生命周期使用与沙箱相同的路径。凭证、账单与配额来源按 Paddle 环境隔离。正式环境开启时需配置公司系统告警出口。[正式发布与复核手册](../runbooks/production-release.md#paddle-托管工作区正式开通)

正式订阅首次自动开通以 `subscription.created.transaction_id` 关联对应的 `transaction.completed`，两条通知可按任意顺序到达。一次性年付直接核对完成交易。服务端核对签名通知中的目录价格项、套餐编码、席位、币种、单价及结清金额。USD 按目录金额加税，CNY 按目录含税金额。折扣、抵扣及任何不一致转人工复核。[Paddle 订阅创建事件](https://developer.paddle.com/webhooks/subscriptions/subscription-created/) · [Paddle 交易完成事件](https://developer.paddle.com/webhooks/transactions/transaction-completed/)

同一计费账户在滚动 24 小时内最多成功自动授予一笔新付款。计数、凭证消费与配额项同事务提交。续费、已有付款来源恢复和运营手工认领沿用既有规则。目录或付款核对失败以及超限的订单标记 `review_required`，保留复核原因，并在提交后向公司系统 `ops_alert` 发送 `warning`。同一订单后续通知沿用待复核状态，交由运营核定。相同 `event_id` 的重放不会重复告警或授予。

## 运营认领

持 `billing.paddle.claim` 的真人运营人员在「留存与计费」选择当前 Paddle 环境的待认领或待复核订阅，核实付款方、工作区与计费账户后确认。若结果提示已有分配优先或需要复核，认领关系已登记，需按提示跟进资源授予。

托管版来源处于 `pending_claim` 且已有同一环境、同一客户的完成交易时，服务端在相关通知入账后原子登记提醒，仅向公司 `ops_alert` 发送一条 `info`。提醒包含环境、交易 ID、订阅 ID（如有）、客户 ID、币种和最小货币单位金额。交易与订阅可以乱序或并发入账。重放和续费沿用同一来源的提醒标记。出口发送失败按现有通道记日志，运营可从待认领队列继续处理。金额优先使用交易的 `grand_total`，缺省时使用 `total`。[Paddle 完成交易载荷](https://developer.paddle.com/webhooks/transactions/transaction-completed/)

运营从已开放认领的服务端控制面运行认领，查询 `_system.billing_subscription.quota_state` 或 `_system.billing_transaction.quota_state` 跟进处理进度。重复认领同一付款、客户和工作区可安全重跑，改绑需单独核查。迁移前入账的订阅在收到新的订阅通知后可认领，历史一次性交易从当前环境已入账的完成通知恢复原付款日期和席位。

```sh
pnpm --filter @surreal-ck/server exec bun run --env-file=../.env scripts/billing/claim-paddle-subscription.ts \
  --subscription sub_example --customer ctm_example \
  --workspace workspace:example --billing-account billing_account:example --actor operator-subject
```

CNY 一次性付款用 `--transaction txn_example` 选择交易。

## 待确认

- 正式收款切换与首单验收，核对 IdP 邮箱验证 claim 和 Paddle 客户 API 权限。
- 团队代付与计费账户委派，CNY 提前续期、增减席和席位到期策略。
- Business 专属能力、AI 与转写用量池、正式账期、退款和拒付联动、宽限期及客户提醒。
