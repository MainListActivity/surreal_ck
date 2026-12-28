# 生产登录态验收（prod-qa）

把「待 QA 登录态核验」清单固化为可一键运行的自动化验收。只读优先；写操作项默认不跑。

## 运行方式

GitHub Actions → `Production QA acceptance` → Run workflow → 选择验收项。

本地：

```bash
cd web
QA_BASE_URL=https://l.maplayer.top \
QA_LOGIN_EMAIL=... QA_LOGIN_PASSWORD=... QA_WORKSPACE_SLUG=... \
node_modules/.bin/playwright test --config e2e/prod-qa/playwright.config.ts e2e/prod-qa/items/d45-workspace-switcher.spec.ts
```

凭证只从运行时环境变量读取，绝不写进仓库、日志或截图。只用专用 QA 工作区与 QA 账号。

## 项 → 文件 → 写操作 → 所需 secret

| 项 | 文件 | 写操作 | 需要的 secret / 前置 |
| --- | --- | --- | --- |
| #577 匿名可验部分 | `items/anon-i18n-577.spec.ts` | 否 | 无（匿名） |
| D45 切换器 panel 冒烟 | `items/d45-workspace-switcher.spec.ts` | 否 | `QA_LOGIN_EMAIL` / `QA_LOGIN_PASSWORD` |
| #580 RecordPicker | `items/record-picker-580.spec.ts` | 否（只读检索+核验，不选中写入） | 同上；QA 工作区需含引用字段的工作簿 |
| 07h LIVE 跨 tab | `items/live-cross-tab-07h.spec.ts` | **是**（新建专用工作簿，编辑后移入回收站，独立读回） | 同上 + `QA_ENABLE_WRITE=1` |
| AI 慢模型静默期 | `items/ai-silent-period.spec.ts` | **是**（消耗 AI 额度） | 同上 + `QA_ENABLE_WRITE=1` |
| AI-006/007 提案卡与快照 | `items/ai-proposal-cards.spec.ts` | **是**（触发提案；不点确认） | 同上 + `QA_ENABLE_WRITE=1` |
| #511 断线续读 | `items/reconnect-resume-511.spec.ts` | **是**（AI run + CDP 断网） | 同上 + `QA_ENABLE_WRITE=1` |
| #550 试用单次消费 | `items/trial-single-use-550.spec.ts` | **是**（一次性消费，不可复跑） | 同上 + `QA_ENABLE_WRITE=1`；QA 账号须未消费过试用 |
| #551 额度用尽停转写 | `items/transcription-quota-551.spec.ts` | **是** | 同上 + `QA_ENABLE_WRITE=1`；需运营预置接近用尽的配额帧 |
| #557 访客等候室 | `items/guest-waiting-room-557.spec.ts` | **是**（建会议+准入，结束会议；整组最后跑，房间到期前可能阻止回收站操作） | 主账号 + 匿名访客 context（无需账号）+ `QA_ENABLE_WRITE=1` |
| VO04 办公室页 | `items/vo04-office-page.spec.ts` | 否 | 主账号 + `QA_MEMBER_EMAIL`/`QA_MEMBER_PASSWORD` |
| /ops/ 配额页 | `items/ops-quota-readonly.spec.ts` | 否（严格只读，路由层拦截一切非 GET/HEAD） | `QA_OPS_EMAIL`/`QA_OPS_PASSWORD`；匿名子项无需凭证 |
| MCP OAuth | `items/mcp-oauth.spec.ts` | 否（只到授权页，不点授权） | discovery 匿名；授权页用主账号 |
| claims-vertical | `items/claims-vertical-573.spec.ts` | 部分是（xlsx 导入闭环，结束清理；token 核验只读） | 主账号 + `QA_ENABLE_WRITE=1`；`QA_CREDITOR_TOKEN`（可选 secret） |
| VER/VO | `items/ver-vo-579.spec.ts` | 部分是（生命周期动作；只读核验默认跑） | 主账号 + member；生命周期需 `QA_ENABLE_WRITE=1` 且 QA 工作区已有员工 |
| 登录后合成监控 | `items/synth-monitor.spec.ts` | **是**（QA 工作区内写一行随即删除） | 主账号 + `QA_ENABLE_WRITE=1`；由 `Post-login synthetic monitor` workflow 每日+发布后自动跑（zh/en 各一遍，UA 带 SckSynth/1 标记） |

