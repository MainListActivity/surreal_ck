Status: done
Label: done

# WP-D2-06 — 新建 workspace 流程（Workspace Scope Module）

## Parent

`.scratch/web-frontend-migration/PRD.md`

## What to build

```
web/src/lib/create-workspace.ts
web/src/components/CreateWorkspaceDialog.svelte
```

### 流程

1. 用户点"新建 workspace"按钮，填 `{ workspaceName, workspaceSlug }`。
2. 浏览器调 `POST /api/workspaces`。
3. 后端 root 创建 workspace database、应用模板、创建 owner user、写 `_system` 索引，并调用 IdP scope adapter 切到新 workspace。
4. 前端收到 `{ slug, dbName, refreshRequired: true }`。
5. 前端调用 `refresh()` silent refresh，拿到带新 `https://surrealdb.com/db` / `ac` claims 的 token。
6. 前端调用 `enterWorkspace(newToken)`，跳转 `/w/<slug>`。

### 失败处理

- `POST /api/workspaces` 返回 409：slug 已存在，表单内提示。
- 返回 `scope-update-failed`：workspace 已创建但 token scope 未切成功，UI 提供"重试进入"按钮，调用 issue 05 的 switch flow。
- 返回其它错误：保留输入，弹错误吐司。

### Acceptance criteria

- [x] 端到端：登录 admin → 点新建 → 输 name/slug → 完成后跳转新 workspace 看到空白工作簿。 _已被 D27/D33 取代：自助创建已按商业来源门禁关闭（`POST /api/workspaces` 一律 409 `workspace-commercial-source-required`，`server/src/routes/workspaces.ts`；前端对任何响应抛出「新工作区需要有效商业来源」）。创建改走显式 Pro 试用/运营授予流程。_
- [x] 创建过程中 SurrealDB 不可达 → 失败提示明确；后端日志能看到补偿结果。 _已被 D27/D33 取代：创建端点已关闭，补偿路径不再可达；残留分支逻辑仍有 `create-workspace.test.ts`「502 scope-update-failed」回归。_
- [x] slug 重复 → 409，不创建 db。 _已被 D27/D33 取代：端点对任何输入 409 且不调用 provisioning（更强不变量）；原 slug-conflict 分支逻辑有 `create-workspace.test.ts`「409 slug 冲突」回归。_
- [x] 创建成功后新 workspace 的 user 表内有自己一条（is_admin=true）。 _已被 D27/D33 取代：自助创建关闭；成员写入语义由 `members.test.ts` is_admin 读取路径覆盖，试用/授予流程的 provisioning 有独立测试。_
- [x] 浏览器没有 NS-admin token，也不执行 `DEFINE DATABASE`。 _已满足：（`grep` 验证 web/src 无 NS-admin / DEFINE DATABASE 残留（排除测试）零命中；建库 DDL 全部在后端 provisioning root 控制面）_

## Blocked by

- `.scratch/web-frontend-migration/issues/04-api-client.md`
- `.scratch/web-frontend-migration/issues/05-workspace-switcher.md`
- `.scratch/workspace-as-db/issues/06-workspace-create-lifecycle.md`

## Notes

- `loadTemplateScripts()` 由后端使用；前端不 bundle `.surql` 模板。
- 是否显示"新建 workspace"只由 `/api/session/workspaces` 返回的 `canCreate` capability 控制；真正安全闸门在 `POST /api/workspaces`，且同样以后端 Workspace Scope Module 的 `canCreate` 为权威。
