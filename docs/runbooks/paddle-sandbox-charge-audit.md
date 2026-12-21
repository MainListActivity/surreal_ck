# Paddle 沙盒即时扣款核对

这条后台检查只用于已授权测试物料的 Paddle sandbox 即时升档/加席，不处理生产 Paddle、期末预约、退款或重发扣款。依赖现有 sandbox 价格/结账配置，Paddle API key 必须有 `transaction.read`。

- 即时领单已确认提交时，同时保存该报价的确认金额和不可被下一份报价覆盖的审计收据。归属窗口从领单起，到 20 秒或下一次同订阅领单（取较早）止。只在窗口关闭后用 GET 列表核对，不依赖支付页显示或报价总价。
- 仅看同订阅、同客户、`origin=subscription_update`、创建时间落在窗口内的交易。按 id 去重，跨页游标只沿 sandbox 端点并保留原查询条件；超过页数和请求时间边界视为未能核对。不能先用 `status=completed` 过滤掉其他匹配。
- 只在恰好一笔、自动收款、已完成且币种一致时比较已捕获的付款尝试；忽略授权和失败，按付款尝试 id 去重，已确认的余额全额冲抵没有外部捕获。比对使用原币最小单位和捕获金额，不用付款前应收或商户 payout。
- 后台由 Origin 每 5 秒扫到期记录，归属可确认之前最多等到领单后 90 秒。捕获晚到、空结果或读取失败可以在窗口后复读；多笔或币种/捕获证据矛盾不做超额结论。后台失败不更改原支付结果，也不自动退款。只有实扣高于确认额打 warning；未能核对打 info；同额/更低不发。已明确拒付或未授权的响应不发。
- 公司告警仅传固定标题、现有白名单字段和 `paddle-sandbox-charge-audit:<ref>`。公司协议目前不保存金额字段；有权限的运维按这个独立引用在 Origin 的 `_system` 核对，禁止分享订阅、客户或交易标识。

```surql
SELECT reference, state, currency, confirmed_minor, captured_minor, candidate_count,
       reason, window_start, window_end, deadline, alert_state
FROM paddle_sandbox_charge_audit WHERE reference = $reference LIMIT 1;
```

公司入口不是幂等发送 API。Origin 按收据做持久化 CAS 认领，最多尝试一次发送，不会因重启或网络回执丢失盲发。成功回执记 sent；明确返回错误或超时记 unknown；进程若在认领之后/记结果之前退出，保留 claimed，需人工核对。这个边界不是公司端恰好一次送达保证。
