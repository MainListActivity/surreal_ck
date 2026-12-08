# 07 — 暂停恢复、缓存和追问重新鉴权

**What to build:** 成员可以暂停研究、选择候选后继续，或对历史结果追问；系统在继续使用任何平台证据前重新确认当前权限，并说明授权变化。

**Blocked by:** [06 — AI 使用平台内容与私有资料生成可核验回答](06-authorized-ai-research.md)

**Status:** done

**ID:** SCK-LCA-07
**确认时序号:** 8
**Repository:** surreal_ck
**Parent:** [本簇实施规格](../PRD.md)

## Acceptance criteria

- [x] 每次 resume 和新的研究执行窗口重建调用者两条会话，重新校验成员关系、工作区、当前权益和许可；暂停不延长旧 lease。——（a）证据：`server/src/research/window.ts`/`server/src/research/resume-window.ts` 每次 resume/新执行窗口重建调用者 workspace 与 content 两条会话并重读权益；`server/src/research/resume-window.integration.test.ts` 覆盖 owner/workspace/disabled 边界与重启窗口；实现 SHA `5a46dc10`、`76aba0c3`。
- [x] 浏览器回传的候选引用只用于选择，不能作为授权证明；伪造、跨 run、跨工作区、已撤回或已过期候选均重新读取并拒绝越权。——（a）证据：`server/src/research/resume-window.ts` 只把浏览器候选当选择输入，恢复前按当前内容会话重读；`server/src/research/resume-window.integration.test.ts` 覆盖跨 owner/workspace、disabled、伪造/过期候选拒绝；SHA `5a46dc10`。
- [x] 授权变化返回结构化 authorization_changed，页面给出重新检索或继续当前合法材料的动作，不静默使用旧全文完成回答。——（a）证据：`server/src/routes/ai-chat.ts`/`web/src/lib/ai-drawer.ts` 将授权变化映射为结构化 `authorization_changed` 和「重新检索/继续当前合法材料」动作；`web/src/lib/ai-drawer.test.ts`、`server/src/ai/assemble-mastra.test.ts` 覆盖路由行为；SHA `76aba0c3`。
- [x] 缓存按工作区、权益修订、集合发布摘要、查询和检索版本隔离；命中后仍经数据库权限重读证据。若该入口没有缓存，则保持无缓存并验收等价拒绝行为。——（a）证据：`server/src/research/corpus-retrieval.integration.test.ts` 注释并断言每次研究新建 RECORD 租约会话、不缓存检索结果或复用旧证据；无缓存入口保持无缓存等价拒绝行为；SHA `5a46dc10`。
- [x] 历史追问、扩写和重新验证构建当前可授权的证据上下文；可见历史报告或引用快照不能自动作为已失权平台材料再次进入模型。——（a）证据：`server/src/research/window.ts`/`server/src/research/corpus-retrieval.ts` 对追问、扩写和重新验证重建当前可授权证据上下文；`server/src/research/corpus-retrieval.integration.test.ts` 在真实引擎上按 gate 强制授权，失权材料不得再入模型；SHA `5a46dc10`。
- [x] workflow 持久化仅保留查询计划、coverage、选择与允许存储的引用元数据；会话和平台全文不序列化，跨进程恢复后也满足该约束。——（a）证据：`server/ai/mastra/storage/surreal-workflows-storage.ts` 的 `researchSnapshot` 在写入、按 run 读取和列表恢复三处统一过滤，只保留计划/coverage/选择/允许引用元数据；`server/src/ai/assemble-mastra.test.ts` 覆盖恢复不序列化会话与平台全文；SHA `5a46dc10`。
- [x] 额度幂等键区分同一次恢复重试与新的收费动作，不重复扣款；旧预留是否可继续依其执行窗口判断，不用额度窗口延长内容授权。——（a）证据：`server/src/ai-allowance/service.ts` 的 `resume` 重读当前权益、有效预留复用、过期窗口用原预留身份派生新幂等键且已结算不扣款；`server/src/ai-allowance/service.test.ts` 的 LCA07 用例逐项覆盖；SHA `5a46dc10`。
- [x] 验收暂停期间降级、到期、移除成员、切换工作区、许可撤回、缓存串用、重启恢复与并发 resume，并检查模型输入中不含被撤销的证据。——（a）证据：`server/src/research/resume-window.integration.test.ts` 覆盖降级/禁用、并发 fence、重启恢复；`server/src/research/corpus-retrieval.integration.test.ts` 与 `server/src/ai/assemble-mastra.test.ts` 覆盖撤回证据不进入模型输入、缓存不串用和恢复路径拒绝；issue Comments 记录相关测试 71 pass；SHA `5a46dc10`、`76aba0c3`。

## 范围与交接

这是完整研究交互的权限闭环。历史成果展示规则由 09 扩展，二者不以隐藏整份报告代替重新授权。

遵守本簇已确认的产品规则、授权边界与发布门槛。完成时在 Comments 记录实现范围、验证命令与结果、未解决限制和下游交接；只更新本票完成状态，不自动关闭或修改产品设计父票。

## Comments

- 2026-09-24：用户确认拆分后发布；当前为实施规格，尚未执行实现与验收。
- 2026-10-01：实现完成（分支 `task/40f047f5`）。范围：恢复/候选/追问三条入口在继续使用平台证据前重建内容窗口并重读当前候选，授权变化返回结构化 `authorization_changed` 并在页面提供「重新检索 / 继续当前合法材料」动作；workflow 快照持久化只保留元数据（`researchSnapshot` 三处加载路径统一过滤，含跨进程恢复）；新增迁移 `040-research-resume-window.surql`（只新增 `resume_fence`/`resume_until` 两个 option 字段）做持久化并发 fence，进程重启后旧 fence 失效，迁移未应用时拒绝恢复；额度幂等键区分恢复重试与新收费动作。验证：相关测试 71 pass（另 7 项环境门控跳过）、全仓 typecheck 0 错、oxlint 0 错；全仓测试中的 15 个 server 失败与 8 个 web 失败已在 origin/main（37be56f）基线逐项复现，属本地 fork 二进制引擎行为（access method 报错），非本分支引入。未解决限制：本地引擎导致的既有集成测试失败不在本票处理；历史成果展示细化由 09 扩展。

