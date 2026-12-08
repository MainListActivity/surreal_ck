Status: done
Label: done

# SHADCN-01 — Select 封装迁移（SelectMenu → shadcn Select）

## Parent

`.scratch/shadcn-migration/PRD.md`

## What to build

把手搓的 `components/SelectMenu.svelte`（351 行，自管浮层定位、键盘导航、document-pointer 外点关闭）替换为 shadcn-svelte 的 Select 封装（底层 bits-ui Select）。

走封装路线：`pnpm dlx shadcn-svelte@latest add select`，把封装层拉进 `$lib/components/ui/select/`，官方默认样式即可（视觉对齐留 SHADCN-04）。然后把 4 处复用点改为引用新封装，最后删除 `SelectMenu.svelte`。

复用点共 4 处：`features/editor/modals/ShareModal.svelte`、`features/editor/components/RecordForm.svelte`、`features/editor/tool-panels/FilterPanel.svelte`、`features/editor/tool-panels/SortPanel.svelte`。

这是封装路线在本项目的试金石——它跑通后 SHADCN-02 / 03 套路复制。

## Acceptance criteria

- [x] `$lib/components/ui/select/` 经 CLI add 生成，官方默认样式。——（a）证据：`web/src/lib/components/ui/select/` 目录为 shadcn-svelte 官方产物结构（select.svelte/trigger/content/item/label/separator/scroll 按钮等 14 件 + index.ts 桶导出），子组件全部为 `bits-ui` `SelectPrimitive.X` + `cn()` 的官方封装形态（如 `select-trigger.svelte` 头两行 import），无手改样式。
- [x] 4 处复用点全部改为引用新 Select，行为等价（选中、占位、禁用、icon、空值）。——（b）补测试：4 处复用点（`ShareModal.svelte`、`RecordForm.svelte`、`FilterPanel.svelte`、`SortPanel.svelte`）均 `import { SelectMenu } from "$lib/components/ui/select/index.js"`（封装层沿用原导出名）；行为等价证据为新增浏览器测试 `web/e2e/shadcn-interaction.spec.ts`（playwright + vite harness，真实组件挂载）：`SelectMenu：占位、选中、禁用项与禁用整体行为等价`（占位/选中/icon 渲染/禁用项 data-disabled/整体禁用）与 `SelectMenu：空值清除选项行为等价`（空字符串值回读不错位），本地 6/6 通过并已纳入 CI 质量门。
- [x] 浮层定位 / 键盘上下选择 / Escape / 外点关闭由 bits-ui 接管，不再有手搓 `updatePosition` / `handleDocumentPointer`。——（a）结构证据：4 处复用点与 ui/select 封装内零 `updatePosition`/`handleDocumentPointer` 残留（全仓 grep 为零）；（b）行为证据：`shadcn-interaction.spec.ts: SelectMenu：键盘导航、Escape 与外点关闭由 bits-ui 接管`——ArrowDown 打开+高亮、Enter 选中、Escape 关闭、外点关闭逐项实测。
- [x] `SelectMenu.svelte` 已删除，全仓无残留引用。——（a）证据：`web/src/lib/components/SelectMenu.svelte` 不存在；全仓仅存的 `SelectMenu` 引用均指向 `$lib/components/ui/select/index.js` 封装层（复用点 import 与 index.ts 桶导出本身）。
- [x] `pnpm --filter @surreal-ck/web run typecheck` 通过。——（a）证据：CI 质量门 `pnpm typecheck` 步骤全绿（每次 main/PR 运行）。
- [x] `pnpm --filter @surreal-ck/web run test` 通过。——（a）证据：CI 质量门 `pnpm test` 步骤全绿，覆盖 web 包单测。

## Blocked by

None - can start immediately
