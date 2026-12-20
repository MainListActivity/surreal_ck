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

## QA 范围

通过 `PADDLE_SANDBOX_CHANGE_QA_SCOPE=<subject>:<workspace-slug>` 打开单个 QA 工作区，环境必须是 sandbox、邮箱必须是已验证的 `@qa.maplayer.top`，且账号不能是受保护夹具。时间注入只能放在测试依赖（`now`）中，生产启动没有时间注入或测试后门。

验收顺序：预约→读回当期权益仍旧→撤回→再次预约→隔离测试把 `now` 推到执行窗口→读回 Paddle 与本地权益→在 `effective_at` 前验证权益仍保持旧值→验证生效后按新档/席位→取消 sandbox 订阅、purge 工作区、停用 IdP。删除范围变量后再关闭入口。

## 回退

不删除 pending 记录。先将 QA 范围变量设回 `off`，新预约立即关闭；已有记录仍按窗口处理。紧急停止时先暂停后台循环，再人工核对每条记录与 Paddle 读回；硬截止后不得以撤回 PATCH 改写已执行结果，防止出现“Paddle 已降、应用未降”或反向不一致。
