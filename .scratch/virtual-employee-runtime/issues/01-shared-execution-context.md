Status: done
Label: done

# 01 — 共享执行上下文 seam，保持 Router 零回归

**What to build:** 把 Mastra tool 取得 SurrealDB 会话的方式从 Router 专属运行时中抽离为共享执行上下文。现有 Router workflow 的行为、权限和流式结果保持不变，同时员工 workflow 可以通过同一 seam 注入自己的 employee session。

**Blocked by:** None — can start immediately.

**Status:** done

- [x] 所有现有 tool 只通过共享执行上下文取得本次 run 的 SurrealDB 会话。——（a）证据：`server/ai/mastra/execution-context.ts` 的 `getSurrealSession`/`tryGetSurrealSession` 是唯一取会话入口；新增静态守卫 `server/ai/mastra/identity-boundary.test.ts`（72 断言全过）逐一扫描全部 tool/workflow 源文件：`new Surreal(`、`.connect(`、`.signin(`、`.signup(`、字面 root 用户名均为零命中，证明不存在 seam 之外的会话来源。
- [x] 缺少会话时 tool 明确失败，且不存在 root、全局连接或其它身份兜底。——（a）证据：`execution-context.test.ts`：`缺少共享执行上下文时 tool 明确失败`、`仅携带 Router 运行时不构成会话来源——不存在身份兜底`；seam 错误文案本身声明「不存在 root/service 兜底」（identity-boundary 测试断言该声明在源文件内）。
- [x] 两个并发 Router run 注入不同会话时，查询和写入不会串台。——（a）证据：`execution-context.test.ts`：`两个并发 run 注入不同会话时查询不串台`。
- [x] 一个最小 employee run 能通过同一 seam 使用 employee session 调用只读测试 tool。——（a）证据：`execution-context.test.ts`：`最小 employee run 经同一 seam 使用 employee session 调用只读 tool`。
- [x] 现有 Router workflow、tool session、暂停/恢复和调用者归因测试全部保持通过。——（a）证据：2026-12-08 本地全量复跑 server 单测 142/142 通过（含 router-classifier/router-workflow 归一化与暂停恢复用例）；CI 质量门 server 测试全绿（每次 PR 强制）。

## Comments

- 2026-12-08 验收证据收口（Devin 审计）：5 框全部按（a）勾选。身份边界新增可复跑静态守卫 `identity-boundary.test.ts`，把「无 root/连接兜底」从约定变成回归测试。