GitHub 配置（仓库管理员创建，本自动化不创建、不读取内容）：

- secret `QA_LOGIN_EMAIL`：专用 QA 账号邮箱（主角色：主持人/管理员）
- secret `QA_LOGIN_PASSWORD`：专用 QA 账号密码
- secret `QA_MEMBER_EMAIL` / `QA_MEMBER_PASSWORD`：第二成员（普通成员，多角色项）
- secret `QA_OPS_EMAIL` / `QA_OPS_PASSWORD`：运营账号（/ops/ 只读项）
- secret `QA_CREDITOR_TOKEN`：债权人门户有效 token（可选；缺失则该项 skip）
- variable `QA_WORKSPACE_SLUG`：专用 QA 工作区 slug（非机密）

## 合成监控调度与告警

`Post-login synthetic monitor` workflow：每日 cron + `Deploy production` 成功后各跑一遍 zh/en 全链路
（登录 → 工作区 → 打开表 → 写一行 → 刷新可见 → 删除 → 退出）。连续 2 次失败经公司 ops_alert 告警
（severity warning → 一般任务，非 P0；发布后触发用「发布回归」标题；投递失败下轮重发）。
凭据未配置时 skip 不记失败——QA 工作区就绪、secret 配置后自动启用。演练：`workflow_dispatch`
勾选 `validate_alert_path` 发送 [演练] 标题告警验证链路。合成流量 UA 含 `SckSynth/1`：
edge 给 rum_vital/rum_error 行打 `syn=1`（读出默认排除），API 分钟聚合不收录。

同一监控每轮还会查 `Production QA acceptance` 在主线上的手动运行：最近一次失败或被取消、挂起超过 3 小时、
超过 7 天没有成功跑过，或连续 3 轮查不到状态，都会以 `prod-qa:acceptance` 告警一次，恢复后再通知一次。

### 写入保护

写入类验收只在 `QA_WORKSPACE_SLUG` 指定的合成工作区（`qa-` 或 `kit-` 开头）运行。目标是受保护的巡检工作区、
不是合成工作区，或登录后被带到别的工作区，都会直接失败，不写入也不显示为跳过。
巡检自己的 `synth-monitor` 用例除外，它只在巡检工作区写一行并随即删除。

会消耗 AI、转写额度或一次性试用资格的项，在「全部」类选项里一律跳过，只有单独选中才跑。
`claims-hints` 会调用 AI 且没有对应选项，只能在本机设 `ITEM=claims-hints` 运行。

## fixture 自检

网页改动也会让自检失效，所以它同时接在 `test:private-meeting-browser` 后面，随主干门禁的浏览器作业运行。

`fixture-selftest/` + `fixture/fake-idp-server.ts` 复刻登录链路结构（应用 → IdP 表单 → 回调 → 应用），
在本地/CI 无需任何 secret 验证脚本逻辑：正确凭证登录成功、错误凭证报错可读且不含密码、
表单缺失时报错含诊断、断言失败消息可读。workflow 每次运行先过 fixture 再跑验收。

## 设计口径

- **断言失败报错可读**：所有 expect 带中文消息；登录 helper 报错只含 URL 路径与 frame 诊断，绝不含凭证。
- **skip 而非 fail**：前置条件缺失（无引用字段工作簿、额度未用尽、凭证未配置）一律 skip 并说明原因，不误报失败。
- **选择器校准**：首次对生产运行可能需要按实际 UI 微调选择器——这是批量编写登录态验收的正常迭代成本，失败截图在 artifact 中。

### WSS 票据到期（单独手动，默认关闭）

自动门禁使用一次性 TLS/JWKS、正式 participant ACCESS、60 秒合成票，在固定生产 fork + TiKV
上验证原连接。测试签发器仅用于创建合成票，不代替真实 IdP 签发策略。代码门禁照常运行，文档快道不运行。

降到一小时及之后认证/存储变更时，另用本工作流的 `wss-ticket-expiry`。仅限受保护 main
显式选择该项并勾 `enable_write`；不属于 `all-*`，不调用普通 QA 登录，不上传帧或 artifact。
操作员预先用两个专属、可轮换的合成人员，以**真实网页客户端**在仅用于此项的隔离工作区取 participant
票，主体和见证者不同。不要使用个人账号、管理员、客户库、IdP cookie、密码或广域管理令牌。

