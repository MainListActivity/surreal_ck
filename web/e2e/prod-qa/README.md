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
| 07h LIVE 跨 tab | `items/live-cross-tab-07h.spec.ts` | **是**（编辑单元格并还原） | 同上 + `QA_ENABLE_WRITE=1` |
| AI 慢模型静默期 | `items/ai-silent-period.spec.ts` | **是**（消耗 AI 额度） | 同上 + `QA_ENABLE_WRITE=1` |
| AI-006/007 提案卡与快照 | `items/ai-proposal-cards.spec.ts` | **是**（触发提案；不点确认） | 同上 + `QA_ENABLE_WRITE=1` |
| #511 断线续读 | `items/reconnect-resume-511.spec.ts` | **是**（AI run + CDP 断网） | 同上 + `QA_ENABLE_WRITE=1` |
| #550 试用单次消费 | `items/trial-single-use-550.spec.ts` | **是**（一次性消费，不可复跑） | 同上 + `QA_ENABLE_WRITE=1`；QA 账号须未消费过试用 |
| #551 额度用尽停转写 | `items/transcription-quota-551.spec.ts` | **是** | 同上 + `QA_ENABLE_WRITE=1`；需运营预置接近用尽的配额帧 |
| #557 访客等候室 | `items/guest-waiting-room-557.spec.ts` | **是**（建会议+准入，结束清理） | 主账号 + 匿名访客 context（无需账号）+ `QA_ENABLE_WRITE=1` |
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

## fixture 自检

`fixture-selftest/` + `fixture/fake-idp-server.ts` 复刻登录链路结构（应用 → IdP 表单 → 回调 → 应用），
在本地/CI 无需任何 secret 验证脚本逻辑：正确凭证登录成功、错误凭证报错可读且不含密码、
表单缺失时报错含诊断、断言失败消息可读。workflow 每次运行先过 fixture 再跑验收。

## 设计口径

- **断言失败报错可读**：所有 expect 带中文消息；登录 helper 报错只含 URL 路径与 frame 诊断，绝不含凭证。
- **skip 而非 fail**：前置条件缺失（无引用字段工作簿、额度未用尽、凭证未配置）一律 skip 并说明原因，不误报失败。
- **选择器校准**：首次对生产运行可能需要按实际 UI 微调选择器——这是批量编写登录态验收的正常迭代成本，失败截图在 artifact 中。
