# 03 — 订阅成员打开一篇获授权的法律内容

**What to build:** 工作区内的获授权成员通过独立的内容读取会话，在真实页面打开一篇已发布法律内容；没有权限的成员无法通过直接连接数据库或伪造内容 ID 绕过限制。

**Blocked by:** [01 — 将内容维护迁到独立内容库](01-isolated-content-publishing.md)；[02 — 工作区绑定产品套餐并展示内容权益](02-product-entitlement-assignment.md)；[IDP-LCR-01 — 短期内容读取凭证](/Users/y/IdeaProjects/ma_hono/.scratch/content-reader-scope/issues/01-content-reader-token-exchange.md)

**Status:** done

**ID:** SCK-LCA-03
**确认时序号:** 4
**Repository:** surreal_ck
**Parent:** [本簇实施规格](../PRD.md)

## Acceptance criteria

- [x] Workspace Scope Module 校验调用者当前身份、有效成员关系、工作区和当前内容权益，再换取独立短期内容凭证；不替换浏览器现有工作区 token，也不接受模型或客户指定授权 revision。——（a）证据：`server/src/content/reader-handler.ts` 按成员索引、workspace user、当前产品权益快照和 IdP content_reader 换票链路执行；`server/src/content/reader-handler.test.ts` 覆盖非成员、移除成员、自票、过期 subject 与错误 revision，`web/src/lib/content-reader.test.ts` 覆盖独立第二连接且不换浏览器 workspace token；main 合并提交 `a31900e4` / PR #30。
- [x] 权益以可重试、可核验方式投影到内容数据库；只有完整匹配的 revision/digest 才开放读取。来源动作、发布状态与工作区授权取交集，未知事实或投影异常拒绝扩大访问。——（a）证据：`server/src/content/reader-projection.ts`/`reader-projection.integration.test.ts` 以受限同步会话写入并按 revision/digest/许可/发布状态门禁；`server/src/content/projection-verify.integration.test.ts` 在公司 fork 核验许可矩阵与投影新鲜度；main 合并提交 `a31900e4` / PR #30。
- [x] content_reader 为 RECORD 身份；授权由 schema 中的表/字段权限强制，业务查询只带用户过滤条件。工作区管理员携带的 system role 不赋予内容库 DDL/DML。——（a）证据：`shared/sql/platform-content/006-content-reader.surql` 将 content_reader 定义为 RECORD/JWT 读者并在表、字段 PERMISSIONS 中强制授权；`.scratch/sck-lca-03-e2e/db-matrix.ts` 实测 DDL/DML、直写投影和门禁拒绝，工作区 admin token 不能进入内容库；main 合并提交 `a31900e4` / PR #30。
- [x] 提供可从工作区内容入口访问的最小正文阅读页，显示内容版本、来源与授权状态；同工作区管理员和普通成员可共享商业内容范围，但各自身份均须有效。——（a）证据：`web/src/screens/ContentEntryScreen.svelte`、`web/src/screens/ContentReaderScreen.svelte` 提供工作区入口和正文页，显示精确版本、来源与授权状态；`web/src/lib/content-reader.test.ts` 覆盖管理员/成员各自独立授权、拒绝不留旧正文；main 合并提交 `a31900e4` / PR #30。
- [x] 分别验证 search、read、cite、AI 使用及 export 的许可边界；仅 metadata 权限不能读取正文、摘录、法条全文或隐藏字段，批量查询和直接 RecordId 访问同样受限。——（a）证据：`shared/sql/platform-content/006-content-reader.surql` 对正文、摘录、法条、隐藏字段分别按 read/cite/metadata/export/AI 动作收口；`docs/implementation/sck-lca-03-release-candidate.md` 记录五动作开发库矩阵，`.scratch/sck-lca-03-e2e/db-matrix.ts` 覆盖批量 SELECT、隐藏字段和直接写门禁；main 合并提交 `a31900e4` / PR #30。
- [x] 固定读取 lease、会话到期与撤权收敛上限并写入配置/运维契约；lease 不超过权益和许可有效期。已建立连接的新读取不能凭旧 token 无限延续授权，投影停止续期时在确定期限内关闭访问。——（a）证据：`docs/implementation/sck-lca-03-release-candidate.md`「时限」固定 900 秒 lease/token/session 上限和 min(主体、权益、许可) 规则；`server/src/content/reader-exchange.ts` 强制lease边界，`web/src/lib/content-reader.test.ts` 覆盖 overlong lease 拒绝；main 合并提交 `a31900e4` / PR #30。
- [x] 授权投影只能由受限控制面同步能力写入；客户不能自授权限。root 不进入客户查询，不能用 root 读取后在应用层过滤，也不把任何会话或 secret 落入日志。——（a）证据：`shared/sql/platform-content/006-content-reader.surql` 只允许 content_projection_sync 写投影/门禁、content_reader 无写权；`server/src/content/reader-projection.integration.test.ts` 用真实会话核验，`docs/implementation/sck-lca-03-release-candidate.md` 记录 root 不进入客户查询且日志不得含 token/正文；main 合并提交 `a31900e4` / PR #30。
- [x] 真实数据库和浏览器验收覆盖两个工作区、两个成员角色、非成员、移除成员、错误 revision、过期 token、投影中断、许可过期、内容撤回以及内容库 DDL/DML 拒绝。——（a）证据：`docs/implementation/sck-lca-03-release-candidate.md`「隔离联调」记录真实浏览器+真实 SurrealDB 合成矩阵；`.scratch/sck-lca-03-e2e/boot-e2e.ts` 覆盖两个工作区和管理员/普通成员浏览器路径，`.scratch/sck-lca-03-e2e/db-matrix.ts` 覆盖非成员、移除成员、错误 revision、过期 token、投影中断、许可过期、撤回及 DDL/DML 拒绝；main 合并提交 `a31900e4` / PR #30。

## 范围与交接

本票以已知内容指针完成最小读取闭环，检索入口由 04 扩展。跨仓凭证格式和到期约束以 IDP-LCR-01 为前置。

遵守本簇已确认的产品规则、授权边界与发布门槛。完成时在 Comments 记录实现范围、验证命令与结果、未解决限制和下游交接；只更新本票完成状态，不自动关闭或修改产品设计父票。

## Comments

- 2026-09-24：用户确认拆分后发布；当前为实施规格，尚未执行实现与验收。
- 2026-09-29：已由先前交付完成独立内容会话、投影权限与阅读页，并合入主干；本次 LCA04 只同步此票状态，不更改其实现。
- 2026-12-08：按现行证据口径在 main `6621c092` 重审 8 条 AC，未发现仍未满足或需老板/QA 前置的框；定向复验 `server/src/content/reader-handler.test.ts` 7 pass、`web/src/lib/content-reader.test.ts` 4 pass、`server/src/content/reader-projection.integration.test.ts` 与 `server/src/content/projection-verify.integration.test.ts` 各 1 pass。证据引用统一改引 main 合并提交 `a31900e4` / PR #30，不再引用 PR 分支提交。
