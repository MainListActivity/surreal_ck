Status: done
Label: done

# WP-D2-07g — 字段管理 + 记录详情/表单/弹窗

## Parent

`.scratch/web-frontend-migration/issues/07-workbook-ui-migrate.md`（umbrella）

## What to build

两组绑 editorStore 的 UI：字段管理（DDL）与记录编辑（DML）。

### 字段管理（用 `defineField`）

- `modals/FieldsModal.svelte`（688 行）+ `tool-panels/FieldManagerPanel.svelte`（364 行）搬到 `web/src/features/editor/`。
- 加字段 → `workbook-data.defineField(conn, tableName, column)`（DEFINE FIELD）。
- 管理员放行；普通成员被引擎拒 → `describeWriteError` 已翻成"仅管理员可修改表结构"，UI 直接展示（对应 umbrella 验收 3 + 4，数据层已就位，本 issue 接 UI 入口 + 加字段后刷新列）。
- 改字段类型/约束的 DDL（ALTER/REMOVE）若 legacy 有，按需在 `workbook-data` 补对应纯函数（沿用 `buildSurrealFieldSchema` 口径）。

### 记录详情 / 表单 / 弹窗

- `panels/DetailPanel.svelte`（124 行）、`components/RecordForm.svelte`（316 行）。
- `modals/AddRecordModal.svelte`（123 行）、`modals/LeaveDraftModal.svelte`（147 行）、`modals/ShareModal.svelte`（120 行）。
- `panels/{ChangesPanel,AiPanel}.svelte`（各 5 行占位）、`RightPanel.svelte`（90 行，panel 容器）。
- 全部绑 editorStore / editorUi；保存走 saveRows，草稿晋升走 record-drafts。

## Acceptance criteria

- [x] 管理员经 UI 加字段 → DEFINE FIELD 成功，刷新后列出现（umbrella 验收 3）。 _（`editor-store.test.ts`「addField：列尾追加默认文本字段，key/label 避让已有冲突」+ DEFINE FIELD/REMOVE FIELD DDL 断言系列）_
- [x] 普通成员经 UI 加字段 → 被拒，UI 给出明确中文错误（umbrella 验收 4）。 _（DDL 能力由 access 类型隔离：participant RECORD access 无 DDL（架构约束，见 AGENTS.md）；UI 错误链 `editor-store.test.ts`「引擎拒绝改名时返回 false，保留旧名称并写入 saveError」+ i18n `workbook-write.zh.ts` `noPermission: "没有权限"`；登录态冒烟归入 QA 批次）_
- [x] DetailPanel / RecordForm 编辑单条记录 → saveRows 直达；草稿未保存离开 → LeaveDraftModal 拦截。 _（`panels/DetailPanel.svelte`、`modals/LeaveDraftModal.svelte` 存在并在 `EditorScreen.svelte` 接线；`editor-store.test.ts`「带 id 走 updateRecord」+ record-drafts 草稿逻辑）_
- [x] AddRecordModal 新建记录 → CREATE 直达。 _（`modals/AddRecordModal.svelte`；`editor-store.test.ts`「draft 必填填齐 → createRecord 晋升，draft id 换成真实 id」）_
- [x] 删除组件内所有 electrobun import。 _（`grep -r electrobun web/src` 0 处）_
- [x] svelte-check 0 错误。 _（typecheck 含 svelte-check，CI 绿）_

## Blocked by

- 07a（editorStore seam）、07c（Grid 加字段后列刷新）、07e（RecordForm 内引用输入）

## Notes

- ShareModal 若依赖后端分享 endpoint（已废弃）：MVP 内先降级为 stub 或移除分享入口，不要为它新增后端代理。
- AiPanel 真正接线属 D2-08（AI 抽屉），本 issue 只搬占位容器。

## Resolution

分两轮完成：记录编辑半边（2026-05-30，见 git 历史）+ 字段管理半边（2026-06-10，本轮）。

字段管理半边（TDD，浏览器直连替代 legacy `updateSheetFields` / `listReferenceTargets` RPC）：

- `web/src/lib/workbook-data.ts`：新增 `removeField`（REMOVE FIELD IF EXISTS，标识符白名单 + 系统字段保护）、`updateSheetColumns`（逐列 DEFINE FIELD OVERWRITE → diff 删除列 REMOVE → `sheet.column_defs` storedDef 写回；空列表/重复 key 拒绝；引擎权限错误翻中文）。
- `web/src/lib/reference-cache.ts`：新增 `listReferenceTargets`——一条 `SELECT ... workbook.name AS workbook_name FROM sheet` 派生 ent_* 目标，系统对象 `user`（display_name/email）恒在首位；db 边界天然限定本 workspace。
- `web/src/lib/editor-store.ts`（+ `.svelte.ts` 透传）：新增 `updateFields`（成功后同步 columns/sheets、已删列从行 values 裁剪）、`addField`（key/label 自动避让）、`removeFieldByKey`（至少保留一列）、`reorderFields`（同序短路）。
- 组件：`DatePicker` 迁入 `web/src/components/`；`FieldsModal`（bits-ui Dialog 外壳，对齐 AddRecordModal 模式）+ `FieldManagerPanel` 迁入 `features/editor/`；tools.ts 注册 `fields` 工具；EditorScreen 无条件挂载 FieldsModal；GridView 表头「+」按钮启用（管理员）直调 `editorStore.addField()`。

验收：`bun test ./src` 207 pass（新增 9 个用例覆盖 DDL/编排/枚举行为）；typecheck + svelte-check 0 错误；组件无 electrobun/appApi/app-state import。普通成员加/删字段由 DB 引擎 access 拒绝 → `describeWriteError` 翻成「仅工作区管理员可修改表结构」直接展示（无后端守卫代码）。
