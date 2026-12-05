# 种子律所可承诺能力与已知边界清单

供老板和客户成功团队沟通首期试点使用。证据以本仓库 `main` 的 `d6637372` 为基线。正式交付按已通过的生产场景和目标工作区的启用情况确认。选用测试验证项做演示或试点时，先约定验收范围。[P-06 清单交付项](../../.scratch/pilot-production-readiness/issues/06-legacy-done-tickets-production-evidence.md#独立验收标准)

- **【已生产验证】** 有生产操作和结果记录，仅覆盖所列版本、环境和场景。使用合成数据或沙箱时在条目中注明。
- **【仅测试验证】** 有自动化测试、隔离环境联测或本地验收记录，可介绍为可演示能力。
- **【未验证】** 对应场景缺少通过回执，或仍待授权、配置或产品决策，暂缓承诺。代码合入、工单状态、复验派单和服务健康只作为查找证据的线索。

## 债权申报与核对

- **【已生产验证】** 历史生产验收中，债权人可在线提交申报和附件、回复补正，管理人可发布审查结论。验证使用隔离工作区和虚构资料，验收后已清理。[门户生产验收](../../.scratch/external-collaborator-portal/issues/05-follow-up-view.md) · [PR #278](https://github.com/MainListActivity/surreal_ck/pull/278)
- **【仅测试验证】** 已装破产债权模板包的工作区可创建带或不带示例的工作簿，关联债权人与申报，按成功导入的数据查看金额、审查状态和待审查事项。历史台账可按列名或别名映射，缺失的引用需要补齐后重导。[模板建簿测试](../../web/src/lib/bankruptcy-claims-template-pack.integration.test.ts) · [导入后仪表盘验收](../../.scratch/operating-iteration-plan/issues/14-imported-claims-dashboard-refresh.md) · [Excel 导入验收](../../.scratch/claims-vertical/issues/04-excel-import.md)
- **【仅测试验证】** 管理人可按识别码核对债权申报与企业账面，并排查看系统重算结果，定位金额差、利息差、缺证据和身份不符。分段单利重算保留计算依据和版本，现有规则覆盖逐笔重算，复利和罚息滚入本金超出范围。律所审核利率、起止日、合同依据及最终认定。[对账集成测试](../../web/src/lib/claims-reconcile.integration.test.ts) · [逐笔计息测试](../../web/src/lib/claims-interest.test.ts) · [单利规则](../claims-reconciliation/interest-rules.md)
- **【仅测试验证】** 数据体检可定位必填、格式、疑似重复、引用缺失等问题，支持预览修正、分派给处理人并由真人复核。重复候选交由律所判断，系统保留处理记录。[模板体检规则](../../.scratch/lawyer-team-data-operations/issues/04-template-check-rules.md) · [修正与复核联验](../../.scratch/lawyer-team-data-operations/issues/13-joint-acceptance.md)
- **【未验证】** 从历史 Excel 建簿、失败行重导、体检到 AI 提案及人工确认写回，仍缺整链生产通过和清理回执。[债权整链收口](../../.scratch/claims-vertical/issues/06-end-to-end-acceptance.md) · [P-06 生产复验](../../.scratch/pilot-production-readiness/issues/06-legacy-done-tickets-production-evidence.md)

## 外部协作者门户

- **【已生产验证】** 管理人可按名册批量签发并一次性下载专属链接，单独作废或补发。作废后旧链接和已打开会话的后续门户请求失效。债权人凭专属链接和名册信息校验进入，无需注册工作区账号。链接由管理人分发。[签发与作废验收](../../.scratch/external-collaborator-portal/issues/04-batch-token-issuance.md) · [门户入口约定](../adr/creditor-token-submit.md)
- **【已生产验证】** 债权人可查本人进度、补正往来和已发布结论的版本。管理人可按未提交、待补正、补正超期等状态催办。生产已抽检本人 PDF 及管理人的单人或全案往来 CSV，中文正常显示，内部笔记不出现在门户或文件中。[门户验收](../../.scratch/external-collaborator-portal/issues/05-follow-up-view.md) · [导出验收](../../.scratch/external-collaborator-portal/issues/07-templates-and-exports.md)
- **【仅测试验证】** 签发前预检配额，批次失败整批回滚，邀请 CSV 有公式防护测试。附件受文件类型、大小及存储配置限制。更新后的公开入口人机验证仍待独立生产浏览器复测。[批量签发工单](../../.scratch/external-collaborator-portal/issues/04-batch-token-issuance.md) · [门户路由测试](../../server/src/routes/claims-portal.test.ts) · [入口保护验收](../../.scratch/pilot-production-readiness/issues/04-public-portal-turnstile-and-rate-limit.md)
- **【仅测试验证】** 案件门户的债权表互查按限定字段展示，集成测试覆盖本人异议、他户异议和隐私字段隔离。异议期限、处理和纳入往来导出的生产口径待确认。[门户异议集成测试](../../server/src/claims-portal/progress.integration.test.ts) · [异议工单](../../.scratch/external-collaborator-portal/issues/06-objections.md) · [往来导出工单](../../.scratch/external-collaborator-portal/issues/07-templates-and-exports.md)
- **【未验证】** 债委会、法院专用只读聚合看板仍待批准和验收。少于 3 人的分组合并或隐藏，以及跨统计口径防推断，均为待验收规则。[聚合入口 ADR 草案](../adr/observer-aggregate-portal.md) · [看板验收项](../../.scratch/external-collaborator-portal/issues/09-observer-dashboard.md)

## 会议与名册核验

- **【已生产验证】** 仓库记录了外部人员在生产名册会议中发言并核对会后生成的纪要。该轮发现名单续记和纪要归类问题，证据范围限于这次发言与纪要核对。[PR #397](https://github.com/MainListActivity/surreal_ck/pull/397)
- **【仅测试验证】** 日常 Web 会议可邀请内部成员或让外部访客在等候室经主持人放行，使用音视频、会中消息和共享。日常会议默认关闭录制。[Web 本地验收](../runbooks/meeting-pilot-web-verification.md#日常会议与访客) · [主持人手册](../pilot/meeting-host-guide.md)
- **【仅测试验证】** 正式会议可绑定工作簿名册，批量发放个人链接与访问码。外部参会人首期走浏览器，按名册核验、显示名锁定，并可用等候室、单身份单会话、吊销和举手点名。测试覆盖同一身份替换旧会话或拒绝并发，以及外部参会凭证访问工作区数据被拒。[名册验收工单](../../.scratch/meeting-and-collaboration/issues/08-roster-verified-external-meeting.md) · [正式名册大会本地验收](../runbooks/meeting-pilot-web-verification.md#正式名册大会) · [首期 Web 决定 PR #339](https://github.com/MainListActivity/surreal_ck/pull/339)
- **【仅测试验证】** 支持签到、发起带截止时间的表决、书面意见和本人回执，配置归档后可把签到和表决结果写回工作簿。正式会议需先告知录制并取得参会人确认。隔离环境已验证授权下载存证包和独立哈希校验，表决结果及自动纪要仍由律所复核。[表决与回写](../../.scratch/meeting-and-collaboration/issues/10-meeting-attendance-voting-writeback.md) · [存证验收](../../.scratch/meeting-and-collaboration/issues/13-meeting-recording-and-evidence-bundle.md) · [会议纪要测试](../../server/src/db/meeting-notes.integration.test.ts)
- **【未验证】** 生产全流程验收、实际手机切网与微信跳转、正式签名原生端互通、并发容量与完整音视频存证仍待回执。本地移动视口和批量签发数量只作测试记录。存证验真可用于复核文件完整性，商用可信时间戳、司法电子签章与法律效力需另行确认。[全场景验收](../../.scratch/meeting-and-collaboration/issues/12-meeting-e2e-and-pilot-acceptance.md) · [原生发布门禁](../../.scratch/meeting-and-collaboration/issues/11-native-client-release-signing-pipeline.md) · [存证验收](../../.scratch/meeting-and-collaboration/issues/13-meeting-recording-and-evidence-bundle.md)

## AI 助手与提案

- **【仅测试验证】** 吉吉可按当前工作簿和用户权限检索或汇总台账，帮助整理审核摘要、材料缺失、疑似重复、金额及期限风险，提出字段修改或待办建议。模板和已有材料提供依据，律师复核建议与引用。[审核摘要与待办验收](../../.scratch/operating-iteration-plan/issues/17-claims-ai-review-tasks.md) · [模板行分析测试](../../server/ai/mastra/agents/row-analysis-agent.test.ts) · [债权检索与追问 PR #356](https://github.com/MainListActivity/surreal_ck/pull/356)
- **【仅测试验证】** 记录写入提案和仪表盘草稿可先预览，获授权用户确认后才写入。目标不明确时可要求补充或选择，断流、超时和写入失败有状态提示与重试入口。[提案确认测试](../../server/ai/mastra/workflows/router-workflow-suspend.test.ts) · [仪表盘草稿验收](../../.scratch/web-dashboard-migration/issues/05-ai-dashboard-draft-persist.md) · [确认失败恢复验收](../../.scratch/operating-iteration-plan/issues/15-ai-retry-and-confirmation-recovery.md)
- **【未验证】** 债权行分析的历史生产实测出现无可见提案与模型断流。修复后的生产整链回执仍待补齐，模型可用性和分析准确性须在试点中实测。审查意见、金额和法律结论由律所确认。平台法律语料另受来源许可与工作区权益约束。[生产故障与回归记录](../solutions/best-practices/row-analysis-reasoning-model-empty-output-2026-10-10.md) · [P-06 生产复验](../../.scratch/pilot-production-readiness/issues/06-legacy-done-tickets-production-evidence.md) · [法律内容灰度手册](../runbooks/legal-rollout-gates.md)

## 虚拟员工与办公室

- **【仅测试验证】** 办公室可展示花名册、任务、报告和活动，管理员可暂停、恢复和退休虚拟员工。花名册加载、重连及切换工作区有运行时单测。首次启用可设置目标、导入或跳过数据，再启动项目经理任务，重复提交可回到同一任务。数据分析师提出的受限建表或字段变更由工作区管理员审阅后执行。[花名册运行时测试](../../web/src/lib/office-runtime.test.ts) · [首次启用测试](../../web/src/lib/office-onboarding.test.ts) · [数据分析师确认验收](../../.scratch/virtual-office/issues/05-analyst-browser-confirmed-ddl.md)
- **【仅测试验证】** 员工续约、重连、去重和任务恢复有单测及集成测试。每日债权提醒依赖启用开关和适配的工作簿字段，旧版提醒的材料、待办及金额规则不能直接覆盖新版两表模板。[VER-06 工单](../../.scratch/virtual-employee-runtime/issues/06-connection-observability-capacity.md) · [每日提醒验收](../../.scratch/operating-iteration-plan/issues/18-daily-claims-risk-reminder.md) · [模板兼容记录](../../.scratch/claims-vertical/issues/02-claims-pack-and-seeding.md) · [提醒读取实现](../../server/ai/office/surreal-claims-risk-store.ts)
- **【未验证】** 生产首次启用至首份报告、花名册与活动跨成员更新、每日提醒送达，以及员工长期续约、重连和容量尚待专项回执。首报时限和并发量暂缓承诺。[办公室生产复验工单](../../.scratch/pilot-production-readiness/issues/06-legacy-done-tickets-production-evidence.md) · [员工运行观测手册](../runbooks/employee-runtime-observation.md)

## 数据导入导出

- **【仅测试验证】** 工作簿支持 CSV、`.xlsx` 和 `.xls` 导入，确认前可选工作表、核对字段映射和数据类型，拒绝行保留原始行号和原因。已有表追加可下载失败行、修正后单独重试，已写成功的行无需再导。新增结构须由管理员操作。导入按追加处理，覆盖已有行需走相应业务操作。[文件与列映射验收](../../.scratch/claims-vertical/issues/04-excel-import.md) · [导入恢复验收](../../.scratch/lawyer-team-data-operations/issues/01-import-batch-recovery.md)
- **【仅测试验证】** 批次撤销限本批新建记录。存在后续修改、外部引用或权限不足时整批阻止撤销。案件专用名册、企业账面可用各自模板，账面须关联已有名册，证件识别码以文本保真。[撤销验收](../../.scratch/lawyer-team-data-operations/issues/02-import-batch-undo.md) · [案件 Excel 模板](../claims-reconciliation/excel-templates.md) · [名册及账面导入测试](../../web/src/lib/claims-excel-import.test.ts)
- **【仅测试验证】** 通用工作簿逐表导出当前身份可读取的数据，生成 Excel 可打开的 CSV 文件，用于核对或交接。通用工作簿导出限 CSV 格式。[工作簿 CSV 测试](../../web/src/lib/workbook-csv-export.test.ts) · [导出格式测试](../../web/src/features/editor/registries/menu.test.ts)
- **【已生产验证】** 门户往来已有本人中文 PDF 和管理人单人或全案 CSV 下载回执，覆盖补正与已发布结论。异议记录的完整导出仍待验收。[往来导出验收](../../.scratch/external-collaborator-portal/issues/07-templates-and-exports.md) · [生产验真记录](../runbooks/pilot-production-acceptance.md)

## 权限与工作区隔离

- **【仅测试验证】** 每个工作区使用独立数据库，登录后只可进入获准的工作区。管理员管理成员和表结构，普通成员可按业务表权限读写数据，不能修改表结构。测试覆盖跨工作区读取拒绝和普通成员禁用后业务表读写收回。[工作区隔离 ADR](../adr/workspace-as-database.md) · [跨工作区联验](../../.scratch/lawyer-team-data-operations/issues/13-joint-acceptance.md#限制) · [成员权限集成测试](../../server/src/db/entity-member-permissions.integration.test.ts)
- **【仅测试验证】** 同一工作区内，默认共享业务表的有效成员可见全部行，并按表权限协作编辑。通用工作簿没有按承办人、案件行或筛选视图分隔的行级权限。需要划分阅卷范围的案件或团队按独立工作区安排。[业务表成员权限测试](../../shared/src/entity-table-permissions.test.ts) · [普通成员读写测试](../../server/src/db/entity-member-permissions.integration.test.ts)
- **【未验证】** 管理员权限收回的生产时效需单独核验。角色变化后，旧凭证可能在有效期内保留原角色。[角色变更边界](../adr/workspace-as-database.md#open-questions)
- **【已生产验证】** 外部债权人使用限定的门户会话，历史验收确认可看本人往来和发布结论，内部笔记不对外展示。[门户生产验收](../../.scratch/external-collaborator-portal/issues/05-follow-up-view.md)

## 托管版计费与配额

- **【已生产验证】** 律所可在官网提交试用申请并收到收件回执。试用经人工审核，期限、容量和 AI 使用范围按获批方案沟通。[试用申请回执](../../.scratch/pilot-production-readiness/issues/03-marketing-commercial-and-legal-compliance.md) · [试点对外口径](../runbooks/pilot-production-acceptance.md#对外沟通口径)
- **【已生产验证】** 内部测试及首批灰度工作区已有原生配额策略生效、实际用量对账和存量保留的回执。给具体律所报容量前，核对其工作区已应用的策略和可信用量。[生产配额灰度回执](../../.scratch/pilot-production-readiness/issues/05-native-quota-rollout-decision-and-cutover.md)
- **【已生产验证】** 生产通知接收端已在 Paddle 沙箱配置下收到测试通知。交易、订阅和退款事件均有入库记录，范围限于模拟通知和沙箱交易。[Paddle 沙箱实测记录](../../.scratch/pricing/PADDLE-LIVE-CUTOVER.md)
- **【仅测试验证】** 原生策略约束表、字段和记录的后续净增长，降额时保留已有数据，并允许合规更新或清理存量。容量视图、预警和超额拒绝有自动化测试。托管订阅绑定工作区、账户认领、席位和容量变化、账单查询有集成测试，自助开通限沙箱。[原生配额验收矩阵](../release/native-quota-acceptance-matrix.md) · [托管订阅 ADR](../adr/paddle-hosted-workspace-quota.md) · [Paddle 集成测试](../../server/src/billing/paddle-webhook.integration.test.ts) · [账单集成测试](../../server/src/billing/workspace-billing.integration.test.ts)
- **【未验证】** 全量配额切流、正式收款、实际支付方式、正式结账至开通、真实退款和对账仍待回执。试点之外的价格、席位、容量和续订规则按老板批准的方案沟通。服务结束的导出与留存按运营核实的结束状态处理。[切流验收项](../../.scratch/pilot-production-readiness/issues/05-native-quota-rollout-decision-and-cutover.md) · [正式收款切换清单](../../.scratch/pricing/PADDLE-LIVE-CUTOVER.md) · [数据留存手册](../runbooks/legal-data-retention.md)

## 私有云交付

- **【仅测试验证】** 可演示运营协助部署到律所自备主机。全新 Ubuntu 24.04 测试机已验从零安装、管理员登录和断线后重跑。身份服务需运营预建独立租户、客户端和首个管理员。[自带服务器验收](../../.scratch/one-click-delivery/issues/02-ssh-deployer-and-byo-server.md) · [身份交接手册](../runbooks/self-host-idp-provisioning.md) · [PR #423](https://github.com/MainListActivity/surreal_ck/pull/423)
- **【仅测试验证】** 可演示交付订单和 Web 授权向导。集成测试覆盖付款通知重放、加密提交及按订单擦除交付凭证、从检查点恢复交付步骤。[交付订单集成测试](../../server/src/delivery/delivery-order.integration.test.ts) · [PR #428](https://github.com/MainListActivity/surreal_ck/pull/428)
- **【未验证】** AWS、Google Cloud、Azure、阿里云的真实账号开通、回滚和授权撤销均待验收。私有云试点按单确认主机、可交付地域、身份服务、模型服务、数据位置与备份分工，首期按人工协助交付沟通。[真实云验收项](../../.scratch/one-click-delivery/issues/04-cloud-modules-batch1.md) · [自部署架构](../adr/self-host-bundle.md)

## 备份与恢复

- **【已生产验证】** 托管数据库的生产全量归档已加密异地保存，完成对象存储回读和异机隔离恢复对账。覆盖同一实例的工作区数据库、平台内容库和系统库。每日调度已有首次自动执行成功回执。[生产归档与恢复回执](../runbooks/surrealdb-offsite-backup.md#首次生产备份与异机恢复) · [定时备份回执](../runbooks/pilot-production-acceptance.md)
- **【已生产验证】** 数据库升级后曾出现连续备份失败。修复已应用到生产主机，手动补跑归档并通过异地回读。[PR #440](https://github.com/MainListActivity/surreal_ck/pull/440) · [生产修复与补跑记录](../../.scratch/incidents/2026-12-03-fork-fix-plan.md)
- **【未验证】** 修复后的定时持续成功、失败告警送达及最新归档的异机恢复仍待回执。手册中的恢复点目标为 24 小时以内，数据库恢复及验证目标为 4 小时以内，业务流量切换另行计时。正式恢复目标和服务承诺由老板确认。[RPO、RTO 与每日调度](../runbooks/surrealdb-offsite-backup.md#rporto-与每日调度) · [生产备份事故记录](../../.scratch/incidents/2026-12-03-fork-fix-plan.md)
- **【未验证】** 对象附件、会议存证文件、身份服务及密钥需要各自的备份恢复验收。客户自部署环境的备份责任和恢复方式按具体交付方案确认。[托管备份范围](../runbooks/surrealdb-offsite-backup.md) · [自部署备份设计](../adr/self-host-bundle.md)

## 英文界面

- **【仅测试验证】** 英文官网提供早期体验入口，D23 记录英文首页上线。试点可提供英文入口，英文申请至收件的独立生产回执待补。[英文站上线决策 D23](../../.scratch/product-decisions.md) · [英文站实现记录](../../.scratch/marketing-multi-region/issues/02-english-global-site.md) · [PR #409](https://github.com/MainListActivity/surreal_ck/pull/409)
- **【仅测试验证】** Web 应用在已迁移界面可选中文或英文，初始默认中文并记住选择。工作区入口、登录壳、导航、列表、常用设置、编辑器、仪表盘、Web 会议与邀请及 AI 抽屉已有双语覆盖。业务字段、资料原文和历史结果按原文展示，用户对 AI 回复语言的明确要求优先。[Web 英文化范围](../../.scratch/web-app-i18n/PRD.md) · [语言偏好测试](../../web/src/lib/i18n/locale.test.ts) · [编辑器与仪表盘测试](../../web/src/lib/i18n/editor-dashboard.test.ts) · [会议界面测试](../../web/src/lib/i18n/meeting.test.ts) · [AI 双语 PR #433](https://github.com/MainListActivity/surreal_ck/pull/433)
- **【未验证】** 英文 Web 全链路、移动端、无障碍，以及英文商业和法律材料仍待走查或审核。首期对外按英文早期体验沟通，完整英文交付和正式销售范围待老板确认。[英文交付审核工单](../../.scratch/web-app-i18n/issues/03-collaboration-ai-and-release-review.md) · [生产走查待办](../../.scratch/agent-dispatch.md)

## 法律内容授权现状

- **【已生产验证】** 平台内容运营链路曾用合成法规和文书在生产验证发布、修订、撤回、恢复与投影读取。验收来源明示不可售。[合成内容生产验收](../../.scratch/legal-content-mcp/issues/10-codex-e2e.md)
- **【仅测试验证】** 内容读取和 AI 引用逐项核对来源许可、工作区权益及开放状态，引用可定位到获准的具体版本。法务语料访问和法律研究 AI 有独立灰度开关。[授权研究验收](../../.scratch/legal-content-access/issues/06-authorized-ai-research.md) · [灰度手册](../runbooks/legal-rollout-gates.md)
- **【未验证】** 真实来源试点记录中，税务法规库样本仅允许内部核验提交，国际商事法庭文书样本仅允许学习研究提交，两者均无客户发布权。可提供给种子律所的商用语料清单、允许阅读、引用、导出或供 AI 使用的范围，以及现行生产运营主体和能力配置，**未见记录，需老板确认**。确认前，按律所自有台账及其授权材料介绍 AI，暂缓承诺平台法规或案例库覆盖、全文交付及更新频率。[真实来源许可记录](../../.scratch/legal-content-acquisition/pilot-2026-10-01.md#来源与许可本轮核验过的准入证据) · [真实来源试点验收](../../.scratch/legal-content-acquisition/issues/04-real-source-pilot.md) · [P-06 生产复验](../../.scratch/pilot-production-readiness/issues/06-legacy-done-tickets-production-evidence.md)

## 待老板确认

- 确认首期纳入哪些客户工作区，以及哪些债权、导入、AI 写回和办公室测试项进入试点验收。外部门户的异议期限、归档范围和只读看板开放对象需单独定稿。[P-06 生产复验](../../.scratch/pilot-production-readiness/issues/06-legacy-done-tickets-production-evidence.md) · [异议工单](../../.scratch/external-collaborator-portal/issues/06-objections.md) · [看板 ADR](../adr/observer-aggregate-portal.md)
- 按目标场次确认 Web 会议席位、参会端、录制告知、知情确认及留存要求，取得生产全场景回执后再确认正式会议交付口径。[会议全场景验收](../../.scratch/meeting-and-collaboration/issues/12-meeting-e2e-and-pilot-acceptance.md)
- 按来源、许可版本、有效期、允许动作与授权工作区核定法律语料清单，并确认运营配置可支持该范围。[真实来源试点验收](../../.scratch/legal-content-acquisition/issues/04-real-source-pilot.md) · [法律内容发布门禁](../runbooks/legal-rollout-gates.md)
- 确认正式收款、可售地域、席位和容量，明确自带服务器首批支持与客户接管范围。真实云账号验收通过后再确认一键交付。[正式收款清单](../../.scratch/pricing/PADDLE-LIVE-CUTOVER.md) · [云交付验收项](../../.scratch/one-click-delivery/issues/04-cloud-modules-batch1.md)
- 在取得修复后的定时备份、告警及最新恢复回执后，确认数据保护范围、恢复点、恢复时长和业务切换口径。[备份恢复手册](../runbooks/surrealdb-offsite-backup.md) · [生产修复记录](../../.scratch/incidents/2026-12-03-fork-fix-plan.md)
- 确认英文生产走查和材料审核结果，再确定正式英文交付和销售范围。[英文交付审核工单](../../.scratch/web-app-i18n/issues/03-collaboration-ai-and-release-review.md)
