# 04 — 检索、阅读和收藏授权法律内容

**What to build:** 成员在法律内容页面按关键词与法律属性检索，打开获授权正文，定位法条或文书段落，并把引用卡片及自己的批注保存到工作区。

**Blocked by:** [03 — 订阅成员打开一篇获授权的法律内容](03-authorized-content-reader.md)

**Status:** done

**ID:** SCK-LCA-04
**确认时序号:** 5
**Repository:** surreal_ck
**Parent:** [本簇实施规格](../PRD.md)

## Acceptance criteria

- [x] 以法规和案例 fixture 打通关键词、类型、日期、法域/效力等已有合法字段过滤、分页、详情与定位；每个结果包含稳定身份、精确版本、来源和发布时间。——（a）证据：`server/src/content/search.integration.test.ts` 的 `authorized catalog filters before pagination and count` 用法规/案例 fixture 覆盖关键词、类型、日期、法域、分页、精确版本/来源/发布时间；阅读定位由 `web/src/lib/content-reader.test.ts` 覆盖；实现 SHA `50e79df6`，生产 503 修复 SHA `06a4c70c`。
- [x] 浏览器通过调用者内容会话直接读取；保留的服务端法律检索动作也必须使用同等调用者会话。任何路径不得转入运营检索权限或 root。——（a）证据：`web/src/lib/content-search.ts` 让浏览器用调用者 content token 直连内容库；`server/src/content/search-exchange.ts` 只为调用者换发同等会话，`server/src/content/search.integration.test.ts` 证明运营 projection 不可读、未授权主体不能认证；实现 SHA `50e79df6`。
- [x] 数据库在返回前强制授权，结果计数、聚合、分页游标和错误不能暴露授权外记录；内容存在但无权读取时不给出未许可元数据。——（a）证据：`shared/sql/platform-content/007-authorized-search.surql` 在 content_search_facet PERMISSIONS 内先过 `fn::content_reader_action`；`server/src/content/search.integration.test.ts` 覆盖授权外结果为空、计数只计 1、分页游标不泄漏且 `content_publication_projection` 对客户为空；SHA `50e79df6`。
- [x] 收藏、批注和引用卡片经调用者工作区会话保存，仅包含许可允许的最小引用信息；不复制平台全文为可编辑资料，保存所产生的用户记录遵守工作区配额。——（a）证据：`shared/sql/workspace-template/033-legal-reference.surql` 只保存精确版本指针、来源、locator 与本人 note，`web/src/lib/legal-reference.test.ts` 断言正文不落入工作区，`server/src/db/legal-reference.integration.test.ts` 覆盖 admin/member 归因、冒名和越权改删拒绝；工作区记录写入受原生配额统一约束，`server/src/release-acceptance/native-quota-cross-repo.integration.test.ts` 覆盖超限 CREATE 拒绝；SHA `50e79df6`。
- [x] 滚动集合的新合规发布自动出现在授权搜索中，收藏继续指向原精确版本；撤回内容退出新检索，原引用按可服务状态重新校验。——（a）证据：`server/src/content/search.integration.test.ts` 覆盖修订发布自动替换搜索 facet、旧版本继续按精确指针授权、withdrawn 后计数/检索退出；`web/src/lib/legal-reference.test.ts` 固定收藏指向原 content_version_id；SHA `50e79df6`。
- [x] 界面区分无结果、缺少授权、平台不可用和部分覆盖；普通检索、阅读、保存合法引用不扣 AI 额度，不把平台故障伪装成人工检索成功。——（a）证据：`web/src/lib/content-search.test.ts` 覆盖无结果、缺授权、平台不可用/empty 的状态区分和分页；检索/阅读路径只调用 content session 查询，不经过 `server/src/ai-allowance` 预留门禁，AI 计量仅接在 `server/src/routes/ai-chat.ts`；SHA `50e79df6`、`e2f8ee46`。
- [x] 浏览器与真实数据库测试覆盖允许/拒绝动作、越权 ID、分页和统计泄露、内容更新、保存失败及配额超限；用户自己的批注不能授予额外平台内容权限。——（a）证据：`server/src/content/search.integration.test.ts` 覆盖允许/拒绝、越权集合、分页与统计泄露、修订和撤回；`server/src/db/legal-reference.integration.test.ts` 覆盖保存归属和越权改删，`web/src/lib/legal-reference.test.ts` 覆盖保存失败输入与最小引用信息，批注只存在 workspace `legal_reference`、不产生内容库权限；`server/src/release-acceptance/native-quota-cross-repo.integration.test.ts` 覆盖原生配额超限 CREATE 拒绝；SHA `50e79df6`。

## 范围与交接

本票先交付关键词与结构化检索。HNSW 召回和法律排序优化由 12 交付。

遵守本簇已确认的产品规则、授权边界与发布门槛。完成时在 Comments 记录实现范围、验证命令与结果、未解决限制和下游交接；只更新本票完成状态，不自动关闭或修改产品设计父票。

## Comments

- 2026-09-24：用户确认拆分后发布；当前为实施规格，尚未执行实现与验收。
- 2026-09-29：实现短期调用者内容检索会话、内容库授权 facet 及既有发布回填、关键词和法律属性过滤、数据库权限内计数与游标分页、正文定位和工作区精确版本引用卡片。工作区仅保存指针、来源、定位与本人批注；撤回或修订后的搜索由当前发布状态及版本 gate 控制。
- 验证：`pnpm --filter @surreal-ck/server exec bun test src/content/search.integration.test.ts --preload ./test/setup-env.ts` 1 通过；`RUN_LOCAL_PLATFORM_CONTENT_TESTS=1 pnpm --filter @surreal-ck/server exec bun test src/content/store.integration.test.ts --preload ./test/setup-env.ts` 3 通过；web 定向测试 8 通过；两份 SurrealQL 经 `surreal validate` 通过。真实内容库测试覆盖拒绝越权 ID、计数与分页、修订、撤回；生产环境原生配额需在后续上线验收中实测（本地 SurrealDB 为标准 3.2.3）。
- 下游：需审核新平台内容 schema v7 与工作区模板 v32 的增量迁移；本票是实现交付，尚未生产部署。HNSW 召回和排序优化留给 LCA12。
