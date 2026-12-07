# ADR: 预热工作区池，开通时认领独立 database

Status: Proposed（暂缓，见产品决定 D39：触发重评条件为自助试用获批或开通等待成为瓶颈）

- **Date**: 2026-12-07
- **Scope**: 工作区开通、启动迁移、原生配额与 scope；本稿不修改实现。
- **Companions**: [工作区即数据库](./workspace-as-database.md)、[前端直连与 scope](./frontend-direct-connect.md)、[原生配额](../resource-quotas.md)

## Context

[#518](https://github.com/MainListActivity/surreal_ck/pull/518) 后，生产试用开通由约 120 秒降到 57 秒。实测模板 14 批合计约 47 秒，每批 2–8 秒（144 条 DDL 8.0 秒、192 条 3.1 秒、191 条 7.7 秒）；折算约 15–55 ms/条。这是含批次开销的估算，不是单条 DDL 的独立测量。继续压缩 RPC 不能消除 TiKV 上的 DDL 工作；把模板移出请求路径后，剩下约 10 秒也不是必然达标，仍须实测和控制。

现有路径（以下描述实现，不是给新路径的授权）：

| 环节 | 当前行为与身份 |
| --- | --- |
| 预留、建库、挂配额 | [`createWorkspaceCreator` / `tryCreateWorkspace`](../../server/src/workspaces/create-workspace.ts) 默认使用 root 独占会话。`_system.workspace` 先预留 slug、`db_name` 和 `owner_subject`；[`runProvisioningQuotaSaga`](../../server/src/workspaces/provisioning-saga.ts) 从显式来源解析权益、编译并持久化投影，建库、挂策略、回读原生状态，必要时重建 ledger。只有策略摘要匹配且 ledger 就绪、用量可信，才继续。 |
| 模板、所有者、成员 | 同一开通流程以 root 跑模板和配置的可选包，在 workspace 库种首个管理员 `user`，在 `_system.user_workspace_index` 写 admin 成员索引。[#518](https://github.com/MainListActivity/surreal_ck/pull/518) 的批处理仅用于内置 Pro 试用模板路径：静态脚本最多 10 个迁移且最多 200 条 DDL，与版本检查点同事务；运行时迁移及需在 081 索引提交后执行的 084 不并入批次，超时后按持久检查点决定是否降级重跑。 |
| 交付与 scope | Pro 试用在激活前完成[产品权益、AI 费率/额度、内容授权投影交付](../../server/src/workspaces/pro-trial-delivery.ts)，这是现有平台控制面。通过 [scope gate](../../server/src/workspaces/scope-gate.ts) 后才置 `active`。通用 creator 有调用者 `subjectToken` 时可直接向 IdP 换 `db`/`ac=admin`；[Pro 试用服务](../../server/src/workspaces/pro-trial.ts)当前未向 creator 传该 token，激活后另走[工作区切换](../../server/src/routes/session.ts)等常规 scope 入口；代办要等目标用户登录。`admin` JWT 的 `RL=["Owner"]` 获得库内系统角色，`participant` RECORD 不获得系统角色，见 [061](../../shared/sql/workspace-template/061-member-identity-guard.surql)。 |
| `ck-test-kit` | [`TestKitService.provision`](../../server/src/test-kit/service.ts) 校验 `test.provision`、邮箱范围、账号上限等，按邮箱幂等，走 [`InviteService`](../../server/src/invitations/invite-service.ts)：先建 IdP 用户并保存激活链接，然后用 `manual` 来源及显式 trial 容量修订调用同一个 creator。代码默认修订是 `trial_v4`（[env](../../server/src/env.ts)，生产可覆盖）；不是自助 Pro 试用的模板批处理入口，也没有目标用户会话。 |

## Decision

后台在同一 namespace 预先创建最终会使用的 `ws_…` database。预热库是平台库存，不是工作区：没有真实用户、成员、商业分配或可签发的业务 scope；只有 schema 和内置系统种子。认领不复制、不改名，成功后该库永久专属于一个 workspace，沿用 DB 隔离、直接连接和现有 slug/库名唯一约束（[`_system` schema](../../shared/sql/system/001-init.surql)）。用独立的 `_system` 池清单（拟新增）存库名、状态、版本指纹、策略摘要/代次、租约、认领请求和时间戳；未认领时不建假的 `workspace` 或占用用户 slug。首期只接经过验证的自助 Pro 试用与内置模板组合；有非空可选模板包但未验证其版本、种子和身份边界时，直接冷开通。代办和 `ck-test-kit` 继续沿现有路径，直到有经过验证的目标用户绑定机制；不借用邀请者/agent 的身份冒充受邀人。

### 原生配额：预热时挂，认领时再确认

按**预期原生策略摘要**分桶，首期只为已批准的一个试用配置建桶。后台建库后、跑模板前用批准修订生成完整限制策略，挂在该 DB，回读摘要和 ledger；只登记库存的实际策略，不为未知客户制造权益记录。不能用无策略或无限额库跑完整模板。[021/039 迁移门禁](../../shared/src/workspace-migration-manifest.ts)要求能力契约与已验证的原生配额状态；新空库没有旧流量，但仍必须先验证原生策略，再按 greenfield 规则做清理，不能通过伪造 `native_verified` 或跳检查点来入池。

认领时重新解析该用户的真实来源、套餐修订和权益；用现有编译器核对目标摘要，回读 `INFO FOR QUOTA` 的实际规则、generation、ledger 和用量，再以真实工作区持久化 desired/applied 权益、投影及审计。摘要相同也不能跳过回读。首期若摘要不匹配，就换兼容库或走冷路径，不更改库存库来迁就请求。引擎**可以**在认领时改策略：后续如有必要，只允许平台配额控制面在库仍隔离且认领租约有效时，像[配额 reconciler](../../server/src/quota/reconciler.ts)一样通过 [`DEFINE QUOTA OVERWRITE … EXPECT GENERATION`](../../server/src/db/native-quota/client.ts) 做代次比较后覆盖，再验证摘要、generation、用量与 ledger，必要时重建；冲突或未知状态不放行。现有 provisioning saga 对意外摘要差异报错，不具备这项认领能力。降额不是删除已有数据的手段；如果预热种子不符合目标策略，拒绝使用该库。

[`server/src/db/quota-plan-rules.ts`](../../server/src/db/quota-plan-rules.ts) 再导出[共享规则](../../shared/src/native-quota/plan-rules.ts)：受管额度主要匹配 `^ent_`，其他表有不限额回退与系统例外，策略不是整库字节上限。[089 `sheet_binding_guard`](../../shared/sql/workspace-template/089-system-workbook-binding.surql) 对新建或更改的工作簿 sheet 绑定，允许标准 `ent_` 名；非标准名须满足命名约束并匹配原生有限 table 规则，另有受限 `system_workbook` 系统例外。预热必须安装该守卫，不能靠占位无限额、临时禁用守卫或 root 写业务绑定来缩短开通。模板带来的系统表、索引及种子仍消耗 TiKV 资源。

### 新迁移与发布

[`startup.ts`](../../server/src/startup.ts) 的 `workspace-migrations` 在服务启动时调用 [`migrateAllWorkspaces`](../../server/src/db/migration-runner.ts)，枚举 `_system.workspace`，以每库 `schema_version:current` 和配额门禁推进；**不会覆盖独立清单中的库存**。待合并的 [#520](https://github.com/MainListActivity/surreal_ck/pull/520) 会跳过 `provisioning`、`provisioning_error`、设置 `hosted_purge_started_at` 或 `test_origin = "test-teardown"` 的行；有限重试事务冲突，单库失败后仅在确认行或库消失时跳过，其他错误仍中止启动。认领中的 `workspace` 行也会被它跳过，故认领流程自身必须保证模板就绪，不能依赖下次重启补齐。

入池前由后台复用迁移 manifest、运行时 SQL 物化和可用的批处理，回读库内版本。池条目登记核心末版本、核心迁移内容指纹、可选包指纹（含空集）、部署渲染配置指纹（包括 access/JWKS 配置）、引擎配额能力契约及策略摘要。只比较末版本不能发现相同版本下的配置或产物差异。认领前同时核对实际检查点和当前发布的目标指纹；提交预留、最终激活时再校验目标代际和租约。发布先持久化暂停认领与旧代激活，再开始新版本的启动迁移扫描：先于暂停提交激活的行由启动迁移接管；其余旧代请求不能在扫描后激活。启动迁移成功后恢复新代际认领；回滚也只能认领与回滚目标完全匹配的库存。缺版本、指纹不匹配、迁移中断或状态漂移的库拒领并隔离：首期后台重建而非在请求内补迁移，也不把库存迁移并入启动关键路径。已认领且激活的 DB 此后是普通工作区，按启动迁移规则处理。已认领未激活若遇版本切换，隔离旧库，按下述恢复规则走新目标冷开通。

### 认领原子性、并发与身份

1. **只原子抢占，不把跨库步骤假装成一个事务。** 在 `_system` 同一事务内条件更新一个兼容、未过期的 `ready` 池条目为 `claiming`，写入权威请求键、绑定 subject、租约和 fencing token，预留唯一 slug/`db_name` 的 `provisioning` 工作区；同一键重放只续跑同一开通，不二次领库。用数据库时钟判断 TTL。条件更新零行或事务冲突时退避、限次换候选；检查包括 `COMMIT` 的所有结果（SurrealDB 4.0 冲突可能只在 `COMMIT` 返回）。超时/断线不等于未提交：先按请求键、工作区和库名读持久状态再重试。旧租约不能发布激活或刷新绑定，也不能用同一个旧库承接另一个客户。
2. **分清平台控制面与业务身份。** 受保护的维护会话负责建/删库、DDL、内置系统种子、挂配额；`_system` 的认领、归属、成员索引及平台权益投影仍是受审计的控制面，只能由已鉴权的开通意图驱动（真实调用者、目标 subject、角色、请求键和租约），不能接受调用方任意指定 owner 或成员。库内首个 `user`、成员及任何业务写入必须归于经过验证的真实业务身份；不复用当前 root `INSERT INTO user`，不以 root 投递工作簿/表/绑定，不引入可代写任意业务的 service JWT。平台管理的费率、额度、内容授权投影仍由各自既有控制面处理，不拿这些凭据写客户正文。
3. **先解决首个管理员的启动环。** 现有 [`061` 的 admin `AUTHENTICATE`](../../shared/sql/workspace-template/061-member-identity-guard.surql) 会按已签 JWT 的 subject/email 建缺失的用户，但一般 scope gate 明确拒绝未激活库；不能为了走该钩子而提前发全权 Owner JWT。拟给已登录的自助用户增加一次性、短期、限定目标库/subject/认领代次的 bootstrap RECORD 凭据；数据库仅允许该凭据在一个受限认证事务内消费并为该 subject 初始化首个管理员，不能接受调用者提供其他 subject/角色或授予通用 DML、DDL。校验和消费必须原子，数据用真实已验证身份归因。待领及认领中的库还需在 DB access 层拒绝普通 `admin`、`participant` 和其他业务入口；仅隐藏库名或不返回 token 不算隔离。首期启用门槛是验证该机制在目标 fork 上可行，能关闭 bootstrap、阻断重放和旧租约；未达成就不开池功能。
4. **最后才对外开放。** 读取验证首管理员及索引、模板与目标代际、实际配额和 ledger、试用交付（含 AI、内容）并通过现有 scope gate；关闭 bootstrap 后用持有的 fencing token 在 `_system` 条件提交 `workspace.active` 和池条目 `claimed`。若 DB access 的开放不能和 `_system` 同事务，则先在 DB 保持封闭提交归属，再以同一代次开放标准 access，并在 `_system` 记录 access 就绪后才允许任何正常 scope 签发；包含 default-scope、切换和显式换票。此中间状态只续跑原库，不能回池或另开。IdP 按真实用户授权换票，不写伪造 scope。激活后换票失败重试原库 scope，不再开第二个工作区。

### 容量、补货与清理

- 试点从每个启用桶低水位 1、目标 2 开始；全局最多 3 个未认领库（包括构建/待清理），同时最多一个构建。正式水位依据峰值请求在一次补货 p95 周期内的到达量、期望命中率和每库实测成本决定；不能用日均量直接推水位。策略桶数量也要限额，以免套餐/版本组合扩大库存。
- 认领提交、启动后与周期扫描触发补货；worker 用数据库租约、退避/抖动与全局预算防多实例重复建库。优先保障在线业务；TiKV 事务冲突率、p95 提交/请求延迟、读写负载或空间超过约定阈值就暂停，不在请求里等补货。57 秒和约 47 秒仅是现有生产样本，不是补货 SLA；把 DDL 移到后台不降低单库成本，未被认领的库还会引入浪费、元数据、索引、备份与回收开销。
- 试点库存 TTL 建议 24 小时；租约到期不自动回 `ready`。构建失败、版本淘汰、疑似泄露或未能认领完成的库先隔离再清理。清理与认领竞争同一条目，通过状态/代次条件转入 `deleting`，重读请求结果、工作区引用及库目录，确认没有已发布归属、有效租约或仍在运行的写入，再由维护身份幂等删库。`claimed` 库不走库存 GC；漏删记录、未归属但存在的库及 TiKV 空间延迟回收单独报警，不凭库名前缀自动删库。清理故障计入库存上限，避免故障期间一路增库存。

### 降级与延迟预算

关闭开关、池空、候选过期/不匹配或认领冲突超过预算，直接走现有建库、挂配额、跑模板及开通流程。持久认领后失败也以冷路径为回退，但必须先恢复判定：已发布就续用原库；未发布则隔离旧库、封停旧认领和 bootstrap、确认旧尝试无法激活，再由同一请求键接续冷路径。必须验证保留原有试用/slug 幂等，补偿或重绑定按旧库名生成的资源、额度和内容投影，不重复发放；当前 saga 的同 slug 重试会续用旧库，不能直接把新库名传给它当补偿。无法确认提交结果或安全解除绑定时保持关闭并重试恢复，不能另建一个可能重复开通的库；冷路径本身继续执行既有权限、权益、配额门禁，不以降级绕过它们。

命中目标：从已鉴权自助开通请求开始，到工作区激活且可取得可用 scope，端到端 p95 **<10 秒**。建议上限分配：校验与抢占 1 秒、配额回读与权益绑定 1.5 秒、业务身份 bootstrap 与成员绑定 2 秒、试用交付和激活门禁 3 秒、scope 交换 1.5 秒，另留不足 1 秒余量。不把回补、模板 DDL 或新建 IdP 账号塞进命中路径；分别报池命中、冷回退及全量端到端延迟（不能用命中 p95 代替全量）。试用交付或 IdP 换票若无法满足预算，先用分段日志定位，不跳过控制面门禁。

## Alternatives & rollout

- **继续仅优化批次**：保留 #518 作为冷路径优化，不再把减 RPC 当成达到 10 秒的手段。
- **共享租户库，或从样板库克隆**：共享库破坏既定 DB 隔离；克隆当前没有已验证的 TiKV 实现，且需要证明配额、索引、access、系统种子和凭据不会错误复制。首期不依赖引擎新能力。
- **预热库统一用不限额策略、认领再修正**：即使原生接口接受这种策略，也不等于验证过目标套餐的策略与额度；错挂、漏挂和未预见的种子超额会推迟到请求路径。按精确摘要建小池更容易验证，代价是桶不匹配时回退。
- 两道开关（补货、认领）默认关闭。在目标 fork/TiKV 先验证同池并发只出一个胜者、`COMMIT` 冲突和超时恢复、过期/旧版本拒领、无真实身份无法写入、未激活不能换票、冷回退无重复授权及 #520 下的迁移归属。先开单桶后台补货观察资源，再对受控自助试用放量；对比命中率、各阶段 p95、库存年龄、废库率、TiKV 负载及配额/身份告警。越界先关认领再关补货，保留已激活库和在途恢复，不做批量删除。

## 需要在生产确认的数据（只读）

请使用现有获准的只读观测会话，并只回传计数、分位数和脱敏例子。以下为当前 schema 的采样，不需要创建库存、改变开关，也不查询个人信息。`$since`、`$until` 为绑定的 UTC 时间边界，先限定近期窗口和抽样数；不要用 RPC `use` 或 `USE` 探测已删库。

| 要确认的数据 | 查询或观测方式 |
| --- | --- |
| 当前工作区数、状态及实际 DB 数 | `_system`：`SELECT status, count() AS n FROM workspace GROUP BY status;`；命名空间 `INFO FOR NS;`，只统计 `databases` 中与 workspace 库名匹配的数量，与 `_system` 的 `db_name` 清单对账，单列缺失和未登记库（并发增删时复核，不能据此删除）。 |
| 日开通量、峰值与入口分布 | `_system` 按 UTC 日绑定窗口：`SELECT count() AS n FROM workspace WHERE created_at >= $since AND created_at < $until GROUP ALL;`。另对 `pro_trial_claim` 按 `state` 聚合、对 `ops_invitation` 按 `status` 聚合（同样使用 `created_at` 窗口）；测试与代办用脱敏应用日志分流，不跨表相加。保留近 7–14 天日峰值及滚动 1 分钟峰值/并发；已删记录不可见，以请求日志校正失败、回收和重放。 |
| 开通和补货成本基线 | 现有 `[pro-trial]` batch/stage 日志：按请求统计模板、模板之外、试用交付、激活、换票及端到端 p50/p95/p99；无独立换票耗时则标记缺口。对齐 TiKV 提交延迟、冲突/重试和 IO 的峰谷，确认何时可跑一条后台构建。 |
| 迁移版本分布和门禁 | `_system`：`SELECT status, last_migration_version, quota_migration_state, count() AS n FROM workspace GROUP BY status, last_migration_version, quota_migration_state;`。`last_migration_version` 是控制面摘要，开通后可能未写；从目录确认仍存在的空库/新库/旧库各抽样，用已定位该库的只读会话执行 `SELECT version, applied_at FROM schema_version:current;`，并核对启动日志的 blocked/skipped。 |
| 策略挂载、代次和账本 | `_system` 抽查：`SELECT db_name, desired_quota_projection, applied_quota_projection, quota_migration_state FROM workspace WHERE status = 'active' LIMIT 20;`；对目录确认的库执行 `INFO FOR QUOTA ON DATABASE <库名> STRUCTURE;`（若需配额观测权限，用现有获准的只读路径），比较策略摘要、generation、ledger 状态/用量可信度和控制面投影；另确认实际试用/测试修订与可选模板包配置，不读取凭据。 |
| 每个已跑模板的空库占用、删库回收与监控阈值 | 用既有空库样本和对应时间窗的 TiKV KV 写入、磁盘/SST、compaction、备份及删除后回收指标。已知存在的样本库可用 `INFO FOR DB;` 粗核 schema/索引规模、用 `INFO FOR QUOTA` 核受管用量；目录与配额计数不能换算出完整库的物理字节。若现有指标只按集群聚合，报告可观测的增量区间或「暂无每库数据」，不为测量新建/删除生产库。 |
