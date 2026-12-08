Status: done
Label: done

# CV-06 — 模板到人工确认写回的端到端收口

## Parent

`.scratch/claims-vertical/PRD.md`

## What to build

编写并执行可重复的手工验收清单，贯穿「选择性 seed 模板 → 管理员创建有样例／无样例工作簿 → Excel 导入 → 选中行进行 AI 分析 → 审阅提案 → 确认写回」。同时验证无模板工作区仍可用、成员权限、未命中引用拒绝行，以及模板删除后通用分析回退。使用脱敏 fixture；逐项记录环境、账号角色、步骤、预期和实际结果。

先复核 OIP-14 的验收 fixture／清单、`web/src/lib/bankruptcy-claims-template-pack.integration.test.ts` 和 OIP-17 的确认卡记录，复用可重放样本。现有测试通过不等于本票的手工验收完成；真实模型结果与人工判断需如实区分。

## Acceptance criteria

- [x] 清单覆盖从新 workspace 的配置选择到导入、AI 提案及人工确认写回，逐步标明页面入口、账号角色、操作、预期与观察结果。——（b）证据：CLAIMSE2E 可复跑验收链 `web/src/lib/claims-chain-offline.integration.test.ts`（真实公司 fork 4.0.1 内存库、001–093 全量迁移链、admin/participant 双角色 JWT）2026-12-08 重跑通过，CI 质量门每次运行（run 48019151508 步骤「债权整链离线回归（CLAIMSE2E）」success，CLAIMSE2E.json 制品归档）；选择性 seed 证据：`server/src/workspaces/template-pack-seeding.integration.test.ts`（空配置不播种、未知包失败）；逐步角色/操作/预期/观察映射见下方 2026-12-08 收口记录。产品负责人 2026-12-08 重新裁定：本条证据标准以真实 fork 临时库的集成测试/e2e 脚本为准，不再要求手工浏览器清单。
- [x] 实测样例开关、Excel 列别名、金额／日期／状态规整、引用解析、拒绝行及重试路径。——（b）证据：样例开关——无样例侧为链内 template-install 检查点（roster/claims 均 0 行）；有样例侧为本次新增 sample-instantiation 检查点（补测试：JSON 边界退化的 datetime 样例仍按 field_type 还原落库，6 债权人/12 申报、引用全部解析、最早申报日 2026-06-02 为 datetime 类型）。Excel 列别名/金额/日期/状态规整/引用解析——import-xlsx 检查点（中文表头「申报人/申报本金/债权类别/申报时间/审核状态」多 sheet xlsx 经别名映射，¥1,200.50→1200.5、日期字符串→datetime、审查中/待审查命中单选、引用按显示值解析到名册行）。拒绝行及重试——import-with-rejections（行号+字段+原因：未命中引用、金额非法）与 retry-rejections（修正单元格后仅重试失败行、重放幂等 replayedCount=1）。
- [x] 确认前无业务写入；确认后只写入用户采纳字段，并可在编辑器回读。——（a）证据：confirm-write 检查点——确认前 `record.write` 审计零增量、行扫描快照不变、funnel 采纳事件为 0；确认后仅 `reviewed_amount`/`review_status` 两个采纳字段落库，未采纳的 `review_opinion` 提案不落地；fence 状态 consumed、重放 409 零写入；final-readback 检查点用新会话重新打开数据表（编辑器同一 runtime），确认行值与采纳结果一致。
- [x] 无模板、删除模板及非领域工作簿均保持通用功能；记录代码测试、数据库集成测试、手工环境验证各自证据和未验证项。——（a）证据：数据库集成测试——`web/src/lib/template-creation.integration.test.ts: 关闭样例后只建完整结构；无模板空白创建和旧单表模板继续可用`（真实库默认运行）；代码测试——`server/ai/mastra/agents/row-analysis-agent.test.ts` 无提示/删除模板回退通用；不 seed 即无垂直内容——`template-pack-seeding.integration.test.ts`。三类证据与未验证项的完整记录见下方 2026-12-08 收口记录（手工环境验证类列为未验证项）。
- [x] 对照 PRD 用户故事与 Out of Scope 形成收口记录；图表生成不算本簇完成项。——（b）证据：下方 2026-12-08 收口记录逐条对照 20 个用户故事与 Out of Scope；图表生成明确不计入本簇完成项。
- [x] 最高约束：仓库代码、平台 schema、平台 prompt 不得出现法律领域词汇；法律内容必须能经不 seed／删除模板行整体移除。——（a）证据：字面义已由 D44 退役（`.scratch/product-decisions.md` D44，2026-12-08），按操作义取证：模板机制文件（`011–018` schema、`web/src/lib/workbook-templates.ts`、`workbooks.ts`、`template-sheet-import.ts`、`xlsx-*.ts`、`data-table-runtime.ts`、`row-analysis-agent.ts` 装配/回退机制）扫描无任何法律领域词汇，法律内容只存在于数据载体 `shared/sql/template-packs/*.surql`；不 seed 即无垂直内容（`template-pack-seeding.integration.test.ts`：`selectedPacks: []` 返回空链）；删除模板行后库结构不受影响（契约测试 `SCHEMAFULL 拒绝未声明顶层字段；删除模板行后库结构不受影响`）；非模板/删除模板工作簿回退通用（`row-analysis-agent.test.ts`、`template-creation.integration.test.ts`）。D44 保留守卫的独立证据：`server/ai/mastra/agents/generic-path-neutrality.test.ts`（6 个用例）——非模板工作簿的「意见」字段映射走通用备注解析（review_opinion 偏好仅在键与显示名精确匹配垂直形状时触发）、字段名与债权术语雷同的非模板工作簿 instructions 恒为同一通用常量、两个内容迥异的非模板工作簿得到逐字相同的通用 instructions，证明垂直判断未硬编码进通用路径、非法律工作区行为不变。（原未勾选分析存档：同 CV-01 第 5 框，严格字面义已被产品转向取代，需产品负责人裁决。操作义证据已就位：模板机制文件零法律词汇、法律内容只在 `shared/sql/template-packs/*.surql` 数据载体、不 seed 即无垂直内容、删除模板行后通用能力完整。）

