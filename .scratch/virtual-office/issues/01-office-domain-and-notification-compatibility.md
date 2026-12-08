Status: done
Label: done

# 01 — 办公室领域与现有通知兼容闭环

**What to build:** 以 workspace 模板增量建立最小办公室领域：元数据、任务、消息、报告和 DDL intent；扩展现有 `user_notification` 成为通用人类注意力通道，同时保证已上线的每日债权风险提醒和收件箱不变。提供项目经理、数据分析师两个默认岗位定义，并用真实三类会话证明权限边界。

**Blocked by:** None — can start immediately.

**Status:** done

- [x] 新旧 workspace 都能幂等获得项目经理和数据分析师岗位定义，不创建员工实例或凭证。——（a）证据：`server/src/db/office-domain.integration.test.ts`（真实引擎）：`新旧 workspace 幂等获得两个默认岗位，且不产生员工实例或凭证`——含旧库先 030 再升级 + 整链重放幂等断言。注：该用例因 schema 链增长（031 时代→94 脚本）超默认 5s 超时而腐朽，本次修复显式超时后 7/7 全过。
- [x] 管理员可写办公室目标和有效 primary contact；普通成员和虚拟员工不能篡改办公室所有权元数据。——（a）证据：同文件：`office_meta：管理员可写目标与合法 primary_contact，成员/员工只读`。
- [x] 员工可按权限创建任务、消息、报告、通知和 DDL intent，所有写入都由 `$auth` 归因且不出现手工 `from_*` 身份字段。——（a）证据：同文件：`员工按权限创建任务/消息/报告/通知/DDL intent，全部由 $auth 归因`。
- [x] task 的 assigner、assignee、parent、depth 与创建元数据，message/report 的 author 与 task 关联，以及 notification 的 sender/recipient/payload 在创建后不可被改写。——（a）证据：同文件：`创建元数据与 payload 不可改写，状态迁移受 EVENT 守卫`。
- [x] task、notification 和 DDL intent 的状态迁移受 schema 权限和状态约束保护；客户端查询不添加冗余 auth WHERE 条件。——（a）证据：状态迁移半句同上 EVENT 守卫用例 + `结构化 answer 与 resolution 同属终态：收件人首答幂等，改口被守卫回滚`；冗余查询半句：静态扫描 `web/src/lib/office*.ts` 零 `$auth`/auth WHERE 过滤（2026-12-08 复扫），行/字段权限统一定义在 schema PERMISSIONS（031/038/041/045 等增量），浏览器直连引擎强制。
- [x] 现有债权风险通知 fixture 可无损迁移，当前风险收件箱仍能显示、解决并保持原去重语义。——（a）证据：同文件：`存量债权通知 fixture 无损迁移，收件箱/解决/去重语义不变`。
- [x] admin、participant、employee 三类真实会话集成测试覆盖允许操作、越权拒绝、RecordId/日期类型和两个 workspace database 的天然隔离。——（a）证据：同文件全部 7 用例即三类真实 RECORD 会话（admin_test/participant_test/employee_test access 与生产同形）下的允许/越权矩阵；隔离：`两个 workspace database 天然隔离：同名会话互不可见`。

## Comments

- 2026-12-08 验收证据收口（Devin 审计）：7 框全部按（a）勾选，真实引擎集成测试 7/7 复跑通过并纳入 CI 质量门。