* 手动项配置在 main-only 的 production environment；复用网页客户端 ID 与 audience，并设置
  `QA_EXPIRY_NS/DB/SUBJECT/WITNESS/REVIEWER_ID`（实际为五个 `QA_EXPIRY_` 前缀变量）。
  数据库名限定为 `qa_wss_*` 或 `ws_qa_wss_*`，必须另由操作员确认是真正隔离的合成库。
  两账号在其中只能对专设 `qa_wss_expiry_probe` 记录读写，表允许 LIVE，具备字符串字段
  `marker`；由操作员事先配好，不在探针中建表或改权。预先保留源端验签、认证和专属账号身份依据。
* 通过受限 secret 输入原票 `QA_EXPIRY_SUBJECT_TICKET` 和稍晚签发的 `QA_EXPIRY_WITNESS_TICKET`。
  不通过命令参数、聊天或日志传票。原票签发生命必须 ≤3600 秒，见证票至少比原票晚到期 15 秒
  （建议 2 分钟），原票需要留足启动和人工确认时间；可预先等待，使 runner 不必空等一小时。
  执行后删除这两个临时 secret 并撤销合成会话，不把生产验收作为日常签到。
* 提前配置单独的 environment `wss-expiry-disable-ack`，将指定人工操作者设为 required reviewer。
  并行的确认 job 等待此人审批；观察 job 使用另一个 environment，不会等待自己的审批。
  缺保护、票或绑定，或查询保护/审批的 GitHub Actions 只读权限不足，验收报阻塞，不算通过。
* 操作者看到观察 job 的 `phase=awaiting_owner_disable` 后，**才**停用该次指定合成主体，
  在其原网页会话独立确认真实 IdP 拒发新票，保存私下依据；5 分钟内在确认 job 的环境审批备注
  **原样**填写观察 job 给出的一次性 `approval-comment`。不得在备注写账号、令牌或其它细节。
  旧审批、审批人不符、未确认、不明确的失败都不能代替这一步；若无权停用，取消两个 job。
* 程序不重连/换票。票过期前原连接读、写、LIVE 均通过；过期后原连接的读写需明确认证到期，
  见证者收到过期后新事件而旧订阅不收，独立读确认拒绝的写未落盘；结束仅清本次三个合成标记并读回。
  网络中断、控制组失效及条件不明一律不通过。输出区分人工 IdP 证明与机器 WSS 证明，不表示 TCP
  一定断开、取消在途操作、撤销既有长票或证明生产配置在本次运行后未变化。

### 公开申报入口弱网验收

整组中的 anon-claims-entry 使用固定无效地址，仅计到应用显示失效说明，不能证明有效表单可用。
单独派发 claims-portal-full 时，作废刚签发的合成链接前依次打开三个独立、无登录、无缓存的 Chromium 上下文，任一次失败即停止。
375×812、CDP 延迟 400ms、上下行各 50,000 B/s。CLAIMS_ENTRY 记录从导航到英文核验表单可编辑、
验证组件已挂载可用的 readyMs，再记录切到中文后的 switchMs 和等待状态。时间包含运行机器的实际线路。
必须读到预期的链接状态，期间不得请求 database-sdk 分包或写申报接口。不会点击验证或提交申报。

### 申报验收的续期和合成补测

每日 02:43 UTC 及 main 手动运行 claims-portal-full 前，独立的 portal-expiry 作业核对专用账号。剩余不足 7 天时调用主机已有的受保护账号续期工具，续至 30 天，再独立读回。异常时阻止本轮生产操作并尝试发送公司告警。每日任务不运行浏览器，不创建账号。主机需先将专用邮箱加入保护名单。

同次手动运行的 portal-synthetic 在隔离 fork 上核对未缴和收费标准、已缴、转让溯源、会议与选票临时表决权。只输出固定检查项，未执行也判失败。该作业使用合成申报及测试环境验证配置，不使用生产账号或上传浏览器记录。生产债权人本人视角仍需完成人机验证，合成结果不计入生产通过数。
