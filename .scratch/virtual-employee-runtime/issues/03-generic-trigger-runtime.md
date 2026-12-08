Status: done
Label: done

# 03 — 通用持久化触发接管每日债权风险员工

**What to build:** 建立不依赖办公室领域表的通用员工 runtime。现有每日债权风险调度改为 trigger adapter：定时观察只负责投递持久化触发，runtime 负责 employee SIGNIN、执行窗口、结果和关停，用户继续收到与当前相同的风险提醒。

**Blocked by:** 02 — 幂等虚拟员工生命周期与会话注册。

**Status:** done

- [x] trigger adapter 能以员工、原因、payload 引用、chain depth 和幂等键投递持久化触发。——（a）证据：`server/ai/office/employee-trigger-runtime.test.ts`：`enqueue：pending→leased（lease_expires_at/attempts/run_id）→running→completed`；`employee-trigger-runtime.ver05.test.ts`：`级联触发链深继承 parent+1；外部投递超 max 直接拒绝 + signal`、`级联投递不接受调用方给的链深`；`office-trigger-adapter.test.ts`：`notifyOfficeTask 把任务翻译成 office-task 触发（payloadRef + 稳定键）`。
- [x] 同一工作区同一天的债权风险触发重复投递时只产生一次用户可见检查结果。——（a）证据：`daily-claims-risk.test.ts`：`同一工作区同一天成功完成后不再重复检查`；`employee-trigger-runtime.test.ts`：`同一幂等键重复投递：完成后 coalesced，handler/driver 只跑一次`；真实库集成 `employee-trigger-runtime.integration.test.ts`：`持久化触发→员工会话执行→幂等收敛→跨 workspace 隔离→关停拒收`。
- [x] runtime 不查询或写入 office task、message、report、goal 等虚拟办公室领域数据。——（a）证据：静态扫描 `employee-trigger-runtime.ts` 全文零引用 office_task/office_message/office_report/office_goal/office_meta（2026-12-08 复扫确认）；runtime 只经小 interface 接收 trigger 与会话工厂，领域翻译全部在 `office-trigger-adapter.ts` 与 handler 侧。
- [x] 风险检查的所有业务写继续使用 employee session，root 仅用于允许的启动枚举和凭证维护。——（a）证据：身份边界专项——`identity-boundary.test.ts` 断言 employee-runtime 的 SIGNIN 路径用 employee secret 且无 root 字面量；集成测试 `claims-risk-dispatcher.integration.test.ts`（真实引擎）：`CV01/CV05 债权提醒门控`用真实 employee SIGNIN 会话投递执行；`src/db/daily-claims-risk.integration.test.ts`：`OIP-18 风险提醒 access contract——employee 可写且唯一索引去重，目标真人可读和解决提醒`；runtime 内 root 仅出现在 warmup 枚举 `_system` 与 `employee_credential` 回源（`employee-runtime.test.ts`：`warmup 遍历 active workspace 回装凭证缓存`/`openSession 回源 employee_credential 后 SIGNIN`）。
- [x] 两个 workspace 的风险员工由各自 database/session 执行，数据和身份归因严格隔离。——（a）证据：`employee-trigger-runtime.integration.test.ts` 主用例含跨 workspace 隔离断言（ws_trigger_a/ws_trigger_b 各自 database/session）；`office-domain.integration.test.ts`：`两个 workspace database 天然隔离：同名会话互不可见`。
- [x] 启动和停止通过小 Interface 完成；停止后不会再接收新 trigger，并会关闭已打开的员工会话。——（a）证据：`employee-trigger-runtime.test.ts`：`start 前与 stop 后都拒绝新投递；会话打开失败返回 failed 且不挂起`；`employee-trigger-runtime.ver06.test.ts`：`stop 先停收后排空：deadline 内完成的窗口不超时；enqueue 立即拒绝`、`stop 幂等`；`employee-runtime.test.ts`：`stop 后 register 拒绝`。
- [x] 现有每日风险提醒、通知收件箱和 dispatcher 行为测试保持通过。——（a）证据：2026-12-08 本地全量复跑 142/142 单测通过（含 daily-claims-risk 7 用例、claims-risk-dispatcher、reconcile-session-cadence）；真实引擎集成 `daily-claims-risk.integration.test.ts`/`claims-risk-dispatcher.integration.test.ts` 全过；本 PR 把这些集成测试纳入 CI 质量门防腐朽。

## Comments

- 2026-12-08 验收证据收口（Devin 审计）：7 框全部按（a）勾选。注：office/employee 集成测试此前不在 CI 质量门文件清单内，已随本次收口补入（防证据腐朽）；`office-domain` 首测因 schema 链增长超时属测试腐朽，已修显式超时后全过。
