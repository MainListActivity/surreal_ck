# 测试物料自助（运营 MCP test_kit_*）

让授权的 agent（例如架构评审 bot）自己开测试账号，不再由运营临时发数据。

## 能做什么

| 工具 | 作用 |
| --- | --- |
| `test_kit_rules` | 只读。是否启用、邮箱正则、每个 agent 未到期上限、有效期、套餐、AI 额度。连接器授权后先调它。 |
| `test_kit_provision` | `email`、`displayName`、`workspaceSlug`、可选 `workspaceName`。一个邮箱 = 一个账号：同一 email 重复调用是幂等的（只返回现状）。新建 IdP 用户 + trial workspace（默认 `trial_v4`，20 表 / 每表 24 物理字段 / 每表 5,000 记录）+ 100 AI 额度，登记为 30 天到期的测试主体（origin=`test-kit:<agent subject>`），一次性返回激活链接。 |
| `test_kit_status` | `email`。开通慢于同步窗时轮询；完成后登记测试主体并一次性收取激活链接。开通失败或中断时，清理完成后返回 `failed`，该邮箱作废；撤销失败且已停止重试时返回 `cleanup_failed`，需联系管理员。 |
| `test_kit_list` | 只列本 agent 开的测试账号与开通中的邮箱；顺带补登记已完成但未轮询的开通。 |
| `test_kit_inspect` | `subject`。只读盘点本 agent 开的测试主体：脱敏邮箱、purge 步骤/错误、名下 workspace 元数据、成员索引计数、业务库各表行数、计费账户计数与支付/认领关联计数；不返回业务行内容、附件字节、链接 token 或完整邮箱。`native-chat-test` 等非 `test-kit:` 运营登记主体不属于任何 agent，必须显式 `includeUnowned=true` 才按同一脱敏口径只读盘点；此时 `subject` 可给唯一前 8 位以上前缀。用于 purge 前判断是否只是合成数据。 |
| `test_kit_add_member` | `workspaceSlug`、`email`、可选 `isAdmin`/`displayName`。被加者必须是本 agent 开的未到期测试账号；workspace 必须由本 agent 开的账号（可加管理员）或运营登记的测试账号（只能加普通成员）拥有，其他 agent 的账号不能碰。首次登录按邮箱绑定。 |
| `test_kit_purge` | `subject`、`confirm="purge <subject>"`；受保护夹具还需显式 `force=true`。非 `qa.maplayer.top` 邮箱主体可显式 `preserveIdpUser=true`：数据照清但保留 IdP 登录用户，并写不可变 `test_subject_purge_audit`（只含 subject、agent、动作和邮箱域）；重复 purge 见到该审计后不会再补禁用；结果带只读 `idpStatus` 供核对。立即清理本 agent 开的测试账号：整库删除它自己拥有的 workspace；它加入的别人的 workspace 摘成员索引，并把库内它的 user 行标记 disabled_at（行保留作审计，成员计数不再含幽灵）。重复 purge（alreadyPurged 幂等路径）会按 workspace 表全量枚举库补扫遗留幽灵行（老账号首次 purge 时成员关系已不可考），返回 `userRowsScrubbed` 计数——0 即无残留的实证。到期后 reaper 只发人工清理告警，不做破坏性清理。成功返回 `{subject, workspacesPurged, workspacesSkipped}`；对已清理过的账号重复调用返回 `{subject, alreadyPurged:true, ...}` 幂等结果。已清理的账号不再出现在 test_kit_list 里；要确认某个邮箱是否已清理，用 test_kit_status，返回 code=purged 表示已清理且该邮箱作废不可复用。 |
| `test_kit_purge_native_chat_test` | `subject`、`confirm="purge <subject>"`。受控入口只接受 `origin=native-chat-test` 且已过期的测试登记主体；未登记、未过期或其他来源拒绝。数据照清但默认保留 IdP 登录用户并写不可变审计；计费账户存在支付/认领关联记录时拒绝继续。 |

激活：在浏览器打开激活链接自行设置密码（建议存进 agent 自己的密码库）。任何接口都不收发明文密码。

## 边界

- 邮箱必须整串匹配 `TEST_KIT_EMAIL_PATTERN`（忽略大小写）；未配置 = 全部关闭。生产规则只覆盖内部测试域 `qa-[a-z0-9-]{1,40}@qa[.]maplayer[.]top`（老板裁决 2026-12-12：测试物料统一收在自有域名，不再用个人 gmail 别名——ma_hono 受限开户/禁用规则同源只认该域，用字符类代替反斜杠避免 env 文件转义）。
- `preserveIdpUser=true` 是遗留非 qa 域主体的例外路径，只对非 `qa.maplayer.top` 邮箱生效；正常 qa 测试物料仍按既有规则在末尾尽力停用 IdP。保留选择写入 `test_subject_purge_audit`，不记完整邮箱；purge 前若计费账户已有支付/认领关联记录会拒绝继续。
- 身份系统里已有该邮箱 → 开通前直接拒绝。正常开通后的手动或到期清理不删除 IdP 用户；失败清理会按凭证撤销本次未激活的 IdP 用户。每次开通都用新别名。
- 邮箱已出现在产品成员索引或测试主体登记里 → 直接拒绝，不开通。
- 每个 agent「未到期 + 开通中」测试账号 ≤ `TEST_KIT_MAX_ACTIVE`（默认 10）。上限按调用时读数判断，并发开通可能略超，是软上限。
- 到期时间锚定开通行的创建时刻（+30 天）；补登记、续跑都不会延长。
- 明确回滚的事务冲突会自动重试。失败或中断的开通不续跑：后台清理只使用该行记录的用户 ID 和开通撤销凭证，不按邮箱认领账号。清理完成前状态仍为 processing，不需要调用方手动清理。
- 撤销操作对网络错误、429 和 5xx 指数退避（2 分钟起，上限 15 分钟，最多 6 次）；状态轮询不会绕过退避。永久错误或耗尽次数进入 `cleanup_failed`，仍保留名额等待管理员处理。历史已禁用账号经 IdP 拒绝撤销并按原账号核实后，仅标记业务清理完成并释放名额，不视为撤销成功。超过 15 分钟的中断开通也由 reaper 清理，但不会中断仍在运行的任务。没有撤销凭证的历史开通行仍按原来的测试主体登记与到期清理流程处理。
- 预加入但从未登录的成员索引（subject = NONE）：邮箱属于测试物料账号（来自 IdP，运营手填的不算）时 reaper 视为测试成员；该账号被清理/到期时一并摘除（仅限测试 workspace），并给开通行打清理标记。
- 一个邮箱只属于先开通它的 agent；其他 agent 用同一邮箱一律 `not_owned`。
- 套餐固定 trial，额度固定 100，有效期固定 30 天；不能登记、清理他人主体，不能操作非测试 workspace。
- 能力 `test.provision` 只经 `PLATFORM_OPERATOR_TEST_AGENTS` 授给 kind=agent 主体；写进 `PLATFORM_OPERATOR_CAPABILITIES` 会让启动 seed 失败。已登记为 human 的 subject 不能被改成测试 agent。

## 到期与卡住清理

- 到期 reaper 仍只做非破坏性扫描并告警，不自动删库/删主体；破坏性动作必须由拥有者 agent 调 `test_kit_purge`，或由持 `test.manage` 的运营者在运营台「测试主体」列表点 `purge` 并逐字输入 `purge <subject>`。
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
