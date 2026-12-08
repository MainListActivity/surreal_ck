Status: done
Label: done

# 02 — 幂等虚拟员工生命周期与会话注册

**What to build:** 工作区管理员可以幂等地创建、暂停、恢复和退休虚拟员工；运行时会随生命周期变化注册或关闭该员工的 employee session。员工身份写入使用管理员会话，root 只处理 workspace 索引和员工凭证。

**Blocked by:** 01 — 共享执行上下文 seam，保持 Router 零回归。

**Status:** done

- [x] 创建请求携带稳定幂等键；请求超时后重试返回同一员工，不产生第二条员工或凭证记录。——（a）证据：`server/ai/office/employee-lifecycle.test.ts`：`create 注册会话、凭证落库，重试返回同一员工不产生第二条`、`并发创建同一 requestKey 收敛到一个员工一条凭证`。
- [x] 目标 workspace 必须与调用者 token 的 database/access scope 一致；participant 或其它 workspace token 被拒绝。——（a）证据：`server/src/routes/employees.test.ts`：`participant token / 其它 workspace token / 缺 db claim → 403 且不进 lifecycle`、`participant token 对员工状态操作同样 403`。
- [x] 所有路由 RecordId 在数据库边界转换为 RecordId 类型，不把裸字符串作为 record 字段传入。——（a）证据：`server/ai/office/employee-lifecycle.ts` 第 16 行契约注释 + 第 125–167 行 `employeeRecordId`/`StringRecordId` 边界包裹（credential/employee 字段全部 `new StringRecordId`）；真实库集成测试（`employee-trigger-runtime.integration.test.ts` 等）写入路径在真实引擎通过，裸字符串 record 会被引擎拒绝。
- [x] 员工记录成功而凭证写入失败时会补偿或留下可安全重试的失败状态，不出现看似 active 但无法 SIGNIN 的员工。——（a）证据：`employee-lifecycle.test.ts`：`凭证写入失败留下不可 SIGNIN 的中间态，重试安全完成`（user 先建 status 留空、凭证成功才置 active）。
- [x] 创建或恢复 active 员工后，运行时无需重启即可注册其 session；暂停或退休后不再接受新执行窗口并关闭现有连接。——（a）证据：`employee-lifecycle.test.ts`：`pause→resume→retire 合法链路驱动 runtime 会话开合`；`employee-runtime.test.ts`：`register 建立并登记会话；重复注册先关旧会话不留双连接`、`close 摘除会话`；`employee-trigger-runtime.test.ts`：`start 前与 stop 后都拒绝新投递`。
- [x] 退休会旋转凭证并记录短 token 的剩余有效窗口；不会把 secret、token 或 root 凭证返回给浏览器或写入日志。——（a）证据：`server/src/routes/employees.test.ts`：`retire 返回 credentialsExpireBy`、`admin token + 合法 requestKey → 200 与员工视图（不含 secret）`；`employee-runtime.test.ts`：`reconnecting/disconnected 事件计入 stats；stats 与日志不含 secret`。
- [x] 生命周期测试覆盖重复请求、并发请求、部分失败和所有合法/非法状态转换。——（a）证据：`employee-lifecycle.test.ts` 8 用例（重试/并发/凭证部分失败/未知岗位/未知 workspace/合法链路/`同态重放幂等，非法迁移拒绝`/对不存在员工与真人记录拒绝）+ `employees.test.ts` 路由层 8+ 用例，2026-12-08 本地全过。

## Comments

- 2026-09-30：实现虚拟员工生命周期（create/pause/resume/retire）与 employee session 运行时注册表。`POST /api/workspaces/:slug/employees` 携带 requestKey 幂等创建；`:key/pause|resume|retire` 驱动状态机。user 记录写入走调用者 admin 会话（token.db+ac=admin scope 校验，participant/跨 workspace 403），root 只读 _system workspace 索引与写 employee_credential（PERMISSIONS NONE）。user 先建 status 留空、凭证写成功才置 active，半途失败可安全重试；retire 旋转凭证并返回剩余 token 有效窗口（rotated_at + 会话 TTL）。runtime 在进程内登记/关闭员工连接并缓存 secret，启动 warmup 从 _system 回装。
- 验证：unit（lifecycle 8 + runtime 6）+ 路由 8 + 真实 SurrealDB 集成 2（自起 --allow-all + 本地 JWKS，admin JWT/participant RECORD/employee SIGNIN 三类会话）全过；server typecheck 通过。
- 2026-12-08 验收证据收口（Devin 审计）：7 框全部按（a）勾选，证据如上逐框标注；lifecycle/routes 测试本地复跑全过。
