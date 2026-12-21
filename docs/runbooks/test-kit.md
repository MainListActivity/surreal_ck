# 测试物料自助（运营 MCP test_kit_*）

让授权的 agent（例如架构评审 bot）自己开测试账号，不再由运营临时发数据。

## 能做什么

| 工具 | 作用 |
| --- | --- |
| `test_kit_rules` | 只读。是否启用、邮箱正则、每个 agent 未到期上限、有效期、套餐、AI 额度。连接器授权后先调它。 |
| `test_kit_provision` | `email`、`displayName`、`workspaceSlug`、可选 `workspaceName`。一个邮箱 = 一个账号：同一 email 重复调用是幂等的（只返回现状）。新建 IdP 用户 + trial workspace（默认 `trial_v4`，20 表 / 每表 24 物理字段 / 每表 5,000 记录）+ 100 AI 额度，登记为默认 48 小时到期的测试主体（可选 ttlHours：1–48 整数小时，只能缩短）（origin=`test-kit:<agent subject>`），一次性返回激活链接。 |
| `test_kit_status` | `email`。开通慢于同步窗时轮询；完成后登记测试主体并一次性收取激活链接。开通失败或中断时，清理完成后返回 `failed`，该邮箱作废；撤销失败且已停止重试时返回 `cleanup_failed`，需联系管理员。 |
| `test_kit_reissue_login` | 为自己创建、已激活、未到期且非受保护的测试账号重新签发一次性登录链接。打开将负责登录的浏览器的正常 ck 登录页，从该页 URL 取 `login_challenge`，传入工具参数 `loginChallenge` 与测试账号 `subject`。结果只在同一浏览器中打开。有效期最多 5 分钟且不超过测试账号期限，使用时原登录挑战仍须有效；签发作废上一条本工具链接，使用一次即作废，写审计，不修改账号或延长试用。不要将链接粘到聊天、日志或报告。 |
| `test_kit_list` | 只列本 agent 开的测试账号与开通中的邮箱；顺带补登记已完成但未轮询的开通。 |
| `test_kit_inspect` | `subject`。只读盘点本 agent 开的测试主体：脱敏邮箱、purge 步骤/错误、名下 workspace 元数据、成员索引计数、业务库各表行数、计费账户计数与支付/认领关联计数；不返回业务行内容、附件字节、链接 token 或完整邮箱。`native-chat-test` 等非 `test-kit:` 运营登记主体不属于任何 agent，必须显式 `includeUnowned=true` 才按同一脱敏口径只读盘点；此时 `subject` 可给唯一前 8 位以上前缀。用于 purge 前判断是否只是合成数据。 |
| `test_kit_add_member` | `workspaceSlug`、`email`、可选 `isAdmin`/`displayName`。被加者必须是本 agent 开的未到期测试账号；workspace 必须由本 agent 开的账号（可加管理员）或运营登记的测试账号（只能加普通成员）拥有，其他 agent 的账号不能碰。首次登录按邮箱绑定。 |
| `test_kit_purge` | `subject`、`confirm="purge <subject>"`；受保护夹具还需显式 `force=true`。非 `qa.maplayer.top` 邮箱主体可显式 `preserveIdpUser=true`：数据照清但保留 IdP 登录用户，并写不可变 `test_subject_purge_audit`（只含 subject、agent、动作和邮箱域）；重复 purge 见到该审计后不会再补禁用；结果带只读 `idpStatus` 供核对。立即清理本 agent 开的测试账号：整库删除它自己拥有的 workspace；它加入的别人的 workspace 摘成员索引，并把库内它的 user 行标记 disabled_at（行保留作审计，成员计数不再含幽灵）。重复 purge（alreadyPurged 幂等路径）会按 workspace 表全量枚举库补扫遗留幽灵行（老账号首次 purge 时成员关系已不可考），返回 `userRowsScrubbed` 计数——0 即无残留的实证。默认状态下到期只发人工清理告警，不做破坏性清理。成功返回 `{subject, workspacesPurged, workspacesSkipped}`；对已清理过的账号重复调用返回 `{subject, alreadyPurged:true, ...}` 幂等结果。已清理的账号不再出现在 test_kit_list 里；要确认某个邮箱是否已清理，用 test_kit_status，返回 code=purged 表示已清理且该邮箱作废不可复用。 |
| `test_kit_purge_native_chat_test` | `subject`、`confirm="purge <subject>"`。受控入口只接受 `origin=native-chat-test` 且已过期的测试登记主体；未登记、未过期或其他来源拒绝。数据照清但默认保留 IdP 登录用户并写不可变审计；计费账户存在支付/认领关联记录时拒绝继续。 |

