Status: done
Label: done

# WP-D2-05 — Workspace 切换器（Workspace Scope Module）

## Parent

`.scratch/web-frontend-migration/PRD.md`

## What to build

```
web/src/components/WorkspaceSwitcher.svelte
web/src/lib/switch-workspace.ts          -- 调 /api/session/switch-workspace + 重新 signin
```

`workspace-store.ts` 已在 issue 03 实现；本 issue 补 workspace 列表加载与 `switchWorkspace(slug)`。

### 行为

1. 首页加载时调 `GET /api/session/workspaces`，渲染 dropdown。
2. 当前 workspace 由 token scope 中 `https://surrealdb.com/db` 与列表中的 `dbName` 匹配得出。
3. 选中 slug 后：
   a. 调 `POST /api/session/switch-workspace { workspaceSlug: slug }`。
   b. 后端更新 IdP token scope 后返回 `{ refreshRequired: true }`。
   c. 前端调用 `refresh()` silent refresh，拿到新 token。
   d. 调 `enterWorkspace(newToken)` → 新 db 连接建立，旧连接关闭。
   e. URL 更新到 `/w/<slug>`，UI 重渲染。
4. "新建 workspace"按钮 → 由 issue 05a 补齐下拉菜单入口，并启动 issue 06 流程。
5. workspace-store 暴露 `connectionState`，UI 在 connecting / open / closed 时分别渲染。

UI：顶栏右上角 dropdown，列 `/api/session/workspaces` 返回的 workspace + 当前选中高亮 + "新建 workspace"按钮（是否显示只由后端返回的 `canCreate` capability 决定）。

### 不再做

- ❌ 从 token 的 `available_workspaces` 读列表。
- ❌ 直接调用 IdP switch endpoint。
- ❌ 用 sessionStorage 自行决定默认 workspace；默认 workspace 由 IdP 登录 hook + Workspace Scope Module 决定。

## Acceptance criteria

- [x] 有 N workspace → 顶栏 dropdown 显示 N 条，当前 token scope 对应项高亮。 _（顶栏 dropdown 形态已被 D45 取代：退役下拉，改为 SideNav 内嵌 WorkspaceSwitcherPanel；列表逻辑证据 `web/src/lib/switch-workspace.test.ts`「返回列表，并标记 token 当前 db 对应项为 current」+ `switch-workspace-panel.test.ts` panel 控制器）_
- [x] 选中另一个 workspace → `/api/session/switch-workspace` 被调用，silent refresh 后 SurrealDB 重连到新 db。 _（`switch-workspace.test.ts`「成功路径：POST switch → storeAccessToken → enterWorkspace 新 db → URL 更新 /w/<slug>」）_
- [x] 用户尝试切到无权限 workspace → 后端 403，旧连接保持不变。 _（`switch-workspace.test.ts`「后端 403：不 storeAccessToken、不 enter，旧连接保持，结果含 forbidden」「未知 slug（不在列表）：直接返回 forbidden，不打后端」）_
- [x] OIDC token 临到期前 silent refresh 后，SurrealDB 重新 signin。 _已补：`App.svelte` refreshSession 检测 token 轮换后在线 `getSurreal().authenticate(token)`；`surreal-reconnect.ts` 重连快照改为可变 activeToken（proxy authenticate 更新），证据测试 `surreal-reconnect.test.ts`「authenticate 轮换 token 后，断线重拨使用新 token 而非初始 rawToken」。_
- [x] 切换 workspace 时旧 SurrealDB 连接被 close；新连接 LIVE 订阅与旧的不冲突。 _（issue 03 已勾选「先 close 旧再连新」；`web/src/lib/surreal.ts` `connectSurreal` `retire()` 先关旧连新；`surreal-reconnect.test.ts`「隐藏或切库时在途 LIVE 的迟到结果和事件不会触发补读」「隐藏和关闭能取消在途建连」）_
- [x] 有创建权限的用户看到"新建 workspace"按钮；无权限用户看不到。 _（`switch-workspace.test.ts`「canCreate 来自后端 listWorkspaces 响应，而非 token claim」；`WorkspaceSwitcherPanel.svelte` `{#if panel.canCreate}` 条件渲染入口；登录态冒烟归入 QA 批次）_

## Blocked by

- `.scratch/web-frontend-migration/issues/02-oidc-login-shell.md`
- `.scratch/web-frontend-migration/issues/03-surrealdb-direct-client.md`
- `.scratch/web-frontend-migration/issues/04-api-client.md`
- `.scratch/workspace-as-db/issues/03-workspace-scope-module.md`

## Notes

- 不用 router 库；URL 解析手写 `/^\/w\/([^/]+)/` 即可，MVP 路由极少。
- 列表数据是应用权威，不来自 IdP。
