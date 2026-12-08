Status: done
Label: done

# AI-004 — 导航与资源搜索 Mastra tools

## Parent

`.scratch/agentic-ai-product/PRD.md`

## What to build

在 workspace agent 上注册 4 个导航/搜索类 Mastra tool，并在 AI 抽屉侧渲染对应的确认交互卡片。

**Tool 列表**（注册到 `src/main/ai/mastra/tools/`）：
- `navigate`：跳转到指定功能页面（HomeScreen、SettingsScreen 等），调用 `ai.executeAction` 中的路由跳转能力
- `searchWorkbook`：按名称或业务含义搜索工作簿，调用已有 `workbooks` 服务，返回候选列表
- `searchDashboard`：按名称搜索仪表盘，调用已有 `dashboards` 服务，返回候选列表
- `searchRecord`：在指定表中按关键字搜索记录（债权人/债权编号等），调用 `data-table-runtime` 服务

**意图结构（NavigationIntent）**：
```ts
type NavigationIntent =
  | { type: 'navigate'; route: string }
  | { type: 'open-workbook'; workbookId: string }
  | { type: 'open-dashboard'; dashboardId: string }
  | { type: 'open-record'; workbookId: string; sheetId: string; recordId: string }
  | { type: 'ambiguous'; candidates: { label: string; id: string }[] }
```

**Renderer 交互**：
- AI 返回 NavigationIntent 时，抽屉显示确认卡片（目标名称 + "跳转"按钮）
- `ambiguous` 时显示候选列表让用户选择
- 用户确认后调用 `ai.executeAction` 执行跳转；用户可忽略不跳转

## Acceptance criteria

- [ ] 用户输入"打开工作簿 XXX"，AI 返回含 workbookId 的导航意图，抽屉显示确认卡片——**已被 D46 取代（PR #590，2026-12-08）：确认卡片+自动跳转 UX 退役，现行「文本指引 + ambiguous 候选卡」为终态**。原事实记录保留：前半句已满足（`navigation-tools-session.test.ts`「唯一匹配时用 session SELECT workbook 并返回 open-workbook」）；后半句不成立——navigate/open-* 意图被显式排除在可 suspend 白名单之外（`agent-executor.ts` PG-1 §5.4-b：前端无确认入口，suspend 会渲染无按钮死卡），现行形态为 agent 文本指引而非确认卡片。
- [x] 用户输入"帮我找债权人张三"，AI 返回搜索结果候选列表——(a) 已满足：`searchRecordTool` 多匹配返回 `ambiguous` 候选（`navigation-tools.ts` 行为注释与 session 测试）；`ambiguous` 在可 suspend 白名单内，`AiDrawer.svelte` 渲染候选列表按钮（candidate-list，chooseCandidate resume）。生产登录态形态列入 QA 阻塞项。
- [x] 存在多条相似记录时，返回 `ambiguous` 意图而非直接跳转——(a) 已满足：`navigation-tools-session.test.ts`「多个匹配时返回 ambiguous 候选列表」；searchWorkbook/searchDashboard/searchRecord 三 tool 同型（唯一→open-*，多个→ambiguous，零→空 ambiguous）。
- [x] 资源不存在时，AI 返回友好提示而非报错——(a) 已满足：空候选时抽屉 dismiss 并以 `noMatch`/`noResources` 中文提示收尾（`ai-drawer.ts` suspend 空候选分支）；session 测试「session 抛 PERMISSIONS 拒绝时向上抛错（让 workflow 转 chitchat 兜底）」保证异常路径亦不裸报错。
- [ ] 用户确认后执行跳转；用户不操作确认卡片时主应用页面不发生变化——**已被 D46 取代（PR #590，2026-12-08）：同框 1，跳转确认 UX 退役**。原事实记录保留：前端不存在导航确认卡片与自动跳转路径（grep web 端零导航执行代码）；选择 ambiguous 候选后 run 以文本收尾，主应用页面始终不发生变化。事实：后半句（不操作不变更）恒成立，前半句（确认后跳转）无实现。
- [x] 所有 tool 调用已有服务层，不直接执行 SurrealQL——**字面义由 D46 改写（PR #590，2026-12-08）：按操作义验收——tool 只经调用者会话 + seam 身份边界，不直接执行 SurrealQL 的约束对象（pre-pivot 服务层）已随 pivot 消失**。操作义证据：票面所指 pre-pivot `src/main` Electron 服务层（workbooks/dashboards/data-table-runtime 服务）已随 web-only pivot（`docs/adr/web-only-pivot.md`）整体消失，现行架构无该服务层可言。现行有效约束为 AGENTS.md 身份边界：tool 只经调用者 seam 取会话、零自建连接零 root，证据 `server/ai/mastra/identity-boundary.test.ts` 72 断言（VER/VO 批次建立，每次 CI 复跑）+「RequestContext 缺少 session 时直接抛错」session 测试。
- [x] 导航意图解析测试：模糊/缺失资源返回 `ambiguous` 或空结果，不执行跳转——(a) 已满足：`navigation-tools-session.test.ts` 13 用例（2026-12-08 本地复跑全过）覆盖唯一/多个/空匹配与 session 边界；「不执行跳转」恒成立（现行架构无跳转执行路径，见框 5 事实记录）。

## Blocked by

- `.scratch/agentic-ai-product/issues/03-ai-chat-rpc-mastra-agent.md`

## Migration note (added during PRD revision)

本 issue 已 done，但其代码挂载点会在后续演进：
- 4 个 nav tool 文件本身（`src/main/ai/mastra/tools/navigation-tools.ts`）保持不动
- 其挂载点从 `workspaceAgent` 迁移到 `navigationAgent`：issue 03 临时建立 `navigation-agent.ts` 端到端跑通；issue 011 把 `workspaceAgent` 删除并把 4 个 nav tool 永久挂载在 `navigationAgent` 上
- 不需要回滚或重做本 issue，只是后续 issue 会修改 tool 的 agent 挂载位置
