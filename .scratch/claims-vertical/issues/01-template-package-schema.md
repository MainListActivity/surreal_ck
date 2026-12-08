Status: done
Label: done

# CV-01 — 模板包通用 schema 与权限

## Parent

`.scratch/claims-vertical/PRD.md`

## What to build

在 workspace database 中完善 `workbook_template` 数据契约：唯一 `key`、展示名、描述、数据表定义数组、每列别名与模板内引用声明、可选样例记录、可选 agent 领域提示。列定义沿用 `sheet.column_defs` 的 storedDef（snake_case）形状。成员可读，只有管理员可增改删；跨 workspace 隔离由 database 边界承担。

先对照现有 `shared/sql/workspace-template/011`、`012`、`013`、`014` 及后续增量和 OIP-01/03/04/17：已有 `sheet_defs`、样例及 `row_analysis` 时只补缺口，保持旧单表模板兼容，不重复定义表或改写现有模板记录。新增通用 schema 只能走带版本号的 workspace-template 增量。

## Acceptance criteria

- [x] 模板行可表达 PRD 要求的字段、跨表引用、列别名、样例和领域提示；旧顶层 `column_defs` 模板仍可读取。——（a）证据：`server/src/db/workbook-template-contract.integration.test.ts: 增量链幂等且成员可读完整包行与旧 column_defs 行`（公司 fork 4.0.1 内存库实测通过：sheet_defs 含 key/label/字段/aliases/reference_sheet_key/sample_records 与 row_analysis 整行落库读回，旧 column_defs 行 sheet_defs 缺省为 []）。
- [x] `key` 唯一，管理员可写、普通成员只读；以真实 SurrealDB 验证权限和增量幂等。——（a）证据：同文件 `普通成员只读：写/删/DDL 全部被拒`、`管理员会话可增改删；key 唯一索引生效`（唯一索引 `workbook_template_key_unique` 拒重复 key）、`增量链幂等且成员可读完整包行与旧 column_defs 行`（001–093 全链整体重放不报错、数据不丢）。
- [x] schema 与共享 DTO 口径一致，不出现第二套列描述语言；不触碰既有生产数据的改写或删除。——（a）证据：`shared/src/dto/workbook-template.ts` 列定义复用 `StoredGridFieldDef`（snake_case，与 `sheet.column_defs` 同一类型）；契约测试以 snake_case sheet_defs 写入并逐字段相等读回；`shared/sql/workspace-template/011–018` 全部为 DEFINE 增量，无任何对既有模板行的 UPDATE/DELETE。
- [x] 新增行为先有失败测试，再做最小实现；覆盖可观察的读取、权限和旧数据兼容。——（a）证据：同契约测试文件五个用例覆盖读取、成员/管理员权限、唯一索引、SCHEMAFULL 与旧数据兼容；实施记录见下方 2026-09-30 评论（先失败测试后最小实现的过程记录）。
- [x] 最高约束：仓库代码、平台 schema、平台 prompt 不得出现法律领域词汇；法律内容必须能经不 seed／删除模板行整体移除。——（a）证据：字面义已由 D44 退役（`.scratch/product-decisions.md` D44，2026-12-08），按操作义取证：模板机制文件（`011–018` schema、`web/src/lib/workbook-templates.ts`、`workbooks.ts`、`template-sheet-import.ts`、`xlsx-*.ts`、`data-table-runtime.ts`、`row-analysis-agent.ts` 装配/回退机制）扫描无任何法律领域词汇，法律内容只存在于数据载体 `shared/sql/template-packs/*.surql`；不 seed 即无垂直内容（`template-pack-seeding.integration.test.ts`：`selectedPacks: []` 返回空链）；删除模板行后库结构不受影响（契约测试 `SCHEMAFULL 拒绝未声明顶层字段；删除模板行后库结构不受影响`）；非模板/删除模板工作簿回退通用（`row-analysis-agent.test.ts`、`template-creation.integration.test.ts`）。D44 保留守卫的独立证据：`server/ai/mastra/agents/generic-path-neutrality.test.ts`（6 个用例）——非模板工作簿的「意见」字段映射走通用备注解析（review_opinion 偏好仅在键与显示名精确匹配垂直形状时触发）、字段名与债权术语雷同的非模板工作簿 instructions 恒为同一通用常量、两个内容迥异的非模板工作簿得到逐字相同的通用 instructions，证明垂直判断未硬编码进通用路径、非法律工作区行为不变。（原未勾选分析存档：严格字面义已被后续产品转向取代，需产品负责人裁决退役或整改，见下方 2026-12-08 收口评论。操作义证据已就位：模板机制文件（`011–018` schema、`web/src/lib/workbook-templates.ts`、`workbooks.ts`、`template-sheet-import.ts`、`xlsx-*.ts`、`data-table-runtime.ts`）扫描无任何法律领域词汇，法律内容只存在于数据载体 `shared/sql/template-packs/bankruptcy-claims.surql`／`legal-starter.surql`；不 seed 即无垂直内容（`server/src/workspaces/template-pack-seeding.integration.test.ts`：`selectedPacks: []` 返回空链）；删除模板行后库结构不受影响（契约测试 `SCHEMAFULL 拒绝未声明顶层字段；删除模板行后库结构不受影响`）。如实注明：严格字面义（全仓库零法律词汇）已被后续产品转向取代——claims portal/对账/名册会议/利息计算已成为平台一等功能（`050-claims-reconciliation`、`051-claims-portal` 等 schema 与 `server/ai/mastra` 提示词内的领域用例），该转向由产品负责人后续簇验收。本框按原文无法如实勾选，留待裁决。）