激活：在浏览器打开激活链接自行设置密码（建议存进 agent 自己的密码库）。任何接口都不收发明文密码。

## 到期清理：先预览再开启

1. 默认关闭。现网可只读核 `test_kit_rules.expirySweepMode=off`；`requested` 也须持久化保留名单指纹相符才执行。只读核验时 **不设置** `TEST_KIT_EXPIRY_MODE`。未设置及未知值不开新定时器、不认领、不停用/删除，也不发送本作业的告警。原有告警、失败开户撤销、保护夹具续期不变。
2. 人类运营员用已有 `test.manage` 控制台进入「测试账号」→填入已约定保留的合成工作区名（逗号分隔，不保存），点一次「预览到期清理（只读）」。原会话发只读 `POST /api/ops/test-material/expiry-preview`，禁止缓存；普通 agent 不能访问。不取出 token，不调会对账的 `test_kit_list`。
3. 只复制预览框 `asOf / dryRun / protectionSha256 / rows`：`eligible` 当时可处理；`not_due` 未到期；`held` 需保留或人工复核。无邮箱、业务内容、密钥。读取失败、超过 500 条都不能报空。审核后由负责人单独确认；部署不是启用。
4. 新开户默认 48 小时，可以缩至 1–48 整数小时。已有明确到期时间（包括旧的 30 天）不缩短，缺少期限、有可信登记时间时才按七天。老版主体的 created_at 可能在更新后变晚：因此只会推迟回收，不反推更早的日期；日期缺失则保留给人工。迁移不覆盖旧字段、不批量重写存量。孤库或归属不明、真实或无法确认的成员、共享计费、支付/隐私保全、保护夹具和进行中的人工清理都不自动动。R2 对象不删除；普通 agent 跨归属依然 not_owned。
5. 原点根据 `TEST_KIT_EXPIRY_PROTECTED_SLUGS` 加上现有的邮箱/主体保护名单判断。上线期间先不要配置开启；批准后把同一份已审保留名单交给主机管理员设置，并将预览返回的 `protectionSha256` 设置为普通变量 `TEST_KIT_EXPIRY_APPROVED_HOLDS_SHA256`。实际任务必须复算匹配同一份保留名单（含已有邮箱/主体保护）；名单为空、更改或漏项均停止并告警，不认领物料。
6. **仅在负责人确认后**，由主机运营者把 origin `TEST_KIT_EXPIRY_MODE=approved` 随正常发布激活。没有新增 secret、Cloudflare Cron 或对用户开放的全局 purge。按 UTC 日持久认领，蓝绿并存只执行一次。每个主体先重新核对保护、期限、来源和成员，锁住续期、归档，再对合成 IdP 用户执行限定的条件停用。失败发公司 ops_alert；已认领未完成的下日重审。运行开始两小时仍无完成回执时也向公司告警；如数据库本体已删而目录清理中断，归属证据不足则转人工，不推断完成或强删。关闭变量并重新激活可停止后续轮次；已清理的不回滚。附件原件遵守现有保全约定。

## 边界

