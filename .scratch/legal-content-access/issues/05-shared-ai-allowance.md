# 05 — 工作区共享 AI 额度闭环

**What to build:** 同一工作区的成员使用现有 AI 动作时共享可解释的额度；执行前看到预计或最高消耗，成功后结算，失败或未交付结果时释放预留。

**Blocked by:** [02 — 工作区绑定产品套餐并展示内容权益](02-product-entitlement-assignment.md)

**Status:** done

**ID:** SCK-LCA-05
**确认时序号:** 6
**Repository:** surreal_ck
**Parent:** [本簇实施规格](../PRD.md)

## Acceptance criteria

- [x] 用现有一个可独立演示的 AI 动作贯穿版本化动作费率、套餐周期桶、原子预留、结算、释放和客户余额展示；不按成员分配额度，不向用户暴露 token 计价。——（a）证据：`server/src/ai-allowance/service.ts`+`shared/sql/workspace-template/035-ai-allowance.surql` 以版本化 ai_rate_card、plan_cycle 桶、原子 reserve/settle/release 贯穿 `research` 动作；`web/src/lib/ai-allowance.ts` 与 AiDrawer 展示工作区共享余额，无 token 计价；实现 SHA `e2f8ee46`。
- [x] 所有需计量的入口在调用模型或外部付费服务前经过统一门禁；尚未接入计量的收费路径保持不可用，不能用别的 Router 模式绕过。——（a）证据：`server/src/routes/ai-chat.ts` 在新 run/续跑调用模型前统一经 allowance.reserve；`server/src/ai-allowance/gate.test.ts` 覆盖额度不足/动作未授权不启动 run，`server/src/ai-allowance/service.ts` 对无 active 费率修订返回 `ai-action-unmetered`；SHA `e2f8ee46`、`a72744f9`。
- [x] 预留绑定工作区、actor、channel、动作、费率修订与幂等键；并发余额不为负，重试不重复扣款，结算不能超过执行前已披露的上限。——（a）证据：`server/src/ai-allowance/service.ts` reserve 绑定 workspace db、actor、channel、action、rate revision、bucket 与唯一幂等键；`server/src/ai-allowance/service.integration.test.ts` 覆盖并发 5 路仅 2 路成功且余额非负、同键重试不重复扣款、结算不得超过披露上限；SHA `e2f8ee46`。
- [x] 按最早到期及既定同到期优先规则消费独立桶；失败返还原桶，原桶已到期时只记冲销，不恢复已过期可用余额。——（a）证据：`server/src/ai-allowance/service.integration.test.ts` 覆盖最早到期优先、同到期套餐/补偿先于购买；失败 release 返还原桶，原桶到期仅写 `writeoff` 且不恢复可用余额；实现于 `server/src/ai-allowance/service.ts`，SHA `e2f8ee46`。
- [x] 预留有有限执行窗口及失联回收机制；取消、服务重启、部分交付和跨周期结算均有确定规则，产生可用部分成果时只按预先披露的档位结算。——（a）证据：`server/src/ai-allowance/service.ts` 以数据库时钟写 deadline、`sweepExpired` 失联回收，success/settle、failure/cancelled/release、部分结算释放未用持额、跨周期 writeoff 均有确定路径；`service.integration.test.ts` 覆盖失败、失联、到期与重复结算；SHA `e2f8ee46`。
- [x] 客户能看到可用、预留、暂停和已过期余额及消费记录，50%/80%/100% 提示不重复轰炸；余额耗尽拒绝新收费动作，仍可查看自己的资料与合法历史成果。——（a）证据：`web/src/lib/ai-allowance.ts`、`web/src/components/AiDrawer.svelte` 展示 available/reserved/suspended/expired、账本和 50/80/100 notice；`server/src/ai-allowance/service.integration.test.ts` 覆盖阈值唯一去重与余额耗尽 402/拒绝新收费动作，历史资料仍走 workspace 原权限；SHA `e2f8ee46`、`78efa004`。
- [x] 普通内容检索、阅读、引用打开以及不调用生成模型的产品操作不消耗 AI 额度；余额不能替代内容或功能授权。——（a）证据：AI 计量只接在 `server/src/routes/ai-chat.ts` 的生成式 run/resume；`web/src/lib/content-search.ts`、`web/src/lib/content-reader.ts` 和引用打开路径不调用 allowance.reserve，`server/src/ai-allowance/service.ts` 仍先检查产品 ai_actions，余额不替代内容/功能授权；SHA `e2f8ee46`。
- [x] 真实持久化测试覆盖并发扣款、幂等重试、模型失败、进程中断、桶到期、工作区隔离和未授权成员；费率与额度使用明确测试版本，不固化未经确认的生产数值。——（a）证据：`server/src/ai-allowance/service.integration.test.ts` 对真实 SurrealDB 覆盖并发扣款、幂等重试、模型失败、失联/进程中断 deadline、桶到期、双 workspace 隔离、成员只读和未授权动作；费率种子明确为 `test-rate-v1`，不是生产数值；SHA `e2f8ee46`。

## 范围与交接

本轮接通真人交互及共同账本。购买加量包的支付接入、机器通道预算产品化和正式价格实验不在此票。

遵守本簇已确认的产品规则、授权边界与发布门槛。完成时在 Comments 记录实现范围、验证命令与结果、未解决限制和下游交接；只更新本票完成状态，不自动关闭或修改产品设计父票。

## Comments

- 2026-09-24：用户确认拆分后发布；当前为实施规格，尚未执行实现与验收。

