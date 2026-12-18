# Surreal CK Ops

独立的运营控制台，不与客户 `web/` 共用页面路由。使用 OIDC Authorization Code + PKCE，向 Hono 的配额与平台内容维护 API 发送独立运营 audience 的 bearer token。

当前页面包含以下模块：

- 配额运营：工作区搜索、计划/配额状态和操作时间线（`/api/ops/quota/*`）。
- 内容维护：来源登记与许可修订、成品批次分页/详情、失败原因和审计查询（`/api/content/*`）。来源许可修订由服务端版本化，批次会保存提交时的许可快照。
- 团队启用摘要：只读取工作区管理员主动共享、可撤回的最小摘要。
- 机会与跟进：从新鲜摘要派生内部机会，建立有期限租约的跟进事项。
- 建议审阅：页面与 MCP 共用 `/api/ops/proposals` 领域服务。建议提交、人工审批、受限内部执行分开；审批绑定动作摘要及事项版本，执行时重新验证来源和 capability。人工接管会使旧租约及旧版本建议失效。不会向客户发送消息或修改商业权益。
- Agent 授权：真人运营人员按 agent、工作区和动作白名单配置自治范围，并可暂停、恢复、撤权及查看审计历史（`/api/ops/autonomy/*`）。agent 读取摘要/机会/事项/建议和发起内部动作时，服务端按当前 capability、OIDC scope、工作区与动作策略共同校验；未配置或暂停后的新请求会明确拒绝。已进入执行流程的动作可能自然完成，不会被伪称回滚；恢复保留原幂等历史。
- Agent 运行：授权页显示外部运行宿主上报的持久检查点、最后上报时间、错误和待人工处理状态。此页面不启动或调度 agent；“运行中”只是最近一次报告，不保证进程当前在线。
- 测试账号：需要 `test.manage`。按邮箱只读查找 subject、列出测试主体；登记前必须运行只读预检（`GET /api/ops/test-subjects/:subject/preflight`），列出该 subject 的工作区、成员数、登记后是否会写入 `test_expires_at`（到期整库删除）以及到期时会删除的共享工作区成员索引与个人计费账户。正式运营主体、含其他成员工作区的 owner/admin 一律拒绝；其余不可逆后果须逐字填写确认短语，服务端同样强制。可为未到期测试主体代开 trial 测试工作区（`POST /api/ops/test-subjects/:subject/workspaces`）。
- 邀请开通：G2 运营代办开通。提交需要 `subscription.manage`，查询需要 `quota.read`。表单覆盖 `POST /api/ops/invitations` 的全部字段（邮箱、显示名、workspace slug/名称、`planKey` 缺省 pro 或 trial + `quota_plan_revision:trial_v2`、可选产品版本、AI 额度数量/到期/标签、审计理由、幂等键），一条链路完成 IdP 建用户 → 建工作区（manual 套餐，不产生付费）→ 绑定产品版本 → 授予 AI 额度。201 同步完成时激活链接随响应一次性下发；202 时按幂等键有界自动轮询 `GET /api/ops/invitations/:key`，完成后勾选确认再经 `collect-delivery` 一次性收取，过期/断链用 `resend` 重新签发后再收取。激活链接只显示在专用只读框（可复制、不提供跳转），原始响应中替换为占位符，不写 console。同页显示 IdP provision token 状态（`GET /api/ops/idp-provision-token/status`）并提供密码框式免部署轮换（`POST /api/ops/idp-provision-token/rotate`，提交即清空输入；常规轮换仍优先走 ops broker）。开通得到的 subject 可一键填入「测试账号」登记表单。
- 留存与计费需要显式授予真人运营能力。`privacy.manage` 用于登记、答复和关联申诉，`retention.manage` 用于托管结束登记、保全和 dry-run 预览，`billing.paddle.claim` 用于沙箱订阅认领。写入与审计在同一 `_system` 事务提交。 [数据留存与隐私请求](../docs/runbooks/legal-data-retention.md) · [Paddle 托管订阅](../docs/adr/paddle-hosted-workspace-quota.md)

