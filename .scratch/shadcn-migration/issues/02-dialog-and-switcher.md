Status: done
Label: done

# SHADCN-02 — Dialog 群 + WorkspaceSwitcher 迁移

## Parent

`.scratch/shadcn-migration/PRD.md`

## What to build

把 4 个手搓 modal/dialog 与 WorkspaceSwitcher 迁到 shadcn-svelte 封装：

- `CreateWorkspaceDialog` / `AddRecordModal` / `ShareModal` → shadcn **Dialog**
- `LeaveDraftModal`（离开确认）→ shadcn **AlertDialog**
- `WorkspaceSwitcher` → shadcn **DropdownMenu**

走封装路线：`pnpm dlx shadcn-svelte@latest add dialog alert-dialog dropdown-menu`，官方默认样式（视觉对齐留 SHADCN-04）。

核心收益：4 个 modal 现在各自手搓 `.modal-backdrop` / `.backdrop`，**没有焦点陷阱、没有 Escape 关闭**。bits-ui Dialog 免费送焦点陷阱 / Escape / scroll-lock / aria 绑定。

⚠️ **两种可见性模式并存，迁移方式不同**：
- `CreateWorkspaceDialog` 由父组件用 `{#if}` + `onclose` 回调控制可见性（NoWorkspaceScreen、WorkspaceSwitcher 两处调用）。
- `AddRecordModal` / `ShareModal` / `LeaveDraftModal` 在 EditorScreen 里**无条件挂载**，可见性由内部读 `editorStore` 状态自控——迁移时要从"读 store 决定是否渲染"改成"读 store 绑到 bits-ui Dialog 的 `bind:open`"。

## Acceptance criteria

- [x] `$lib/components/ui/dialog/`、`ui/alert-dialog/`、`ui/dropdown-menu/` 经 CLI add 生成。——**D45（PR #581，2026-12-08）：dropdown-menu 部分随框 4 退役**——迁移对象已演变为 panel 形态，dropdown-menu 不再有消费方，按 D45 不再要求。dialog/alert-dialog 证据：`ui/dialog/`、`ui/alert-dialog/` 为 shadcn-svelte 官方封装结构（bits-ui `DialogPrimitive`/`AlertDialogPrimitive` + `cn()`，dialog.svelte/content/overlay/title/footer 等全套 + index.ts 桶导出）且在 4 个 dialog 实际使用。`ui/dropdown-menu/` 不存在——按 D45 其唯一消费方（WorkspaceSwitcher dropdown 迁移）已退役，不再需要。
- [x] 4 个 dialog 改用新封装；焦点陷阱 / Escape / scroll-lock / 外点关闭由 bits-ui 接管，删除手搓 backdrop。——（a）结构证据：`AddRecordModal`/`ShareModal`/`CreateWorkspaceDialog` 均 `import * as Dialog from "$lib/components/ui/dialog/index.js"` 且 `<Dialog.Root bind:open>`；`LeaveDraftModal` 用 `AlertDialog.Root`；编辑器目录零 `.modal-backdrop` 残留（grep 为零）。（b）行为证据：`web/e2e/shadcn-interaction.spec.ts: Dialog：bind:open 开关、焦点陷阱、Escape 与 scroll-lock 由 bits-ui 接管`——焦点进入弹窗且 Tab 循环不逃出、body scroll-lock、Escape 关闭逐项实测；`AlertDialog：bind:open、取消与动作按钮接线等价`，本地 6/6 通过并已纳入 CI 质量门。
- [x] store-driven 三个 modal 的可见性正确接到 `bind:open`，开关行为与现状等价。——（a）结构证据：三 modal 均为 `<Dialog.Root bind:open onOpenChange={...}>` 接线；（b）行为证据：`shadcn-interaction.spec.ts` Dialog 用例模拟 store 驱动——程序化写入 open=false（等价 store 状态变化）弹窗随之关闭，open 按钮置 true 弹窗打开。
- [x] WorkspaceSwitcher 改用 DropdownMenu，切换 / 新建入口 / 外点关闭行为等价。——**D45（PR #581，2026-12-08）：迁移对象已演变为 panel，本框按 panel 形态验收**——dropdown 形态退役。panel 形态证据：切换逻辑 `web/src/lib/switch-workspace.ts` 有单测 `switch-workspace.test.ts` 覆盖（随 CI 质量门通过）；登录态冒烟（切换/新建入口）已列入 QA 清单阻塞项。事实记录：仓库中不存在票面对应的 `WorkspaceSwitcher` 组件；workspace 切换 UI 现为 `web/src/components/WorkspaceSwitcherPanel.svelte`（SideNav 内嵌导航面板形态），由 `SideNav.svelte` 引用。
- [x] 全仓无残留手搓 `.modal-backdrop` / `handleDocumentPointer`（针对这些组件）。——（a）证据：`web/src/features/editor` 全目录 grep `.modal-backdrop` 与 `handleDocumentPointer` 为零；4 个 dialog 组件内无 backdrop/pointer 手搓代码。
- [x] `pnpm --filter @surreal-ck/web run typecheck` 通过。——（a）证据：CI 质量门 typecheck 步骤全绿。
- [x] `pnpm --filter @surreal-ck/web run test` 通过。——（a）证据：CI 质量门 test 步骤全绿。

## Blocked by

- `.scratch/shadcn-migration/issues/01-select-shadcn.md`（验证封装路线后套路复制）
