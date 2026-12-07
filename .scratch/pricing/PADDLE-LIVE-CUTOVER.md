# Paddle 正式收款切换清单

## 仍需老板拍板事项

- [ ] **新用户默认试用资格（D27）**：维持仅运营显式授予，还是开放默认自助试用？当前没有默认资格，保留现状时须落实未开通客户的运营指引和认领值班。若开放，先实现并验收再上线，不把测试账号的临时授权当成默认策略。
- [ ] **Team 试用承诺**：[公开价格页](../../marketing/src/pages/pricing/index.astro)写「14 天、无需绑卡」，而[产品 schema](../../shared/sql/system/026-explicit-pro-trial.surql)只允许 7 天，D37 没有改时长。老板定改营销文案（也要对齐资格）还是改产品机制；负责人在切换前落地并复验，不用现有 7 天兑现 14 天承诺。
- [ ] **法律内容库（D38）**：确认首发沿用已定的「商用与试用暂不承诺法律内容库」。如改为包含，另定内容范围、许可和交付验收；CNY Business 的工作区模板不等于法律内容库。
- [ ] **正式价格与公开映射**：负责人提交正式目录核对结果，由老板批准在售价格 ID、币种、结算周期、税口径和将用于构建的 `PUBLIC_PADDLE_PRICE_MAP`。批准范围须区分当前报价、仍可能续费的旧价和非托管项；旧价不得发布到结账入口。
- [ ] **切换窗口**：老板批准开始/停止时间（注明时区）、首笔正式验收、值班与是否开启自动开通。记录批准号、候选发布 SHA 和回退负责人；任何阻塞项未闭合，不开正式收款。

依据：[定价](PRICING.md)、[产品决策](../product-decisions.md)、[发布手册](../../docs/runbooks/production-release.md)。以下命令只供获批后的负责人执行；命令从仓库根目录运行（Dashboard / Actions 步骤不需要 shell）。只在可信环境安全注入配置，不在命令行、仓库、工单或截图中留存密钥、令牌、门户 URL 或客户数据。

## 1. 确认上线前置事项

- [ ] **执行人：老板办理，负责人复核。命令/操作：**在 Paddle 正式 Dashboard 完成账户验证与银行账户设置，确认域名批准并把默认付款链接设为营销站定价页；申请 Professional services / Implementation services 税类（未批准时按 D25 记录并用 `standard`），获正式批准后按 A1 申请支付宝。按 D19 / A2 / A3 在首笔正式付款前完成经营名称及营业税登记。
  **验证：**只登记批准/完成状态、未批项目及责任人；在隔离 sandbox 重验区域、条款勾选、付款、已签名通知、退款/重放幂等。**回退：**任一上线必需项未完成就停在 sandbox，不启用新正式入口；不撤销已完成的登记。
