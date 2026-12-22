# 工作区固定交易结账：切换、等候与人工处理

**正式收款阻断。** 代码部署、门禁通过和正式开闸是三件事。固定结账 `PADDLE_WORKSPACE_FIXED_CHECKOUT` 默认 `off`；旧订阅维护、已付款通知处理和待核对恢复均不依赖它。非必要不要停用付款通知。此变更不自动退款，也不支持强行放开仍不明的结账。

## 两阶段切换

1. 在当前 Origin 所用命名空间的 `_system` 先只读盘点（下面）；不更改、不删除历史付款。用登记的环境、正式 Paddle 工具复核每项，补足只读结果无法证明的部分。由账户所有人确认正式销售地区、目录价目、结账语言、Paddle 的 `transaction.read`／`transaction.write` 能力和获认可的默认付款域后，才有资格安排开闸。此 PR 不扩充现有销售地区政策，不把界面隐藏当授权。若实际开通范围将较现有口径扩大，保持 `off`。
2. 先部署兼容代码与追加迁移 102，仍保持固定结账关闭；旧后端在这段交接期仍可能签发旧领取，因而**不可提前开通**。清点实际旧进程、队列执行端、旧的签发入口和收据版本，确认都已排空及停止发旧凭证。导出仍未消费的旧领取；已打开的旧 Paddle 付款仍可验签认领。新版在开关关闭时不签任何工作区结账（503、无旧路径兜底）；旧进程仍接流时可继续出现重复。保持 `PUBLIC_PADDLE_LEGACY_WORKSPACE_CHECKOUT=off`：标准发布链未转发这个可选排空用构建变量，不要靠创建同名 GitHub variable 打开旧入口。确认旧官网资源/后端不再签出旧结账。非排空期，旧网址不会再开一份付款。旧凭证的 30 分钟只是本地有效期，不是 Paddle 未付款证明。当旧领取仍未消费也未获人工确认终结时，该工作区继续拦截新单（包括过了本地 30 分钟）；其他无遗留的工作区不因此锁住。晚到通知仍按可信 Paddle 实扣时间判断。
3. 只在上述条件和独立授权均达成时启用固定结账。现有 Origin 发布链以 `ORIGIN_ENV_*` secrets 生成运行值，`ORIGIN_ENV_PADDLE_WORKSPACE_FIXED_CHECKOUT` 对应 Origin 的 `PADDLE_WORKSPACE_FIXED_CHECKOUT`；该变量没有单独的 GitHub `vars` 转发。不要把配置提交仓库。先发布兼容代码并读回 `off`、102 就绪和旧实例停止，再在受控 sandbox 使用 `PADDLE_ENVIRONMENT=sandbox` 和同环境的 API key、webhook secret、页面客户端令牌、已同步价目及已认可付款域。由获授权操作者设 `on` 并经 Origin 发布确认为实际运行值，用获授权夹具核对同笔订单刷新仍是同一 Paddle 交易，付款后应用独立回查真实实扣；不使用真钱。`PADDLE_SANDBOX_CHANGE_QA_SCOPE` 不控制首购，不能用它把这里的入口限制到一个工作区。
4. 正式收款前另行审批：受控 sandbox 验收、旧链接排空、销售地区与价目获批、正式告警接收方就绪、正式 API 和付款域均已核实后才能切 `PADDLE_ENVIRONMENT=production`；确保 `ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION=on`、正式密钥/验签/客户端令牌一致，再启用固定结账。这套部署只配置一个 Paddle 环境；不得把沙盒凭据和正式通知混用。出现问题先关闭旗标并保留 102 及兼容处理器，继续核对既有订单到终态；不回滚到会重发旧链接的代码，不删槽或历史。

迁移不对旧 `billing_subscription` 或旧 `paddle_checkout_claim` 建唯一约束。新表各自唯一：`paddle_checkout_slot.workspace`、`paddle_checkout_attempt.transaction_key`。生产已有重复订阅**不会**因为这两个新索引失败；不能因此结论为“没有重复”。旧领取按工作区用 058 已有的 `paddle_checkout_claim_workspace` 索引等值查找，102 不再为这个已存量的表重建冗余索引。若此前曾部分初始化新表，先确认下面的新表键无重复，遇结果先人工排查，不靠删索引继续发布。

## 迁移 102 的启动与恢复

