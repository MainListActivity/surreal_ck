Status: done
Label: done

# SHADCN-03 — RecordPicker 外壳迁移（→ bits-ui Combobox）

## Parent

`.scratch/shadcn-migration/PRD.md`

## What to build

把 `components/RecordPicker.svelte`（527 行，手搓浮层定位 10 处、键盘 4 处、aria 10 处）的**交互外壳**迁到 shadcn-svelte 封装，底层用 bits-ui **Combobox**（输入框 + 浮层候选 + 键盘选择，正对引用选择器形态，比手拼 Popover+Command 更对口）。

走封装路线：`pnpm dlx shadcn-svelte@latest add command`（及 Combobox 所需依赖），官方默认样式（视觉对齐留 SHADCN-04）。

**只换外壳，业务内核原样保留**：
- 接管给 bits-ui 的：浮层定位、键盘上下/回车选择、Escape、外点关闭、aria。
- **保留不动**：reference-cache（resolveReferences）、按表分组搜索候选、displayKey 回退、RecordId 边界处理（`web/src/lib/record-id.ts`，见 [[record-id-boundary-rule]]）。

被 3 处引用：`features/editor/components/RecordForm.svelte`、`features/editor/views/GridView.svelte`、`lib/reference-cache.svelte.ts`。

最核心交互、回归面最大——与 01/02 隔离，单独验证单独合。

## Acceptance criteria

- [ ] RecordPicker 浮层 / 键盘 / 外点 / aria 由 bits-ui Combobox 接管，删除对应手搓逻辑。——**与票面有偏差，如实不勾**：bits-ui 接管浮层/键盘/外点/aria 的目标已达成且手搓逻辑已删除（527→435 行，组件内零 `updatePosition`/`handleDocumentPointer`/手算 aria），行为证据见 `web/e2e/shadcn-interaction.spec.ts` RecordPicker 用例；但实现采用的是 `ui/popover` + `ui/command` 组合，**不是票面明确指定的 bits-ui Combobox**——票面原文评价过该组合（「比手拼 Popover+Command 更对口」）并选择了 Combobox。接管目标与票面原意的差距在于 Combobox 的输入框-列表一体语义与 aria 角色。需要产品负责人裁决：接受 Popover+Command 组合为终态（本框按操作义勾），或按票面迁 Combobox。
- [x] reference-cache、按表搜索、displayKey 回退、RecordId 边界逻辑保持不变。——（a）证据：`web/src/lib/reference-cache.ts`/`reference-cache.svelte.ts`/`record-id.ts` 未因外壳迁移改动（搜索仍走 `searchReferenceCandidates` 服务端过滤，Command 关内置过滤 `shouldFilter=false`，选中写回 RecordId 字符串）；迁移记账与组件头注释一致声明内核保留；harness 测试用内存假连接只 mock 传输层，reference-cache 真实 SQL 组装与裁剪逻辑原样运行并通过。
- [x] `reference-cache.test.ts` 等现有覆盖业务内核的测试不改而仍通过。——（a）证据：`web/src/lib/reference-cache.test.ts` 存在于 main 且随 CI 质量门 `pnpm test` 通过；本次收尾未改动该文件。
- [x] 3 处引用点行为等价（搜索、选中、显示已选、清除）。——**（c）修复后补测试**：审计发现真实缺陷——`RecordPicker` 的 `$effect` 在 `untrack` 内读取 `selected/displayKey` 导致 effect 仅挂载时执行一次，新选中引用永不进入 reference-cache，已选徽章停留裸 RecordId 而非 displayKey 名称；已修复（untrack 外读取，SHADCN-03 收口提交）并补浏览器证据 `shadcn-interaction.spec.ts: RecordPicker：搜索、选中、显示已选行为等价`——空查询列候选、输入「银行」服务端过滤只剩乙银行、选中写回 `creditor:c2` 且徽章显示「乙银行」（验证修复）、移除徽章写回 null，本地 6/6 通过并已纳入 CI 质量门。三处引用点（RecordForm/GridView/reference-cache 链路）共用同一组件，行为证据由组件级 harness 覆盖。
- [x] `pnpm --filter @surreal-ck/web run typecheck` 通过。——（a）证据：CI 质量门 typecheck 步骤全绿。
- [x] `pnpm --filter @surreal-ck/web run test` 通过。——（a）证据：CI 质量门 test 步骤全绿。

## Blocked by

- `.scratch/shadcn-migration/issues/01-select-shadcn.md`（验证封装路线后套路复制；与 SHADCN-02 可并行）
