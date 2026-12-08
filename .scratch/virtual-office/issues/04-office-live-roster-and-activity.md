Status: done
Label: done

# 04 — 办公室实时花名册与活动页

**What to build:** 建立一个 OfficeDataRuntime 深模块和可用办公室页面：一次性管理初始快照、缓冲 LIVE、RecordId 转换、重连、workspace 切换和清理；页面展示员工花名册、活动流、任务/报告钻取与现有通知收件箱，并通过基础设施生命周期动作暂停、恢复和退休员工。

**Blocked by:** virtual-office/02 — 项目经理派单到报告 tracer.

**Status:** done

- [x] 页面能从真实 workspace database 显示员工身份/岗位/生命周期、任务状态、消息、报告和通知摘要。——（b）证据：[`office-runtime.integration.test.ts`:`OfficeDataRuntime 从真实 workspace database 经浏览器连接读取办公室全貌`](../../../web/src/lib/office-runtime.integration.test.ts)；[`office-runtime.spec.ts`:`VO04 办公室 UI 展示花名册/状态并支持任务与报告钻取`](../../../web/e2e/office-runtime.spec.ts)
- [x] LIVE 在初始 snapshot 完成前到达时先缓冲后合并，不丢事件、不重复记录，也不以订阅建立时刻作为数据库真相。——（a）证据：[`office-runtime.test.ts`:`LIVE 事件在快照完成前到达：先缓冲后合并，不丢事件`](../../../web/src/lib/office-runtime.test.ts)；[`office-runtime.test.ts`:`重复 LIVE UPDATE / 重连重查不产生重复卡片`](../../../web/src/lib/office-runtime.test.ts)
- [x] workspace 切换和组件卸载会幂等关闭旧订阅；旧 database 的迟到事件无法污染新 workspace 状态。——（a）证据：[`office-runtime.test.ts`:`close 幂等且退订全部 LIVE；关闭后迟到事件被丢弃`](../../../web/src/lib/office-runtime.test.ts)；[`office-runtime.test.ts`:`快速 workspace 切换：旧 runtime 关闭后，旧 database 迟到事件不污染新 workspace`](../../../web/src/lib/office-runtime.test.ts)
- [x] 所有更新操作通过当前浏览器 SurrealDB 封装和正确 RecordId 类型完成，不调用新的 office CRUD 或 LIVE 代理 endpoint。——（c）证据：[`office-runtime.test.ts`:`office-request 解决走 CAS 终态并幂等唤醒，不用普通 updateRecord 绕过闭环`](../../../web/src/lib/office-runtime.test.ts)；[`office-runtime.integration.test.ts`:`OfficeDataRuntime 从真实 workspace database 经浏览器连接读取办公室全貌`](../../../web/src/lib/office-runtime.integration.test.ts)；实现边界注释见 [`office-runtime.ts`](../../../web/src/lib/office-runtime.ts)
- [x] 管理员可从花名册触发 pause、resume、retire；普通成员看不到误导性可用动作，绕过 UI 时仍由后端生命周期规则拒绝。——（b）证据：[`office-runtime.spec.ts`:`VO04 办公室 UI 明确覆盖加载、错误、空状态和连接恢复状态；普通成员无生命周期动作`](../../../web/e2e/office-runtime.spec.ts)；[`office-runtime.test.ts`:`lifecycleAction 调用注入客户端并乐观合并状态`](../../../web/src/lib/office-runtime.test.ts)；[`employees.test.ts`:`participant token 对员工状态操作同样 403`](../../../server/src/routes/employees.test.ts)
- [x] 活动流由任务、消息、报告和通知的持久时间线投影而成，排序稳定，重复 LIVE/reconnect 不产生重复卡片。——（a）证据：[`office-runtime.test.ts`:`活动流按时间倒序稳定排序，同刻按 id 决胜`](../../../web/src/lib/office-runtime.test.ts)；[`office-runtime.test.ts`:`重复 LIVE UPDATE / 重连重查不产生重复卡片`](../../../web/src/lib/office-runtime.test.ts)；[`office-runtime.test.ts`:`重连成功后自动重查，断口事件由重查补齐`](../../../web/src/lib/office-runtime.test.ts)
- [x] 报告和任务可钻取到关联上下文；错误、加载、空状态和连接恢复状态都有明确 UI。——（b）证据：[`office-runtime.spec.ts`:`VO04 办公室 UI 展示花名册/状态并支持任务与报告钻取`](../../../web/e2e/office-runtime.spec.ts)；[`office-runtime.spec.ts`:`VO04 办公室 UI 明确覆盖加载、错误、空状态和连接恢复状态；普通成员无生命周期动作`](../../../web/e2e/office-runtime.spec.ts)
- [x] 浏览器测试覆盖 snapshot/LIVE 竞态、断线重连、快速 workspace 切换、生命周期动作和资源清理。——（b）证据：[`office-runtime.spec.ts`:`VO04 浏览器覆盖 snapshot/LIVE 竞态、断线重连、快速 workspace 切换、生命周期动作与资源清理`](../../../web/e2e/office-runtime.spec.ts)；浏览器 harness 见 [`office-runtime-harness.ts`](../../../web/e2e/office-runtime-harness.ts)

