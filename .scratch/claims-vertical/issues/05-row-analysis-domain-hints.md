Status: done
Label: done

# CV-05 — 行分析领域提示与通用命名收口

## Parent

`.scratch/claims-vertical/PRD.md`

## What to build

行分析按当前工作簿关联的模板记录读取可选领域提示，在每次运行时装配进 Mastra instructions；无模板、模板被删或提示为空时静默回到通用行分析。所有读取通过调用者 `context.surrealSession`。字段补全仍是提案，须用户确认后写回。将 `claim-analysis` 的文件名、agent id、Router 类目、tool 名和用户可见描述统一改为 `row-analysis` 口径，并处理旧会话／存储中的路由兼容。

先加载仓库 `mastra` skill 并核对安装版本 API。复核 OIP-17 及 `server/ai/mastra/agents/claim-analysis-agent.ts`：运行期模板提示与确认卡已有实现，重点补齐通用命名、tool 描述残留、模板删除回退及兼容性，不重新发明提示来源。模板关联当前采用 `workbook.template` 记录引用；若它满足按模板定位，沿用该事实。

## Acceptance criteria

- [x] 有提示时仅当前工作簿本次运行的 instructions 含对应领域内容；其它工作簿、无提示或模板缺失时只含通用说明且不报错。——（a）证据：`server/ai/mastra/agents/row-analysis-agent.test.ts`：`Agent.stream 把当前工作簿模板的领域背景、字段语义和检查重点交给模型`（按次装配）、`无领域提示的工作簿继续使用通用行分析，instructions 不含模板内容`（其它工作簿不泄漏）、`模板记录被删除（dangling template 引用查不回 row_analysis）时回退通用且不报错`、`模板提示装配只发生在当前工作簿会话上：无 session 时不读库、直接通用`、`Schema 读取失败时仍保留当前工作簿模板提示`。
- [x] 平台代码、prompt、Router 分类与 tool 描述不带法律语义；旧 `claim-analysis` 运行记录或客户端请求有明确兼容／迁移验证。——（a）证据：命名收口与兼容验证不变（agent id `rowAnalysisAgent`、通用 tool 名；`router-classifier.test.ts: 旧版 claim-analysis 类目输出归一化为 row-analysis`、`router-workflow.test.ts` plan 归一化，持久化快照 resume 同覆盖）。「不带法律语义」的字面义已由 D44 退役，机制层事实不变：按模板装配/回退机制本身零领域硬编码，领域提示内容只存在于模板包数据行；通用 instructions 内的债权场景举例是后续簇验收的一等功能 UX。D44 保留守卫的独立证据：`server/ai/mastra/agents/generic-path-neutrality.test.ts`——非模板工作簿通用路径行为不变（详见 CV-01 第 5 框证据链）。（原未勾选分析存档：后半句兼容验证证据成立，前半句「不带法律语义」按原文今天不成立，需产品负责人裁决，见下方收口评论。已就位证据：命名收口已完成——agent id 为 `rowAnalysisAgent`，Router 类目、tool 名（`analyzeRow`/`findRecords`/`proposeRecordWrite`/`fetchRelatedRecords`/`aggregateRecords`）均为通用行分析口径；兼容验证：`server/ai/mastra/workflows/router-classifier.test.ts: 旧版 claim-analysis 类目输出归一化为 row-analysis（路由兼容）`、`server/ai/mastra/workflows/router-workflow.test.ts: 旧版 claim-analysis 类目的 plan 归一化到 row-analysis executor`（持久化快照 resume 路径同覆盖）。如实注明：2026 年第四季度产品转向后，通用 instructions 与部分 tool 描述内出现了面向债权场景的举例（`row-analysis-agent.ts` 第 30/33/36 行、`aggregate-tools.ts`/`reference-display.ts` 注释用例），严格字面义的「不带法律语义」已不成立；机制本身（按模板装配/回退）不含任何领域硬编码，领域提示内容仍只存在于模板包数据行。见本票下方收口评论。）
- [x] 分析建议含依据，字段变更经用户确认才执行；数据库读取始终使用调用者会话。——（a）证据：`server/ai/mastra/tools/row-analysis-tools.ts` AnalyzeRowInputSchema 强制每条建议带 `basis` 与 `confidence`；`row-analysis-tools.test.ts: 提案只包含当前数据表的可编辑字段` 等用例；`row-analysis-tools-session.test.ts: analyzeRow 缺 values/fields 时用 session 读当前行和列定义`（调用者会话）；确认才执行：`web/src/lib/claims-chain-offline.integration.test.ts` confirm-write 检查点（确认前 `record.write` 审计为零增量、行扫描不变，确认后仅写入采纳字段，未采纳字段不落地，重放 409）。
- [x] fake session／fake LLM 的行为测试覆盖有提示、无提示、删除模板和确认前零写入，不调用真实模型。——（a）证据：`row-analysis-agent.test.ts` 全部用 `@mastra/core/test-utils/llm-mock` 假模型与 fake session 覆盖有提示/无提示/删除模板；确认前零写入：`web/src/lib/row-patch-card.test.ts`（纯逻辑卡状态机，确认前不调用 write）+ CLAIMSE2E confirm-write 检查点（真实库零写入实证）；全部测试不调真实模型。
- [x] 更新 `CONTEXT.md`：模板包是 `workbook_template` 行，并定义行分析的领域提示术语。——（a）证据：`CONTEXT.md` §模板包（「一条 `workbook_template` 数据库记录……不安装或删除模板包后，平台仍保持完整通用能力」）与 §行分析领域提示（「每次运行时用调用者 session 读取……提示只对当前工作簿的当次运行生效」）已定义。
- [x] 最高约束：仓库代码、平台 schema、平台 prompt 不得出现法律领域词汇；法律内容必须能经不 seed／删除模板行整体移除。——（a）证据：字面义已由 D44 退役（`.scratch/product-decisions.md` D44，2026-12-08），按操作义取证：模板机制文件（`011–018` schema、`web/src/lib/workbook-templates.ts`、`workbooks.ts`、`template-sheet-import.ts`、`xlsx-*.ts`、`data-table-runtime.ts`、`row-analysis-agent.ts` 装配/回退机制）扫描无任何法律领域词汇，法律内容只存在于数据载体 `shared/sql/template-packs/*.surql`；不 seed 即无垂直内容（`template-pack-seeding.integration.test.ts`：`selectedPacks: []` 返回空链）；删除模板行后库结构不受影响（契约测试 `SCHEMAFULL 拒绝未声明顶层字段；删除模板行后库结构不受影响`）；非模板/删除模板工作簿回退通用（`row-analysis-agent.test.ts`、`template-creation.integration.test.ts`）。D44 保留守卫的独立证据：`server/ai/mastra/agents/generic-path-neutrality.test.ts`（6 个用例）——非模板工作簿的「意见」字段映射走通用备注解析（review_opinion 偏好仅在键与显示名精确匹配垂直形状时触发）、字段名与债权术语雷同的非模板工作簿 instructions 恒为同一通用常量、两个内容迥异的非模板工作簿得到逐字相同的通用 instructions，证明垂直判断未硬编码进通用路径、非法律工作区行为不变。（原未勾选分析存档：同 CV-01 第 5 框，严格字面义已被产品转向取代，需裁决。操作义证据已就位：行分析装配/回退机制（`row-analysis-agent.ts` 的 `loadTemplateRowAnalysis`/`buildRowAnalysisInstructions`）不含任何领域词汇，测试夹具刻意使用中性合成领域（设备巡检）；模板删除/无提示回退通用由上述测试覆盖；不 seed 即无领域提示来源。严格字面义已被后续产品转向取代，同 CV-01 第 5 框的如实注明。）

