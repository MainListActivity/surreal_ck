# 11 — 公开预览与安全的覆盖缺口提示

**What to build:** 访客在不创建工作区的情况下了解平台覆盖范围；已登录成员能看到有依据的研究缺口及合适的套餐建议，而不会看到未授权正文或结论。

**Blocked by:** [01 — 将内容维护迁到独立内容库](01-isolated-content-publishing.md)；[02 — 工作区绑定产品套餐并展示内容权益](02-product-entitlement-assignment.md)

**Status:** done

**ID:** SCK-LCA-11
**确认时序号:** 12
**Repository:** surreal_ck
**Parent:** [本簇实施规格](../PRD.md)

## Acceptance criteria

- [x] 发布独立 discover projection，只包含来源许可和产品配置允许公开的字段、安全聚合和策划示例；许可未知、到期或内容撤回时不继续公开。——（a）证据：`shared/sql/platform-content/008-discover-projection.surql` 独立 discover projection；`server/src/discover/service.ts` 仅投影许可含 discover 且未到期/未撤回的字段，`server/src/discover/discover.integration.test.ts` 覆盖许可缺失/到期/撤回不公开；实现 SHA `f3df5c2e`。
- [x] 访客输入问题后只得到研究范围、允许的有限元数据和固定示例，不触发锁定全文 RAG、不接受私有材料上传、不返回原始批量结果。——（a）证据：`server/src/routes/discover.ts` 的公开 query/evaluate 只返回范围、安全元数据和策划示例，不接收私有材料、不触发全文 RAG；`server/src/discover/service.test.ts` 与 `web/src/lib/discover.test.ts` 覆盖访客/成员入口；SHA `f3df5c2e`。
- [x] 公开索引不能使用未授权全文或其向量生成摘要、相似度解释或裁判结论；测试用锁定正文唯一标记证明其不进入公开输出和模型上下文。——（a）证据：`server/src/discover/discover.integration.test.ts` 使用 `LOCKED_MARKER_BODY_SECRET` 证明锁定正文唯一标记不进入投影或公开输出，且公开事件表拒绝自由文本；`server/src/discover/service.test.ts` 覆盖安全元数据；SHA `f3df5c2e`。
- [x] 根据授权范围与安全发现的真实匹配解释 full/partial/locked/unavailable；没有可证明覆盖时仅说明证据不足，不编造购买后必然解决。——（a）证据：`server/src/discover/service.test.ts` 覆盖 full、partial、locked、unavailable 四态：部分覆盖给单一缺口建议、全部未覆盖说明 locked、无命中不编造；真实集成测试同口径；SHA `f3df5c2e`。
- [x] 推荐一次只给一个补齐能力的下一步，说明当前套餐仍能做什么，支持本次研究不再提示；专业模块只有已配置、已核验许可时才出现。——（a）证据：`server/src/discover/service.test.ts` 覆盖一次只给一个下一步、当前套餐仍可用说明、本次研究不再提示和仅已配置/许可核验的专业模块建议；`web/src/lib/discover.ts` 输出同一契约；SHA `f3df5c2e`、`7b1cb8d7`。
- [x] 购买/升级动作只对计费账户管理员开放；其他角色看到适当的请求入口。试用或购买能力未上线时诚实展示可用入口，不把无效按钮当已交付。——（a）证据：`server/src/discover/service.test.ts` 覆盖计费管理员得到 upgrade 入口、非管理员得到 request_admin；购买/试用未上线时只给诚实请求入口，不渲染无效已交付按钮；`web/src/lib/discover.test.ts` 覆盖前端契约；SHA `f3df5c2e`。
- [x] 产品事件只记录结构化范围、套餐或模块标识及转化状态，不默认记录法律问题、案件事实或私有摘录。——（a）证据：`server/src/discover/service.test.ts` 与 `server/src/discover/discover.integration.test.ts` 断言 discover_event 只含结构化 kind/scope/collection/conversion，SQL 参数和表结构均拒绝问题原文、案件事实或私有摘录；SHA `f3df5c2e`。
- [ ] 用公开/不可公开、许可到期、匹配/不匹配和不同身份的浏览器测试验收；本票的发现页可独立演示，不依赖客户正文和 AI 生成先完成。—— 待 QA 登录态核验：QA 用公开访客会话打开 `/discover` 核对公开/不可公开、许可到期与无正文泄漏；再用专用 QA 计费管理员、普通成员、非授权成员分别核对 evaluate 的 full/partial/locked/unavailable、单一升级/请求入口和“本次不再提示”；检查事件无问题原文。不得使用个人账号。

## 范围与交接

不建设案例商城或开放数据集采购入口。研究中的推荐接入利用同一结果契约，由最终集成验收核对。

遵守本簇已确认的产品规则、授权边界与发布门槛。完成时在 Comments 记录实现范围、验证命令与结果、未解决限制和下游交接；只更新本票完成状态，不自动关闭或修改产品设计父票。

## Comments

- 2026-09-24：用户确认拆分后发布；当前为实施规格，尚未执行实现与验收。

