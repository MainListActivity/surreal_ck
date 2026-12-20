# 沙盒期末降档与减席

> 临时试点口径：仅适用于 `qa.maplayer.top` 的 Paddle sandbox 客户，正式 live 前由产品负责人重新确认。

## 行为

- Business→Team、减席只写入 `paddle_period_end_change`，生效时间取已核对的 `next_billed_at`，当前账期权益不变。
- 同一订阅只有一条待处理记录，重新预约覆盖；删除接口只把 `pending` 改为 `canceled`。
- 正式后台循环只在账期边界执行，调用 Paddle `PATCH /subscriptions/:id` 时使用 `proration_billing_mode=do_not_bill` 与 `on_payment_failure=prevent_change`，不产生当期退款或差额。
- 请求成功后必须再次读取订阅，只有读回目标套餐与席位才标记 `applied`。结果不明不会重放；最多 3 次，之后保留 pending 失败记录并向公司 `ops_alert` 告警。
- Paddle 的订阅更新不使用模拟的 `scheduled_change` 字段。应用自己的 pending 记录是唯一预约来源，Webhook 仍是权益快照的最终来源。

## QA 范围

通过 `PADDLE_SANDBOX_CHANGE_QA_SCOPE=<subject>:<workspace-slug>` 打开单个 QA 工作区，环境必须是 sandbox、邮箱必须是已验证的 `@qa.maplayer.top`，且账号不能是受保护夹具。时间注入只能放在测试依赖（`now`）中，生产启动没有时间注入或测试后门。

验收顺序：预约→读回当期权益仍旧→撤回→再次预约→隔离测试把 `now` 推到 `next_billed_at`→读回 Paddle 与本地权益→取消 sandbox 订阅、purge 工作区、停用 IdP。删除范围变量后再关闭入口。

## 回退

不删除 pending 记录。先将 QA 范围变量设回 `off`，新预约立即关闭；已有记录继续由后台按边界执行。要停止执行，先暂停后台进程，再人工核对 Paddle 读回与记录状态，避免出现“Paddle 已降、应用未降”。
