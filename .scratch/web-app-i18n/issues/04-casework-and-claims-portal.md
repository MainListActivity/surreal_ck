Status: done
Label: done

> 收口（2026-12-09 票据对账）：实现在 main——PR #496（phase4 casework 合并）与 PR #577（phase5 案件执行/内容库/交付，合并提交 `e57c35f4`）。main 证据：`shared/sql/workspace-template/093-casework-display-metadata.surql`、`shared/sql/system/075-product-display-names.surql`、`bankruptcy-claims.surql` 英文显示名、CaseWorkbenchScreen/TemplatesScreen/ClaimsPortalScreen i18n 接线、#480 免登录英文浏览器回归。2026-12-06 离线验收记录在下文 Comments。剩余：生产英文界面走查复验为 QA 运营事项（不动票据状态，跟踪于 EXECUTION_PATH 运营余项）。


# 04 · 案件办理、模板创建与债权人门户

Anita 在生产英文界面（`b8442b0`）走查发现 5 项高优先级、4 项中优先级问题。

## 走查清单

- 高｜首页 → Create from template 页，以及管理员的「配置数据检查规则」对话框｜页名「从模板创建」，引导「选择一个业务模板，快速生成带预设结构的工作簿。模板由工作区维护，可由管理员增删。」，选项「包含样例数据」「创建空台账」，模板名「破产债权管理」，按钮「使用此模板」「配置数据检查规则」；对话框标题「破产债权管理 · 数据检查规则」，还有「规则声明（JSON）」「保存规则」｜整页和对话框都显示英文，模板名也要有英文。相关文件：web/src/screens/TemplatesScreen.svelte、web/src/components/TemplateCheckRulesDialog.svelte，模板名在 shared/sql/template-packs/bankruptcy-claims.surql
- 高｜Casework 工作台左列步骤导航 + 第 1 步导入面板｜步骤名「导入债权人名册」「发布受理公告」「签发链接 · 收集申报」「审查对账」「债权人会议」，旁边的状态徽标却是英文 In progress；导入面板有「名册与账面导入」「官方字段要求」「下载名册模板」「导入名册」「导入账面」；对空的 Sheet 1 点「从台账表带入」报错「「Sheet 1」还没有数据行。」｜步骤名、面板文案和错误信息都显示英文。相关文件：web/src/features/case/CaseWorkbenchScreen.svelte、web/src/lib/case-workflow.ts（caseWorkflowSteps 默认中文）、web/src/components/ClaimsImportDialog.svelte
- 高｜Casework →「案件主档、职工债权与法院裁定」展开区｜主档「案件名称」「程序类型」「裁定受理日」「法院核定管理人报酬（元）」「保存主档」；职工债权「职工姓名」「工资（元）」「公示状态」「保存职工债权」；裁定「裁定类型」「批准重整计划」「裁定日期」「保存裁定」；空态「尚未建立案件主档。」「尚无职工债权记录。」「尚无法院裁定记录。」｜三个表单的标签、按钮和空态都显示英文，货币单位不要写死「元」。相关文件：web/src/components/BankruptcyCasePanel.svelte
- 高｜Casework 第 3 步「债权人填报链接」区｜「为名册中的债权人生成专属链接。换发后旧链接即失效；批量生成的明文只在本次 CSV 下载中提供。」「批量生成并下载 CSV（已选 0 / 500）」，空态「名册为空。请先通过「债权对账导入」导入债权人名册。」｜操作、警示和空态都显示英文，「旧链接失效」和「明文只下载一次」这两条警示必须看得懂。相关文件：web/src/components/ClaimsTokenDialog.svelte
- 高｜Casework 第 4 步的「并排对账」和「利息重算」两个页签｜「并排对账」「利息重算」「债权对账 · 并排差异」「同步至多维表格台账」「生成破产财产分配测算表」「金额差 0」「缺合同或证据 0」「门户催办」「债权对账 · 利息重算」「债权人申报」，空态「暂无申报。债权人经填报链接填写（含保存草稿）后即出现在此列表。」｜主操作、筛选和空态都显示英文。相关文件：web/src/components/ClaimsReconcileDialog.svelte、web/src/components/ClaimsInterestDialog.svelte
- 中｜首页 → Blank workbook → Untitled workbook → Sheet 1｜自动生成的默认字段叫「名称」，网格首列和 Manage fields 列表里都是｜English 下新建时默认字段叫 Name。相关文件：web/src/lib/workbooks.ts 的 DEFAULT_BLANK_COLUMN
- 中｜Casework 第 2 步公告｜上方标题「发布受理公告」和说明「发布受理及债权申报公告，写明申报期限与第一次债权人会议的时间、地点，债权人可免登录查看。」是中文，下方编辑器已经是英文（Creditor announcements、Draft announcement、Filing deadline (Beijing time)、Save draft）｜标题和说明也显示英文，和编辑器一致。相关文件：web/src/features/case/CaseWorkbenchScreen.svelte、web/src/lib/case-workflow.ts
- 中｜Casework 第 5 步债权人会议入口｜「债权人会议」「按名册签发参会凭证，现场准入、表决并归档会议记录。」「进入债权人会议管理」是中文，点进去的目标页已经是英文（Manage creditors’ meetings、Create roster meeting）｜入口文案显示英文。相关文件：web/src/features/case/CaseWorkbenchScreen.svelte
- 中｜Workspace settings → Content entitlements → Content access 和 Source｜方案名显示「Pro 试用（QA验收夹具）」，集合名显示「LCA06 开放合成集」，和英文混在一起，比如「Pro 试用（QA验收夹具） · LCA06 开放合成集 · Content projection pending delivery」｜English 下显示方案和集合的英文名，或者有英文显示名时用英文名。这些是权益数据里的标签，正式套餐有没有同样问题没验证。相关文件：web/src/components/quota/QuotaOverview.svelte、web/src/lib/quota/presentation.ts

## 补充走查

- 债权人门户（ClaimsPortalScreen.svelte 及其子组件，免登录外部页）在 English 下只有 429 提示是英文，其他门户文案仍是中文。整页接入第 4 阶段英文化，语言按 URL、浏览器语言和切换器决定，不依赖登录态。覆盖在 hardcoded-chinese 门禁，并补 #480 的英文 Playwright 用例。

## 实现与验收

- 沿用分模块词典，中文保持原文案。业务录入、法律正文等按原文展示，模板与权益名称读可选英文显示字段，运营负责正式套餐数据。
- 货币金额和输入单位使用工作区币种。
- 扩展硬编码巡检，补齐相关单测和免登录浏览器回归。实现 PR 对照 9 项走查与门户补充项。

## Comments

### 2026-12-06 实现与离线验收

- 工作区迁移 093 为模板增加英文显示字段，并为案件记录增加可选币种。既有案件缺省沿用 CNY。系统迁移 075 允许运营为方案与集合维护英文显示名，客户读面按已有权益范围读取。
- 已验证中英文步骤、空台账提示、缺省名称、权益显示名回退和金额格式。Playwright 的英文用例从免登录入口完成身份核验、切换语言、草稿、附件、提交和补正，并核对原文补正要求。已有两种语言的限流和写入回归继续执行。
- 生产走查由 Anita 复验。现有运营记录在填入英文显示名后显示译名。