- 邮箱必须整串匹配 `TEST_KIT_EMAIL_PATTERN`（忽略大小写）；未配置 = 全部关闭。生产规则只覆盖内部测试域 `qa-[a-z0-9-]{1,40}@qa[.]maplayer[.]top`（老板裁决 2026-12-12：测试物料统一收在自有域名，不再用个人 gmail 别名——ma_hono 受限开户/禁用规则同源只认该域，用字符类代替反斜杠避免 env 文件转义）。
- `preserveIdpUser=true` 是遗留非 qa 域主体的例外路径，只对非 `qa.maplayer.top` 邮箱生效；正常 qa 测试物料仍按既有规则在末尾尽力停用 IdP。保留选择写入 `test_subject_purge_audit`，不记完整邮箱；purge 前若计费账户已有支付/认领关联记录会拒绝继续。
- 身份系统里已有该邮箱 → 开通前直接拒绝。正常开通后的手动或到期清理不删除 IdP 用户；失败清理会按凭证撤销本次未激活的 IdP 用户。每次开通都用新别名。
- 邮箱已出现在产品成员索引或测试主体登记里 → 直接拒绝，不开通。
- 每个 agent「未到期 + 开通中」测试账号 ≤ `TEST_KIT_MAX_ACTIVE`（默认 10）。上限按调用时读数判断，并发开通可能略超，是软上限。
- 到期时间锚定首次开通行的创建时刻（新行 +ttlHours，已有显式期限保留）；补登记、续跑都不会延长。
- 明确回滚的事务冲突会自动重试。失败或中断的开通不续跑：后台清理只使用该行记录的用户 ID 和开通撤销凭证，不按邮箱认领账号。清理完成前状态仍为 processing，不需要调用方手动清理。
- 撤销操作对网络错误、429 和 5xx 指数退避（2 分钟起，上限 15 分钟，最多 6 次）；状态轮询不会绕过退避。永久错误或耗尽次数进入 `cleanup_failed`，仍保留名额等待管理员处理。历史已禁用账号经 IdP 拒绝撤销并按原账号核实后，仅标记业务清理完成并释放名额，不视为撤销成功。超过 15 分钟的中断开通也由 reaper 清理，但不会中断仍在运行的任务。没有撤销凭证的历史开通行仍按原来的测试主体登记与到期清理流程处理。
- 预加入但从未登录的成员索引（subject = NONE）：邮箱属于测试物料账号（来自 IdP，运营手填的不算）时 reaper 视为测试成员；该账号被清理/到期时一并摘除（仅限测试 workspace），并给开通行打清理标记。
- 一个邮箱只属于先开通它的 agent；其他 agent 用同一邮箱一律 `not_owned`。
- 套餐固定 trial，额度固定 100，默认有效期 48 小时，可在开通时缩短；不能登记、清理他人主体，不能操作非测试 workspace。
- 能力 `test.provision` 只经 `PLATFORM_OPERATOR_TEST_AGENTS` 授给 kind=agent 主体；写进 `PLATFORM_OPERATOR_CAPABILITIES` 会让启动 seed 失败。已登记为 human 的 subject 不能被改成测试 agent。

## 到期与卡住清理

- 默认到期 reaper 只做非破坏性扫描并告警，不自动删库/删主体。未单独批准新清理作业时，破坏性动作必须由拥有者 agent 调 `test_kit_purge`，或由持 `test.manage` 的运营者在运营台「测试主体」列表点 `purge` 并逐字输入 `purge <subject>`。
- `test-kit:` 来源主体归开出它的 agent 清理；其他 agent 会收到 `not_owned`。`native-chat-test` 等运营台手工登记的 origin 不属于任何 test-kit agent，只能由运营者在运营台处理。
- purge 一旦开始会持久写 `purge_in_progress`、`purge_step`、`purge_error`；失败不会中止或回滚已完成步骤，重调同一 purge 入口就是幂等续跑。成功删除 `test_subject` 行后这些标记随行消亡。
- 到期/卡 purge 告警标题只含 subject 前 8 位、workspace slug、purge 步骤与稳定错误码，不含邮箱全文或错误正文；完整清单与运营入口在运营台。未到期但 `purge_in_progress=true` 的主体也会列入“卡 purge”计数，避免 legacy 卡住主体因未到期而隐形。