- 102 不回填或改写旧业务记录。先单独提交表结构与可选字段，再逐条安装索引、等待各索引就绪，并读回核对两个新唯一约束的列；之后安装新函数，最后单独切换投影并写版本回执。旧认领函数保留，准备阶段的旧后端仍执行原投影。不使用跨 DDL、索引和业务数据的长事务。
- 旧执行器一段 SQL 报错就中止启动，不自动重试；已经提交的部分 DDL 可留下，版本回执不会提前写成 102。新执行器每个幂等阶段只在驱动确认可重试的提交冲突上最多尝试四次，连接断开、未知结果或其它错误不在同一轮盲重放。不判断为“新库”来重做旧迁移。重新启动会按已记录版本继续，已提交的定义不会重新创建；对明确失败的本迁移索引才尝试一次重建。再失败先停发布，禁止手工改版本、删历史或打开直购。
- 发布前隔离演练应钉住生产 fork、TiKV、排水配置与旧后端 `cc84a8c2`。用 [矩阵夹具](../../server/test/paddle-checkout-102-matrix.ts) 连续运行 10 次，覆盖并发旧版签发和验签付款出队，只用合成业务记录；输出逐轮迁移耗时/重试数、旧 HTTP 状态/耗时、实际重叠及旧权益只开一份。运行脚本只接受独占环回 TiKV，不接 Paddle。演练让同笔通知顺序到达、不同订阅并发；旧版对同笔通知的完全并发收件冲突，在无 102 的对照已有，不能把这项既有错误算成迁移问题，也不能拿正常流量的演练证明它已修。向操作人核实真实监控窗口和旧进程退出后再安排开闸，不能拿这些样本当生产延迟上限。

## 回退

**固定结账从未开启，且无固定交易待核对：** 可恢复兼容的旧版（本次实测基线 `cc84a8c2`），保留迁移 102、新表、唯一索引、版本记录和付款审计。旧后端就绪检查及正常迁移入口都以「是否还有本版未安装的迁移」为准；它携带的最高版本为 101，但数据库已是 102，不会回写 101 或撤销 102。旧签发只写 `paddle_checkout_claim`，新列为可选，原字段/枚举类型未变；槽位和交易的两个唯一索引不限制旧表写入。旧通知处理调用数据库内安装的兼容认领函数；正式格式的已付款通知使用同一个规范槽位键，不建立第二个槽位。隔离回归以真正的旧后端在 102 上签发，用合成 sandbox/live 格式通知开通 3 席，不接触 Paddle。恢复旧客户入口仍需独立授权，旧版可购买不代表旧版已具备防重能力。已经发出的旧凭证在新版可按可信实扣时间认领迟到通知；不可据此假定旧进程能接管新版的全部迟到核对语义。

**固定结账曾开启，仍有在途、已付未开通或结果不明：** 先用支持 102 的兼容版本关闭新签发，保留验签通知、核对和重复订阅告警。不要退至旧签发器：它不会读槽位、可能再发一笔旧领取，也不能接管新版 `origin=api` 交易绑定；旧官网可能继续签发新的 provider 交易。等每笔固定交易经 Paddle 独立验证已作废且未付，或已付款且通知、权益及必要的重复告警已经落地，再由值班者核对待处理回执和旧入口状态。未查清时继续用兼容版本或向前修复，不删槽、不降版本、不凭超时或缺通知释放；不同时开启新旧两个签发入口。即使固定结账从未开启，切回旧签发器前也要排空无法确认的旧付款：旧版同一工作区再签发时会删除本地过期的旧领取。若客户其实已在旧有效期内付款、而通知还没到，删除后新版也无法按原凭证自动认领，只能凭 Paddle 工单与账本走人工核对。混跑或排空时必须停止旧签发，不得只看本地过期。选择回退的理由、交易终态和供应商回执留在运营审计。

## 上线前由获授权的操作者只读执行

选择当前 `_system` 和目标 `sandbox` 或 `production`，按块执行。不要在报告附回执凭证、全量账本、原始付款链接或客户数据。

```surql
-- 已绑定工作区、仍可能收费的多订阅；不返回客户邮箱或支付明细。
SELECT * FROM (
  SELECT environment, quota_claim.workspace AS workspace, count() AS n
  FROM billing_subscription
  WHERE environment = $environment AND quota_claim.workspace != NONE
    AND status INSIDE ["active", "trialing", "past_due", "paused"]
  GROUP BY environment, quota_claim.workspace
) WHERE n > 1;

-- 旧表：仍未消费的领取只作清单，不能当作未付款；迁移前不引用新列。
SELECT workspace, count() AS unconsumed_legacy
FROM paddle_checkout_claim
WHERE (environment = $environment OR ($environment = "sandbox" AND environment = NONE))
  AND consumed_by = NONE
GROUP BY workspace;

-- 102 安装后才执行其余三条。
SELECT * FROM (
  SELECT workspace, count() AS n FROM paddle_checkout_slot GROUP BY workspace
) WHERE n > 1;
SELECT * FROM (
  SELECT transaction_key, count() AS n FROM paddle_checkout_attempt
  WHERE transaction_key != NONE GROUP BY transaction_key
) WHERE n > 1;
SELECT workspace, count() AS pending_legacy
FROM paddle_checkout_claim
WHERE (environment = $environment OR ($environment = "sandbox" AND environment = NONE))
  AND checkout_attempt = NONE AND consumed_by = NONE AND legacy_retired_at = NONE
GROUP BY workspace;
```