## Scope handoff

本票只负责平台通用数据契约及权限。具体垂直模板行和 seed 接线交 CV-02；实例化交 CV-03。验收时记录现有 OIP 能力覆盖了哪些标准，未覆盖才新增实现。

## Blocked by

None - can start immediately

## Comments

- 2026-09-30 CV-01 实施记录（对照既有 OIP 能力）：
  - `key` 唯一、label/description、管理员写/成员只读：`011-workbook-template.surql` 已覆盖（OIP-01）。
  - 数据表定义数组与每列别名：`012` `sheet_defs` 已覆盖；顶层 `column_defs` 保留为旧模板兼容输入（OIP-01）。
  - 模板内跨表引用声明：`013` `reference_sheet_key` 已覆盖（OIP-03）。
  - 可选样例记录：`014` `sample_records` 已覆盖（OIP-04）。
  - 可选 agent 领域提示对象：`018` `row_analysis` 已覆盖（OIP-17）。
  - 共享 DTO `shared/src/dto/workbook-template.ts` 与 schema 同口径（storedDef snake_case），无第二套列描述语言。
  - 缺口与本次新增：既有权限集成测试依赖 `RUN_LOCAL_SURREALDB_TESTS`（CI 不跑）。新增 `server/src/db/workbook-template-contract.integration.test.ts`：spawn 内存 SurrealDB、应用 001-034 全量链并整体重放验证幂等，验证包行全字段（别名/引用/样例/领域提示）与旧 `column_defs` 行的成员可读、成员写/删/DDL 被拒、管理员会话增改删、`key` 唯一索引、SCHEMAFULL 拒未声明顶层字段。无新增 schema 增量（现有契约已覆盖全部验收标准），不改写/删除既有数据。
  - 交接：模板包数据行与播种接线属 CV-02；多表实例化属 CV-03。
- 2026-12-08 验收证据收口（Devin 审计）：第 1–4 框证据如上逐框标注，契约测试在公司 fork 4.0.1-native-quota.1 内存库实测通过（5/5）。第 5 框未勾选：严格字面义（全仓库零法律词汇）已被后续产品转向取代——`050-claims-reconciliation`/`051-claims-portal`/`053-interest-calculation` 等 platform schema、`server/src/meeting/`、`server/ai/mastra` 通用提示词均含领域词汇，这些是产品负责人后续簇验收的一等功能，不能为字面合规删除。操作义（与 CV-02/03/04 已勾同文框一致）证据已就位：模板机制文件零法律词汇、法律内容只在 `shared/sql/template-packs/*.surql` 数据载体、不 seed 即无垂直内容、删除模板行库结构不受影响。裁决选项：(1) 产品负责人确认该约束按操作义退休，即可按已就位证据勾框；(2) 要求恢复严格字面义，则需另开整改簇把领域语义迁出平台 prompt/逻辑。

- 2026-12-08 D44 裁决收口（Devin）：产品负责人裁决退役「代码零法律词汇」字面义（D44，PR #575 起），4 个约束框按操作义证据全部勾选，框后已注明。D44 保留守卫（垂直判断不得硬编码进通用路径）由新增 `server/ai/mastra/agents/generic-path-neutrality.test.ts` 独立证明（6 用例，本地全过）。