## 受保护夹具

长效合成监控等夹具可列入 `TEST_KIT_PROTECTED_EMAILS`（生产用 GitHub secret `ORIGIN_ENV_TEST_KIT_PROTECTED_EMAILS`，逗号分隔、忽略大小写）。语义：

- `test_kit_purge`、运营 test-subject DELETE、失败开通自动清理和到期扫描都跳过或拒绝这些邮箱对应的测试主体；只有人工在 `test_kit_purge` 显式传 `force=true`（或运营 DELETE 显式加 `force=true`）才允许销毁。
- 服务端每小时按这些邮箱解析登记主体并自动续期：距到期不足 15 天即顺延 30 天，失败只写 company/main `ops_alert`。
- synth 工作流每轮开始前的到期探针仍是独立兜底：若剩余不足 7 天，会经 origin 窄化 helper `sck-test-subject-expiry --renew` 再续 30 天；helper 只允许续期保护名单中的邮箱，巡检进程仍不接触数据库凭据。
- 保护名单只应放长效夹具，不放一次性测试账号；更换夹具时先开新夹具，再显式 force 清理旧夹具。

## 给一个 agent 开通

1. 在 IdP 为该 agent 建专用账号（不要复用人的账号），记下其 subject。
2. GitHub secret `ORIGIN_ENV_PLATFORM_OPERATOR_TEST_AGENTS=<subject>`（多个逗号分隔）、`ORIGIN_ENV_TEST_KIT_EMAIL_PATTERN=<正则>`，跑 Deploy origin。启动 seed 登记 `platform_operator{kind:"agent"}` + `test.provision`。
3. IdP 的 MCP scopes 必须含 `test.provision`（ma_hono `DEFAULT_MCP_SCOPES`），否则 token 里没有这个 scope，工具报 forbidden。
4. agent 在其客户端添加 MCP 连接器 `https://<api>/api/ops/mcp`，用专用账号授权并勾选 `test.provision`，先调 `test_kit_rules`。

## 收回

从 `PLATFORM_OPERATOR_TEST_AGENTS` 删掉 subject 不会撤销已授能力（seed 只补不收）；需要在 `_system.platform_operator_capability` 把该行 `status` 改为 `revoked`，或把 `platform_operator.status` 改为 `disabled`。清空 `TEST_KIT_EMAIL_PATTERN` 可立即关闭开通（列出、清理仍可用）。

### 一次性登录的发布前置（维护者）

1. 先发布 Origin 以及 `surreal-ck-hono-edge`。边缘 Worker 的默认公网入口拒绝兑换路径，命名入口 `TestKitLoginAuthority` 才会签名转发。Origin 核实同一用途、时间、请求正文的 HMAC（仅复用现有 edge→Origin 的 `EDGE_PROXY_SECRET`），再原子核实和消耗凭证。单有测试登录链接、普通代理头或自带的标记不能调用 Origin 兑换。
2. 维护者授权后，在 `ma_hono/wrangler.jsonc` 当前生产 Worker（`ma-auth`）的 `services` 中新增独立 HTTP binding：`TEST_KIT_LOGIN_AUTHORITY`，目标 Worker `surreal-ck-hono-edge`，入口点 `TestKitLoginAuthority`。保留 W5 binding 原样。不需要新 secret 或 OAuth scope。别以控制台临时设置替代仓库配置；后续发布必须保留该 binding。
3. 再发布 ma-auth。未配专用 binding、原挑战无效、验签失败或超时，都拒绝，不回退公网。Origin 看到 IdP readiness 成功才签测试链接；IdP 仍经原授权挑战/MFA，不改普通登录。部署后只用一个新自有测试夹具验证，不在脚本日志或报告放登录链接。