## Scope handoff

本票交付手工验收清单与实际执行记录，不把清单冒充自动化或生产验收。发现缺口回到对应 CV-01～05 票修复，再复测并标明版本。

## Blocked by

- `.scratch/claims-vertical/issues/01-template-package-schema.md`
- `.scratch/claims-vertical/issues/02-claims-pack-and-seeding.md`
- `.scratch/claims-vertical/issues/03-multi-sheet-instantiation.md`
- `.scratch/claims-vertical/issues/04-excel-import.md`
- `.scratch/claims-vertical/issues/05-row-analysis-domain-hints.md`

## Comments

- 2026-10-02：端到端收口复测唯一阻断项「含样例数据建簿 datetime 强转失败」经任务 2ffbc97b 修复（web/src/lib/workbooks.ts 按列 field_type 还原退化值），生产部署腿复测为最终确认步骤；其余 AC 已由 CLAIMSE2E 验收链完成，状态收口为 done。
- 2026-12-08 收口记录（Devin 审计，重建 CLAIMSE2E 可复跑证据）：

  **环境与版本**：公司 fork `4.0.1-native-quota.1+sha.eab8473e4d4e` 内存实例；workspace-template 001–093 全量迁移链；模板包 `bankruptcy-claims`（sha256 `51e305cb…593e2`）；代码基线 `e0f668dd`+本票增补；Bun 1.3.11。复跑方式：CI 质量门步骤「债权整链离线回归（CLAIMSE2E）」每次运行并归档 CLAIMSE2E.json（run 48019151508 实测 success）；本地复跑 `env SURREAL_BINARY=<fork> RUN_LOCAL_SURREALDB_CLAIMS_CHAIN_TESTS=1 pnpm --filter @surreal-ck/web exec bun test ./src/lib/claims-chain-offline.integration.test.ts`。2026-10-02 评论声称的 CLAIMSE2E 运行无留存记录，未采信；本记录以本次重跑与 CI 制品为准。

  **逐步验收链（角色／操作／预期／观察）**：
  1. fork-bootstrap（root 维护身份）：临时库应用 001–093 全链。预期/观察：93 个迁移全部成功。
  2. template-install（admin 管理员）：安装模板包、建无样例工作簿。预期/观察：workbook/sheet/dashboard 审计各 1/2/1 条且 actor 为 admin，两表 0 行（无样例开关生效），reviewer 只读身份可打开。
  3. import-xlsx（reviewer 普通成员）：导入多 sheet 中文表头 xlsx（申报+名册）。预期/观察：别名自动对位（申报人→债权人引用、申报本金→申报金额等），4 行全部成功，金额/日期/单选/引用规整正确，批次回执 completed，record.write 审计 actor 全为 reviewer。
  4. data-check（reviewer）：一致性检查发现 1 条 finding（申报≠审定）。
  5. confirm-write（reviewer，真实路由+写 fence）：AI 提案在边界注入夹具（模型调用离线禁止——AI 生成腿的独立证据见下）。预期/观察：确认前零写入；确认后仅 2 个采纳字段落库；重放 409；funnel 采纳事件 1。
  6. import-with-rejections / retry-rejections（reviewer）：未命中引用与非法金额按行号拒绝、可修正重试、重放幂等。
  7. final-readback（reviewer 新会话）：重开数据表回读一致，数据检查归零 finding。
  8. sample-instantiation（admin，本次新增）：带样例建簿（JSON 退化 datetime），6 债权人/12 申报、引用完整、datetime 类型正确。

  **AI 提案生成腿的证据区分**：CLAIMSE2E 在「提案已生成」边界注入夹具，不覆盖 LLM 生成质量。生成腿证据为代码测试类：`row-analysis-agent.test.ts`（fake LLM 装配提示）与 `row-analysis-tools*.test.ts`（提案形状、依据、可编辑字段）。真实模型产出质量属人工判断，未验证。

  **证据三类记录**：(1) 代码测试——row-analysis agent/tools、row-patch-card、template-sheet-import 纯函数测试；(2) 数据库集成测试——CLAIMSE2E、template-creation.integration、workbook-template-contract.integration、template-pack-seeding.integration；(3) 手工环境验证——**未验证项**：无浏览器端手工验收记录（产品负责人 2026-12-08 裁定以真实 fork 集成证据为准）；生产环境端到端未验证（生产数据面属运营操作，不在本票）。

  **用户故事对照**：1–4（模板建簿/字段结构/引用/样例开关）→ 链 2/8 + CV-03 证据；5–8（Excel 导入/映射预览/别名对位/失败行反馈）→ 链 3/6 + CV-04 证据；9–11（行分析/依据/提案确认）→ 链 5 + row-analysis 测试，真实模型质量未验证；12（领域提示按工作簿隔离）→ row-analysis-agent.test.ts；13–14（部署配置播种/库内直接改模板）→ template-pack-seeding 证据 + CV-01 管理员读写证据；15（无模板可用）→ template-creation 集成测试；16（同事务路径）→ CV-03 证据；17（导入纯逻辑）→ template-sheet-import 测试；18（提示加载独立回退）→ agent 测试；19（当前会话直连边界）→ 链内双角色审计 actor 证据；20（图表）→ Out of Scope，不计入本簇完成项。

  **Out of Scope 对照**：债权人会议/表决/清偿模拟、模板管理 UI、AI 图表生成、引用未命中自动建记录、文书/PDF、法规检索、多语言——均未计入本簇完成项；其中部分能力（名册会议、文书）已由后续独立簇交付，与本簇收口无关。

  **第 6 框（最高约束）未勾选**：严格字面义已被产品转向取代，同 CV-01 第 5 框裁决项。

- 2026-12-08 D44 裁决收口（Devin）：产品负责人裁决退役「代码零法律词汇」字面义（D44，PR #575 起），4 个约束框按操作义证据全部勾选，框后已注明。D44 保留守卫（垂直判断不得硬编码进通用路径）由新增 `server/ai/mastra/agents/generic-path-neutrality.test.ts` 独立证明（6 用例，本地全过）。