建议审阅与接管只允许 `_system.platform_operator.kind = "human"` 的运营主体；agent 应登记为 `kind = "agent"`。`activation.proposal.*` 与 `activation.followup.*` capability 仍需显式授权，OIDC scope 会进一步收窄能力。建议审计仅保存结构化输入定位和幂等键摘要，不存 token、案件正文或模型隐藏推理。

外部单次运行示例位于 `server/scripts/ops-agent-runner.ts`。由用户自己的运行宿主按需要启动，例如每小时一次；仓库不会自动创建定时作业。运行进程通过真实 MCP `tools/call` 发现机会、创建及认领内部事项、提交待审建议，并通过 `get_agent_run_checkpoint` / `save_agent_run_checkpoint` 恢复。副作用前先持久化待核实调用及稳定幂等键；重启后用同一键读取既有结果，不重复产生成功动作。示例中的固定判断只建议内部等待与人工审阅，不会宣称客户问题已解决或发送消息。陈旧摘要不会被当作实时监测。

运行宿主需提供 `OPS_MCP_URL`（如 `https://api.example.com/api/ops/mcp`）、`OPS_AGENT_ACCESS_TOKEN`、`OPS_AGENT_WORKSPACE`，可选 `OPS_AGENT_RUN_KEY`。预算配置为 `OPS_AGENT_MAX_ACTIONS`（默认 20）、`OPS_AGENT_MAX_RETRIES`（默认 3）、`OPS_AGENT_MAX_DURATION_MS`（默认 60000）、`OPS_AGENT_INTERVAL_MS`（默认 3600000）。运行前由宿主刷新短期 OAuth token，确保 agent 身份、scope 与当前策略均有效；不要把 token 写入配置、日志或检查点。示例执行命令：`pnpm --filter @surreal-ck/server exec bun scripts/ops-agent-runner.ts`。退出后不再主动运行；后续是否调度由宿主明确负责。

```bash
pnpm --filter @surreal-ck/ops install
pnpm --filter @surreal-ck/ops dev
pnpm --filter @surreal-ck/ops build
```

生产环境配置 `VITE_OPS_OIDC_ISSUER`、`VITE_OPS_OIDC_CLIENT_ID`、`VITE_OPS_OIDC_AUDIENCE` 和 `VITE_OPS_API_BASE_URL`。后端可选配置同一个 `OIDC_OPS_CLIENT_ID` 做硬绑定；未配置时仍由 IdP 校验 public client、redirect URI 与 PKCE。运营 API 仍在 `surreal_ck/server`。

生产发布走同域子路径：`deploy-production.yml` 用 `VITE_OPS_BASE=/ops/` 构建，产物打进应用 Pages 项目的 `web/dist/ops/`，线上地址 `https://l.maplayer.top/ops/`；`VITE_OPS_OIDC_REDIRECT_URI` 缺省按 `BASE_URL` 推导为 `https://l.maplayer.top/ops/auth/callback.html`。前置的 IdP client 登记与环境变量见 `docs/runbooks/production-release.md`。本地 dev/preview 的 base 仍为 `/`。

## 测试物料自助（test_kit_*）

持 `test.provision` 的 agent（经 `PLATFORM_OPERATOR_TEST_AGENTS` 登记）通过同一 `/api/ops/mcp` 连接器自助开通测试账号：`test_kit_rules`（只读，先调）→ `test_kit_provision`（新 IdP 用户 + trial workspace + 100 AI 额度，登记默认 48 小时到期测试主体（可用 ttlHours 缩短），一次性返回激活链接）→ 必要时 `test_kit_status` 收尾；`test_kit_add_member` 把测试账号加入测试 workspace；`test_kit_list` / `test_kit_purge` 管理自己开的账号。邮箱须匹配 `TEST_KIT_EMAIL_PATTERN`，未配置即关闭。接口不经手密码。详见 `docs/runbooks/test-kit.md`。
