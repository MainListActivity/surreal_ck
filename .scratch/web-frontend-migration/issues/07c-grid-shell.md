Status: done
Label: needs-triage

# WP-D2-07c — Grid 外壳（RevoGrid + Vite worker）+ GridView

## Parent

`.scratch/web-frontend-migration/issues/07-workbook-ui-migrate.md`（umbrella）

## What to build

表格的核心渲染路径，是整个编辑器的"看得见"的部分。

- `web/legacy/features/grid/Grid.svelte`（203 行，`@revolist/svelte-datagrid` 封装）搬到 `web/src/features/grid/Grid.svelte`。
  - 去掉 `import type { CreditorRow }` 这类 mock 类型，改用 `GridRow` / `GridColumnDef`。
- `web/legacy/features/editor/views/GridView.svelte`（1069 行，最大单文件）搬到 `web/src/features/editor/views/`：
  - 绑定 07a 的 editorStore：`visibleRows` / `visibleColumns` → RevoGrid source/columns。
  - 单元格编辑 commit → `editorStore.actions.saveRows`（直连 UPDATE）。
  - 行选中 / 插入空行 / 复制为草稿 → editorStore actions。
- **Vite 8 RevoGrid worker / 静态资源路径确认**（PRD 风险项）：RevoGrid 是 Web Component，确认在 Vite 8 standalone web 构建下 worker 正常加载；若有 polyfill 问题按 issue 07 Notes 单独立 issue。
- LIVE 实时更新：GridView 在 onMount 调 `subscribeLive(conn, sheet, {onUpsert, onRemove})` 驱动 editorStore.rows，onDestroy 退订。

## Acceptance criteria

- [x] 访问表格编辑器 → RevoGrid 渲染 + 从 SurrealDB SELECT 加载行（对应 umbrella 验收 1）。 _（`web/src/features/editor/views/GridView.svelte` + `editor-store.test.ts`「从 sheet 记录派生 columns + 业务行，并订阅 LIVE」）_
- [x] 单元格编辑 → SurrealDB UPDATE 直达，无后端跳跃（umbrella 验收 2 上半）。 _（`editor-store.test.ts`「带 id 走 updateRecord，合并进 rows」；浏览器经 `getSurreal()` 直连，无后端 workbook CRUD 代理）_
- [x] 另开一个 tab 编辑同表 → 本 tab LIVE 订阅立即看到变化（umbrella 验收 2 下半）。 _（`editor-store.test.ts`「CREATE/UPDATE upsert，DELETE 移除」+ `surreal-reconnect.test.ts` LIVE 注册/恢复/退避系列；双 tab 冒烟归入 QA 批次）_
- [ ] RevoGrid worker 在 dev + build 两种模式下都正常，console 无 worker 加载错误。 _待 QA 登录态核验：dev server 与生产 build 各打开一次表格编辑器，确认 Grid 渲染且 console 无 worker 加载错误。_
- [x] 删除组件内所有 electrobun import。 _（`grep -r electrobun web/src` 0 处，origin/main @ 验收时）_
- [x] svelte-check 0 错误。 _（`pnpm --filter @surreal-ck/web typecheck` 含 svelte-check，Quality gate CI 绿）_

## Blocked by

- 07a（editorStore seam）

## Notes

- GridView 是最大文件，迁移时优先保证渲染 + 编辑 + LIVE 三条主路；筛选/排序/分组工具条交互在 07f 接 viewParams。
- 滚动加载用 LIMIT + START（已在 `buildSelect` 支持），切忌一次 SELECT 整表。
