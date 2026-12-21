# 沙盒期末降档与减席

> 临时试点口径：仅适用于 `qa.maplayer.top` 的 Paddle sandbox 客户，正式 live 前由产品负责人重新确认。

## 行为与时间窗口

- Business→Team、减席只写入 `paddle_period_end_change`，权益生效时间取已核对的 `next_billed_at`，当前账期权益保持不变。
- 执行时间与权益生效时间分离：默认在 `next_billed_at - 2h` 执行 Paddle PATCH；若预约时已进入两小时窗口，则立即执行，但不得晚于生效前 35 分钟。
- 生效前 35 分钟是硬截止。超过该时刻的待处理记录标记为 `missed`，不调用 Paddle、不降权益，并向公司 `ops_alert` 告警。Paddle 处于 `past_due`、读取失败、PATCH 失败或读回不一致时不降权益，最多 3 次重试，最终标记 `failed` 并告警。
- 供应商读回仍保留 30 分钟安全条件；不使用也不保留任何 `allowBoundary` 或边界放宽分支。
- 同一订阅只有一条 pending 记录，重复预约覆盖目标和执行窗口；已执行或已生效的记录不会被静默覆盖。重复、乱序 Paddle webhook 由现有事件 ID/occurred_at 闸门去重和排序；提前到达的新套餐 webhook 不得在 `effective_at` 前降低本地权益。
- Paddle PATCH 使用 `proration_billing_mode=do_not_bill` 与 `on_payment_failure=prevent_change`，不产生当期退款或差额。PATCH 后必须严格读回订阅，只有目标套餐与席位一致才记为 `applied`，并记录 `provider_applied_at`。
- 生效前 35 分钟仍可撤回。尚未执行时只取消本地 pending；若 Paddle 已提前改成目标，则先 PATCH 回旧套餐/席位、再严格读回旧状态，确认后才标记 `canceled`。撤回遇到未知结果保持原状态并告警/返回可重试错误。硬截止后不可撤回，不能通过恢复 PATCH 绕过。
- 权益的最终切换时间是 `effective_at`，不是执行时间。回执/状态接口同时返回 `executeAt`、`effectiveAt`、`cancelDeadlineAt`、`providerAppliedAt` 及真实状态。

### 预约后的账期调整

- 每轮期末变更 sweep 会在过期判断和执行 claim 之前重新读取待处理（`pending`/`retryable`）订阅的 Paddle `next_billed_at`。读到变化时，应用原子地一起重算 `effective_at`、`execute_at` 和 `cancel_deadline_at`，避免继续沿用旧账期窗口。
- 新账期若已无法满足执行安全条件（晚于撤回硬截止，且距离生效仍超过 30 分钟），不调用 Paddle、不提前降权益，直接将待处理记录标记为 `missed` 并发出公司告警；重复 sweep 不会重复告警。
- `executing` 与 `applied` 记录是审计中的不可改时间窗口，不因后续 `next_billed_at` 变化重算。执行结果和权益投影仍只按原记录处理。
- Paddle webhook 继续按事件 ID 去重并按 `occurred_at` 保护快照顺序；重复或乱序事件不能把较新的账期读回写回旧时间。期末 sweep 以当前 Paddle 读回为准，再更新仍可变的 pending/retryable 记录。

## 收尾状态与人工处理

执行器和回调可能在不同顺序到达，以下状态是终态语义，不能只按“是否有目标套餐”推断：

- **`superseded`（已被其他授权取代）**：重新读取权益项发现该项已不再归属此 Paddle 订阅（例如转为人工/合同授权或更换付款方）。不写目标套餐、不设置 `effective_projection_at`，也不重试或发 critical。记录取代原因和当前授权来源；人工对账目录中的订阅、权益项来源及当前授权后即可关闭记录。
- **`canceled`（已取消）**：在执行或生效前订阅/计划被取消或暂停，且权益项已结束。正常收尾，不写目标套餐、不设置 `effective_projection_at`，不因 item-missing 发 critical。人工只需核对 Paddle 的取消/暂停状态、取消时间和本地权益终止时间，确认没有遗留 pending/executing 后关闭记录。
- **`review_required`（需要人工复核）**：真实的投影或读回无法判定安全结果，例如 provider 状态不一致、读回缺失或归属无法可靠确认。禁止写目标套餐/席位，禁止设置 `effective_projection_at`，保留记录和告警供人工处理；不得自动把它改成 `failed` 或继续重试掩盖不确定性。人工按订阅号核对 Paddle 当前 items/status/付款状态、权益项 source/active、事件 ID 顺序及本地 pending 记录，确认安全后由人工决定补投影、撤销或结束。
- **`failed` / `missed`**：分别表示重试耗尽/执行失败或错过安全窗口。两者均不得声称已降档；保留当前权益，人工按同样的 Paddle 读回与本地权益对账。只有确认供应商和本地状态一致后才能关闭告警，不能直接重放未知结果的写请求。

### 告警对账

每条告警应能用订阅号、变更记录 ID 和时间窗口关联到一条本地记录。人工处理顺序：

1. 读取该订阅的 Paddle `status`、`items`、`next_billed_at`、相关 webhook/event ID，并读取本地 pending/effective projection 与权益项 `source`、状态、席位。
2. 先判定是否已被其他授权取代或已取消；对应 `superseded`/`canceled` 正常收尾，不重复告警。
3. 若仍归属本订阅且 provider 已切换，核对本地权益是否应等到 `effective_at`；若读回不确定，保持 `review_required`，不得写目标或完成标记。
4. 记录处理结论、读回时间和事件 ID。只有读回证明 provider、本地权益与变更状态一致后，才关闭原告警。
5. 检查同一变更是否已有相同签名告警；重试、重复 webhook 或重复 sweep 不应制造新的告警。对账结果应保留“告警数、变更数、未闭环数”，未闭环项继续人工跟进。

## QA 范围

通过 `PADDLE_SANDBOX_CHANGE_QA_SCOPE=<subject>:<workspace-slug>` 打开单个 QA 工作区，环境必须是 sandbox、邮箱必须是已验证的 `@qa.maplayer.top`，且账号不能是受保护夹具。时间注入只能放在测试依赖（`now`）中，生产启动没有时间注入或测试后门。

验收顺序：预约→读回当期权益仍旧→撤回→再次预约→隔离测试把 `now` 推到执行窗口→读回 Paddle 与本地权益→在 `effective_at` 前验证权益仍保持旧值→验证生效后按新档/席位→取消 sandbox 订阅、purge 工作区、停用 IdP。删除范围变量后再关闭入口。

## 回退

不删除 pending 记录。先将 QA 范围变量设回 `off`，新预约立即关闭；已有记录仍按窗口处理。紧急停止时先暂停后台循环，再人工核对每条记录与 Paddle 读回；硬截止后不得以撤回 PATCH 改写已执行结果，防止出现“Paddle 已降、应用未降”或反向不一致。
