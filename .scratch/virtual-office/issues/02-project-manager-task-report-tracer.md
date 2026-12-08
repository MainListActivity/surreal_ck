Status: done
Label: done

# 02 — 项目经理派单到报告 tracer

**What to build:** 实现第一个真正的虚拟办公室纵切：管理员已经保存目标和 primary contact 后，项目经理通过通用员工 runtime 被幂等开岗，创建一项有边界的初始任务，发布可见进度，并向 primary contact 交付持久报告。办公室 trigger adapter 负责把领域变化翻译为通用 trigger，不另建 dispatcher。

**Blocked by:** virtual-office/01 — 办公室领域与现有通知兼容闭环；virtual-employee-runtime/05 — 预算、循环、重试与全局背压。

**Status:** done

- [x] 同一 office bootstrap 请求重试时只得到一个项目经理 employee 和一个初始任务。——（a）证据：`server/ai/office/office-vertical.integration.test.ts`（真实引擎）：`goal → bootstrap → 初始任务 → 进度 → 报告；重试与重放零重复`——重试同一 bootstrap 收敛到一个员工、一个初始任务、一份报告。
- [x] 项目经理的所有 task/message/report 写入都使用自身 employee session，root 不参与业务写入。——（a）证据：同文件纵切断言：全部 `office_message` 行 `author == pmId`、初始任务 `assigner/assignee == pmId`、报告 `author == pmId`——root 不参与业务写（测试文件头注释与断言明示）；身份边界旁证：`identity-boundary.test.ts` + employee-runtime SIGNIN 路径。
- [x] 初始任务直接来源于持久 workspace goal，具备明确完成条件、合法 assignee、parent/depth 和稳定幂等键。——（a）证据：同文件：`office_task:pm_initial` 稳定幂等键、`parent` 为空、depth 合法；`office_meta 未就绪时 bootstrap 拒绝且不消耗触发键` 反证任务来源于已持久 goal（`office-goal-missing` 错误路径在 `直写补全 office_meta…` 用例中可见）。
- [x] 新任务、任务状态和定期 reconciliation 都通过 office trigger adapter 投递到通用 runtime；代码中不存在第二套会话池、预算器或运行循环。——（a）证据：`office-trigger-adapter.test.ts`：`notifyOfficeTask 把任务翻译成 office-task 触发（payloadRef + 稳定键）`、`reconcile：meta 就绪则回收窗口 + 补投 bootstrap`；纵切 `定期 reconciliation 补投未被通知的任务`、`直写补全 office_meta、恢复暂停员工后，普通 60s tick 即补投任务`；结构上 adapter 只 emit 到共享 `employee-trigger-runtime`（单一 runtime/预算/循环在 VER-03/05 验收），全仓库无第二个 trigger runtime 实现。
- [x] 一次健康执行产生至少一条可见进度和一份关联初始任务、发给 primary contact 的持久报告。——（a）证据：纵切主用例：`office_message` ≥1 条可见进度；`office_report` 恰好 1 份 `office_report:pm_report_office_task_pm_initial`，关联初始任务且收件人为 primary contact。
- [x] 重放相同 trigger、workflow step 或报告副作用不会产生重复用户可见任务或报告。——（a）证据：纵切主用例重放断言零重复；`employee-trigger-runtime.ver04.integration.test.ts`（真实引擎 + 真实 Mastra driver）：`effect 已提交、workflow 未完成时崩溃：restart 重放 step，用户可见副作用恰好一次`。
- [x] 项目经理尝试超过 delegation depth、指派给不存在/暂停员工或执行 DDL 时被领域或数据库边界拒绝，并形成可诊断结果。——（a）证据：纵切：`委派超深 / 暂停或不存在 assignee / DDL 尝试都被拒并留可诊断记录`（可见 office_message + 报告 blocked_by）。
- [x] 真实 SurrealDB 纵切测试从 goal 开始，以 primary contact 可读取报告结束；现有 Router 与债权风险员工测试保持通过。——（a）证据：纵切主用例即从 goal 到 primary contact 可读报告的完整链；Router/daily-claims-risk/dispatcher 测试 2026-12-08 本地全量复跑通过，真实引擎集成纳入 CI 质量门。

## Comments

- 2026-12-08 验收证据收口（Devin 审计）：8 框全部按（a）勾选，真实引擎纵切 6/6 复跑通过并纳入 CI 质量门。