- [ ] **执行人：负责人。命令/操作：**在正式 Dashboard 准备 API key、live 客户端 token 和启用且接收 `platform` 事件的通知目标，使用公网 `/api/billing/paddle/webhook` 的完整 HTTPS 地址，配置原有事件集和独立的正式 webhook secret。按[发布手册](../../docs/runbooks/production-release.md#paddle-托管工作区正式开通)把 `PADDLE_ENVIRONMENT`、`ORIGIN_ENV_PADDLE_API_KEY`、`ORIGIN_ENV_PADDLE_WEBHOOK_SECRET`、`PUBLIC_PADDLE_CLIENT_TOKEN` 与正式价格映射成套备好；暂不激活，`ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION=off`。
  **验证：**环境、凭证与目标一致；权限满足目录同步（若执行）、结账、门户及通知对账。通知目标在同一路径下唯一且非仅模拟；第 4 步验证事件集，第 7 步验证真实签名。**回退：**未激活时保留原运行配置；如已收到正式事件，保持其验签和入账，不直接切回 sandbox，见第 7 步。

## 2. 正式 Paddle 目录与服务端价格映射（#515 / #521）

- [ ] **执行人：负责人；目录由老板批准。命令：**若需同步正式目录，在只注入正式环境配置的可信 shell 用[目录同步脚本](../../server/scripts/billing/sync-paddle-catalog.ts)先预览，批准后才加 `--apply`。目录已正确时不写。

  ```bash
  PADDLE_ENVIRONMENT=production pnpm --dir server exec bun run --no-env-file scripts/billing/sync-paddle-catalog.ts
  PADDLE_ENVIRONMENT=production pnpm --dir server exec bun run --no-env-file scripts/billing/sync-paddle-catalog.ts --apply
  ```

  **验证：**逐项核对 `custom_data.plan_code`、价格归属、金额、周期、币种和税（CNY 含税，USD/EUR 不含税）；确认新旧价格及归档状态，再把批准的当前报价准备为公开映射。**回退：**预览无需回退；已写入时暂停公开入口，与负责人逐项核对 Paddle 变更，按批准的目录基线恢复可售项，不删除有交易或还在续费的价格。
- [ ] **执行人：负责人在主机执行，使用 SurrealDB root 控制面身份连接目标命名空间的 `_system`**，不用 Web 用户、运营账号或应用业务会话。确认迁移 065 / 066；`HOSTED_PRICE_MAP` 指向主机上未入库的绝对路径，JSON 只含 Team / Business 托管的「价格编码 → 正式价格 ID」，在售月付、年付、CNY 一次性年付全覆盖；同编码的旧续费价另分批。安全注入 `SURREAL_URL`、`SURREAL_ROOT_USER`、`SURREAL_ROOT_PASS`、`SURREAL_NS`（默认 `main`）。**命令：**先验 sandbox，再对 production 用相同流程（下方示例）；对正式写入，必须确认已获批发布包含 #521 的版本。核对实际主机代码的 #521 版本支持 `PADDLE_PRICE_MAP_API_KEY`（回退到 `PADDLE_API_KEY`，须有目标环境的 `price.read`）；若设置了 `PADDLE_ENVIRONMENT`，必须与 `--env` 相同。

  ```bash
  pnpm --dir server --silent exec bun scripts/billing/paddle-hosted-price-map.ts --env production --file "${HOSTED_PRICE_MAP:?请先设置托管价格文件绝对路径}"
  pnpm --dir server --silent exec bun scripts/billing/paddle-hosted-price-map.ts --env production --file "${HOSTED_PRICE_MAP:?请先设置托管价格文件绝对路径}" --apply
  ```

  **验证：**[映射脚本](../../server/scripts/billing/paddle-hosted-price-map.ts)在 #515 默认只预览数据库；[#521](https://github.com/MainListActivity/surreal_ck/pull/521) 尚未合入，才增加两种模式下的目标 Paddle 价格归属/编码校验（含归档价），以及只读 HTTP 预览与 WebSocket 事务写入。只看到旧版 dry-run 输出不算核实 Paddle 归属。核对预览的 `environment: "production"`、`mode: "dry-run"` 与逐行 `insert / exists / conflict`；冲突必须审查并安全备份原记录（`previous` 可能不完整）。确认 Team / Business 分别指向已发布的 `hosted_team_v1` / `hosted_business_v1`（`max_v4`），再用同一文件 apply。退出码 0、`mode: "apply"`、`verified: true` 表示写入和回读成功；重跑预览应全为 `exists`。
  **回退：**预览不写；事务失败先核实回读，再预览，不盲目重试。已提交则先停新增收款，由负责人按备份审计恢复本批改动，确认没有认领或续费依赖后才删除本批新增映射；不改历史绑定、不影响 sandbox。

## 3. 发布失败告警（#524）

- [ ] **执行人：负责人安装/检查，自动发送。命令：**先确认公司系统已应用 `surreal-ck-operations` schema 077；按[安装手册](../../docs/runbooks/surrealdb-offsite-backup.md)由获授权的主机管理员更新发布告警 helper，确认部署身份可执行并有配置读取、回执目录写入权限；本地用假配置测试。

  ```bash
  python3 scripts/deploy/ops-alert/sck-ops-alert.test.py
  install -m 0755 -o root -g root scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
  # 已有 release id 时在主机只读核验（先设置 RELEASE_ID）
  scripts/deploy/origin-release.sh --status "${RELEASE_ID:?请先设置发布编号}"
  scripts/deploy/origin-release.sh --log "${RELEASE_ID:?请先设置发布编号}"
  ```

  **验证：**按[发布告警手册](../../docs/runbooks/production-release.md#生产发布失败告警)，主机在 `failed` / `rolled-back` 终态发送，CI 的 Hono origin 作业失败时通过 SSH 补发 `sck-ops-alert --company-only`。在隔离演练或已有失败 run 上核对公司 `ops_alert` 的 `critical`、run 链接、完整 SHA、state 和诊断码，以及同一 run 共用一份送达回执；`job_failed` 不等于回滚。另核对公司 incident 值班出口，告警不发给老板。不为验收制造生产故障。**回退：**安装异常先恢复上一个受审 helper 并用 Actions、主机发布状态及日志人工值守；告警发送失败不代表发布成功或回滚成功，按发布手册核对终态。

## 4. 只读就绪检查（#513）与 Web 登录（D32）

- [ ] **执行人：负责人运行，自动检查；负责人登记人工项。命令：**按[就绪手册](../../docs/runbooks/paddle-readiness.md)注入目标环境的 `PADDLE_API_KEY`、`PADDLE_WEBHOOK_SECRET`、`PADDLE_WEBHOOK_URL`、`OIDC_ISSUER`、`PUBLIC_PADDLE_PRICE_MAP` 和上述 SurrealDB root 配置；每条只带对应环境，正式报告留在受控位置。

  ```bash
  pnpm --dir server --silent exec bun scripts/billing/paddle-readiness.ts --environment sandbox
  pnpm --dir server --silent exec bun scripts/billing/paddle-readiness.ts --environment production > paddle-readiness.json
  ```

  **验证：**stdout JSON 含 `environment`、`ready` 和 `checks`（`pass / fail / manual`）；stderr 是「通过 / 缺口 / 需人工确认」摘要。自动项不得有 `fail`；有人工项时一定为 `ready: false`、退出码 1，即使其余全通过；调用错误也退出 1，查看 `invocation`。登记 `customer.write`，以及仅凭只读响应无法证明时的 `customer_portal_session.write`；不要发 POST 试探权限。脚本检查全部公开价格条目（含非托管）及有效托管价；第 2 步工具只接受托管价，非托管映射报缺口须停下核定公开范围/独立处理，不伪造商用绑定、不跳过 `fail`。脚本也不能证明真实 webhook 签名或投递。
  **回退：**检查只读，无需撤销；任何缺口都保留开关 `off`，修正目标配置后重跑。
- [ ] **执行人：负责人（配置由 ma_hono 管理员维护）。命令/操作：**用目标 `VITE_OIDC_CLIENT_ID` 和已验证邮箱的测试账号退出重登，离线解码新签发的 **access token**，不要使用 ID token 或在线解码器。应用内发起结账的请求是 `POST /api/workspaces/:slug/billing/checkout`，在 sandbox 从 UI 验证，不完成正式付款。
  **验证：**access token 有有效的 `email` 与布尔值 `email_verified: true`，仅 OIDC discovery 通过不算。验证账号应能取得结账凭证（201，仍须符合工作区授权）；未验证或缺声明返回 403，见[结账校验](../../server/src/billing/paddle-checkout.ts)。**回退：**缺声明即停切；管理员在该 Web 客户端恢复 `email_verified=user_field:email_verified` 的自定义 access-token claim，重登复验。若 IdP 变更造成其他问题，按其受审配置回退并保持正式入口关闭，不放宽结账校验。

## 5. 商用生命周期与失效只读（D33 / D40 / D41）

- [ ] **执行人：自动处理已签名 webhook 和权益刷新；负责人在隔离 sandbox 或本地测试核验。命令：**在有本地 SurrealDB 测试实例的环境运行下方测试（不连接生产）。D33 部署检查 065 / 066，D40 检查 #528 及迁移 070。

  ```bash
  RUN_LOCAL_SURREALDB_TESTS=1 pnpm --dir server exec bun test --preload ./test/setup-env.ts ./src/billing/paddle-webhook.integration.test.ts ./src/meeting/hosted-transcription-quota.test.ts ./src/product-entitlement/service.test.ts
  ```

  **验证：**
  - 首次认领绑定对应已发布商用修订；同档续费保留修订，只有确认换档才重绑。缺映射进入复核/公司 `ops_alert`，不只发资源配额；付费后不显示试用倒计时。Team/Business 每席每月共享 AI 200/600 credits、转写 5/15 小时，年付不结转。
  - `past_due` 72 小时保留原修订和本期剩余额度，跨月不新发，转写不走旧不限路径；期末取消到期、宽限到期或立即取消均进入失效。曾托管者 AI 停用、转写上限为 0、资源进入留存规则；从未托管者不受影响。
  - 换档立即按新档上限，已用量保留、不按天折算，降档超额不追扣但当期不能再用。已批准全额退款按立即失效；拒付立即撤付费权益并告警；部分退款只记账并发告警。核对事件重放保持幂等。
  **回退：**暂停新增正式结账和自动开通，保留已签名事件与审计，运营接手复核和对账。不得删除迁移、恢复已撤销权益或手改已有订阅快照；如必须回滚应用，按发布手册确认目标兼容和门禁，优先前向修复。
- [ ] **执行人：负责人验收，自动执行只读保护。命令：**D41 决策已入 main（#529），实现 [#532](https://github.com/MainListActivity/surreal_ck/pull/532) 尚在复核，不能把决策当作已部署。实现获批合入后核对目标 SHA 的系统库迁移 072 与工作区迁移 092（合入时如改号，以目标 SHA 为准），同一隔离环境运行：

  ```bash
  RUN_LOCAL_SURREALDB_TESTS=1 pnpm --dir server exec bun test --preload ./test/setup-env.ts workspace-read-only
  ```

  **验证：**曾托管且已失效的工作区，participant/employee RECORD 会话写入受 schema 限制，受保护服务端写入返回 409 `workspace-read-only`，Web 显示只读提示、禁用写操作，仍可读和导出；复验有效订阅恢复写入、未托管工作区不变。数据库 Owner 直连仍可改存量数据，零增长配额仍有效；不改 fork。首个真实付费客户失效或发现绕过被利用时，升级给老板重评。**回退：**缺实现、迁移或验收就停切；上线后若保护异常，先关闭新增收款，保留数据、留存和权限限制，前向修复；不拆 schema 守卫来恢复写入。

## 6. 客户门户（D34）

- [ ] **执行人：负责人验证权限与 sandbox，自动创建会话。命令：**以工作区所有者和计费账户管理员分别在账单页点击「管理订阅」，对应 `POST /api/workspaces/:slug/billing/portal-session`；用本地测试复验拒绝路径。

  ```bash
  RUN_LOCAL_SURREALDB_TESTS=1 pnpm --dir server exec bun test --preload ./test/setup-env.ts ./src/billing/workspace-billing.integration.test.ts
  ```

  **验证：**[路由](../../server/src/routes/workspace-billing.ts)只为当前 `PADDLE_ENVIRONMENT` 中与该工作区已绑定订阅匹配的 customer 建会话，用服务端 `PADDLE_API_KEY` 的 `customer_portal_session.write`。符合条件才显示入口；返回不缓存的临时 URL，在新窗口打开正确环境。普通成员、未绑定或 customer 不匹配不应得到链接（已认证但无权为 403）。只验证支付方式和取消，席位与换档由支持在 Paddle 办理，经签名 webhook 同步；不建应用内表单。
  **回退：**环境或权限不符就停切，重新配置已批准的同环境 key 再验证；上线故障让人工支持接手，不共享门户链接或撤掉授权检查，保留 webhook。

## 7. 批准后发布、验收与回退

- [ ] **执行人：老板批准，负责人发布。命令/操作：**用受审且通过 Quality gate 的 main SHA，经[发布手册](../../docs/runbooks/production-release.md)的当前获批入口成套发布正式 origin 与相同环境的前端构建，先保持 `ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION=off`。如自动发布仍暂停，不自行解禁；采用手册允许的 `Deploy origin (manual)` 与匹配 SHA 的 `Frontend recovery` 审批路径。核对前六步的回执及运行配置后，经老板批准设为 `on` 并发布 origin 和营销站。
  **验证：**发布终态与运行 SHA 正确；`/health` 正常；营销站在正式环境按区域用批准的价格、展示条款版本且须勾选。老板批准并执行首笔受控正式交易（选最低价的获批在售托管项），负责人核对正确币种、金额、税、席位、签名入库、`quota_state=claimed` 与配额；按批准安排全额退款，核对退款事件、账目及 D40 失效。按手册抽查同一计费账户 24 小时内最多一次成功的首次自动开通，以及 `review_required` 和公司告警，不为触发复核擅自制造付款。
  **回退：**先把 `ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION` 恢复为 `off` 并走同一发布门禁；确认工作区新结账入口关闭，同时停止分发正式付款链接（该开关不撤销已发出的付款链接），核查在途订单。已有正式交易时继续用正式 webhook 验签、入账和人工处理，不能直接改回 sandbox 或丢事件。代码发布回退按手册重发上一个兼容、受审、Quality gate 通过的 SHA，保留数据库和账本，只有目标终态 `healthy` 才算完成。
- [ ] **执行人：自动对账/告警，负责人值守。命令/操作：**在隔离 sandbox 验证签名失败 401 与处理失败 5xx 告警（也可运行下方本地测试）；正式只读检查 Paddle 投递、origin 日志和公司值班队列。确认 `notification_setting.read`、`notification.read`；记录 API key 到期日，提前 14 天轮换。

  ```bash
  pnpm --dir server exec bun test --preload ./test/setup-env.ts ./src/routes/paddle-webhook.test.ts ./src/billing/paddle-reconciliation.test.ts
  ```

  **验证：**同类 webhook 连续失败超过 5 次触发告警，同类每 UTC 分钟最多一次；成功或整分钟空档后重新累计。对账启动时执行、随后每 6 小时查近 7 天（留 15 分钟给正常投递）；缺失日志有 `event_id` 和 `notification_id`，按原事件核对后才人工重放，重放不得重复记账。**回退：**异常时停新增付款并转人工对账，保留正式通知目标和有效 key；对账任务不自动重放。轮换失败则恢复尚有效且同环境的旧 key，复验权限和出口后再继续。