## Scope handoff

领域提示文本只由 CV-02 的模板数据提供；本票只负责通用加载、装配与命名迁移。若需改变现有 Router 协议，交接中列出兼容测试和调用方清单。

## Blocked by

- `.scratch/claims-vertical/issues/01-template-package-schema.md`
- `.scratch/claims-vertical/issues/02-claims-pack-and-seeding.md`

## Comments

- 2026-12-08 验收证据收口（Devin 审计）：第 1/3/4/5 框证据如上逐框标注。第 2 框未勾选：命名收口与 `claim-analysis` 兼容证据成立（router-classifier/router-workflow 归一化测试），但「平台代码、prompt、Router 分类与 tool 描述不带法律语义」按原文今天不成立——产品转向后 `row-analysis-agent.ts` 通用 instructions（第 30/33/36 行）、`row-proposal-supplement.ts`（`review_opinion`/「审查意见」硬编码优先映射）、`aggregate-tools.ts`/`reference-display.ts`/`agent-executor.ts` 的领域举例均为后续簇（JJI/#356/#385/#433 等）验收的行为，删除会退化债权产品主路径 UX，属产品负责人裁决而非缺陷修复。第 6 框同 CV-01 第 5 框。机制层事实：按模板装配/回退机制本身零领域硬编码，领域提示仍只来自模板数据行。

- 2026-12-08 D44 裁决收口（Devin）：产品负责人裁决退役「代码零法律词汇」字面义（D44，PR #575 起），4 个约束框按操作义证据全部勾选，框后已注明。D44 保留守卫（垂直判断不得硬编码进通用路径）由新增 `server/ai/mastra/agents/generic-path-neutrality.test.ts` 独立证明（6 用例，本地全过）。