第一条只覆盖**已绑定**的订阅；历史第二笔付款若没被认领，必须按确定的旧领取与 Paddle 交易再核，不能仅凭相同客户、近似时间或返回 0 行下结论。数据库操作只需在批准的环境查看该工作区必要字段。

## 客户提示与支持处理

- `reserved` 代表没有获得调用 Paddle 的许可，可以由原付款人跨进程接着走；到期且仍是这个状态才可自动释放。锁内转为 `creating` 后只允许首次发送，新进程绝不重发。每分钟有资格复核一次，运行阻塞和供应商延迟会延后。首次 POST 可能已成功但响应丢了；核对依据是同环境和同客户下唯一的 `custom_data.workspace_checkout_intent`，并校验该单的套餐、固定价 ID 和席位。0 条、多个命中、不完整分页、网络错误都不释锁。
- `open` 可返回同一笔交易。另一管理员不会得到他人的付款链接；原付款人想换套餐或席位，须先安全取消旧交易；过期时巡检以同一规则处理。只能在独立 GET 确认仍可取消且没有待处理/已捕获付款时请求取消，之后须再 GET 确认已取消、没有订阅或待处理资金。取消响应不清楚只继续 GET，不自动重发。若已经付款则等可信通知；已有有效订阅不能另开，无需向客户索取第二笔钱。
- 5 分钟后仍不能确认时，下一轮将为同一意图编号发一次公司告警：只含环境、内部意图编号和核对失败类别，不含付款链接、密码或原始凭证。等候页给出“正在核对，不要重复付款”，可重新核对。值班接单，记录首次和最后复核时间，马上核对状态；15 分钟仍无可判断的 Paddle 证据就开正式 Paddle 支持单并回复客户。离线或 Paddle 未给出结论期间，系统不能安全承诺固定解锁时限。
- 查到准确交易：已付则原单推进；确认还未付且可安全取消时由获授权运营从 Paddle 正规入口作废，继续等待系统独立读回。旧链接按购买时保存的领取摘要、客户、环境找对应记录；看不到它的付款不代表没有。
- 若一笔真正不明的创建无法在 Paddle 查到，只有 Paddle 在正式工单**明确确认该环境、客户、内部意图对应请求未创建可付款交易，也没有可能迟到的写入**，且另一名授权运营独立复核，才允许在受限主机调用 `server/scripts/billing/review-workspace-checkout.ts`。使用准确的 `--environment`、`--attempt` 或 `--legacy-claim`、`--paddle-confirmed-no-chargeable-order`（正式工单编号）、`--operator`、`--reviewer` 和 `--apply`。工具不替人证明工单内容；它只核对同一槽/领取、再次查 Paddle 并把不同的两名操作人、工单和时间写入审计。已绑定交易、有匹配、多笔、失败或者状态已经变动都不能用“未创建”分支提前释放。对于旧领取，发现的相关交易必须全部确定取消且无付款或订阅，否则保留；有限列表负结果不是证据。只有操作人可做判断，不提供网页上的强行释放按钮。怀疑重复不能先删数据库记录。
- 两个旧付款都正常扣款：只认领第一份，第二份同环境只建一条持久公司告警和人工复核记录；不能凭另一个付款用的是同一个客户就自动认定属于同一工作区。恢复期间如第一份已撤销但另一份仍可能收费，仍不发第三单。运营处理两份订阅及适用退款，不自动退款。

## Paddle 合同与验证边界

[Paddle SDK 重试合同](https://developer.paddle.com/sdks/libraries/)没有为任意创建操作提供客户端幂等键；[创建交易](https://developer.paddle.com/api-reference/transactions/create-transaction/)和[交易列表](https://developer.paddle.com/api-reference/transactions/list-transactions/)用来建立及正向恢复绑定，[更新交易](https://developer.paddle.com/api-reference/transactions/update-transaction/)和独立 GET 核对取消。[向结账传递固定交易](https://developer.paddle.com/build/transactions/pass-transaction-checkout/)不需要再传商品项。正式环境的令牌权限、站点配置、现有地区授权口径及真实支付链路均不是 fork 测试的证明。
