Status: done
Label: verified
Assignee: unassigned
ID: SCK-LCM-04
Repository: surreal_ck

# 建立独立 ops 应用并迁移已有配额运营台

Parent: [实施规格](../PRD.md)

## Dependencies

- [03-operator-auth](03-operator-auth.md)

## Scope

- 根目录 ops/ 独立 pnpm workspace、入口、登录、构建和部署配置；默认复用现有 Svelte/Vite 技术以减少迁移，允许经证据调整选型并记录。
- 迁移 QuotaOperationsScreen 与已有运营 API，领域服务继续复用 quota，不复制订阅规则。
- 补全工作区分页和状态筛选含 archived，不依赖本人 membership；客户数据表读取不在本票授权范围。
- 独立 IdP client、回调及无 workspace 登录；旧入口在新端验收后退役，保留明确迁移提示。

## Acceptance

- [x] 独立 build/typecheck 通过，客户 web 不导入 ops 组件，跨包依赖使用 workspace:*。——（c）证据：[`ops/package.json`](../../../ops/package.json)（独立 build/typecheck 与 `@surreal-ck/shared: workspace:*`）；[`quota-ui.test.ts`:`legacy operations route is a migration hint and customer web does not import the operations component`](../../../web/src/screens/quota-ui.test.ts)；迁移提示实现见 [`App.svelte`](../../../web/src/App.svelte)
- [x] 已有计划查看/操作结果等行为不退化，普通用户直访被后端拒绝。——（c）证据：[`quota-view.test.js`:`当前计划读 applied.plan_name，不再读 operator.applied_plan_name`](../../../ops/src/quota-view.test.js)；[`quota-view.test.js`:`时间线行按 occurred_at / label / state / error_code 展示，不再读不存在的字段`](../../../ops/src/quota-view.test.js)；[`quota-actions.test.js`:`subscription upsert/end 与 override 输入保持旧运营台形状`](../../../ops/src/quota-actions.test.js)；[`main.test.js`:`配额运营动作保留 preflight、确认提交、状态轮询与 capability 过滤`](../../../ops/src/main.test.js)；[`operator-auth.test.ts`:`ordinary customer or billing-admin JWT claims do not become control-plane access without operator capability`](../../../server/src/ops/operator-auth.test.ts)
- [x] 分页无漏项/重复并可查归档工作区，登录返回 ops 而非客户 workspace。——（c）证据：[`quota-ops-console.test.ts`:`archived workspace search uses stable keyset pages without duplicates or omissions`](../../../server/src/quota/quota-ops-console.test.ts)；[`quota-ops-console-search.integration.test.ts`:`运营工作区归档筛选与 keyset 翻页在真实控制面库成立`](../../../server/src/quota/quota-ops-console-search.integration.test.ts)；[`ops-quota.test.ts`:`workspace search passes archived filter and cursor, and rejects invalid values before reads`](../../../server/src/routes/ops-quota.test.ts)；[`main.test.js`:`工作区目录支持归档筛选与工作区 keyset 翻页`](../../../ops/src/main.test.js)；[`main.test.js`:`OIDC redirect 与登出回跳跟随 BASE_URL`](../../../ops/src/main.test.js)

## Handoff

- 实施前读取仓库 AGENTS.md 和相关技能；SurrealQL、Mastra 等按任务实际涉及加载。
- 完成后记录改动、验证命令与结果及剩余限制；依赖完成后将下游转为 open/ready-for-agent，不提前声明交付。
- 本票只授权自身实现范围，不隐含线上部署、真实来源商用发布或外部账号配置修改。

## Implementation evidence

- 新增独立 `ops/` pnpm workspace（Vite + 原生 JS + oidc-client-ts），客户 `web/` 不承载运营控制台。
- 运营端使用 Authorization Code + PKCE、独立 audience 和 `/api/ops/quota/search`、详情、时间线；UI 可查询全部有权限的工作区，并保留未来内容维护模块的独立边界。
- 验证：`pnpm install --lockfile-only` 后执行 `pnpm --filter @surreal-ck/ops build`；生产 OIDC client 与静态站点域名配置仍由发布任务完成。
- 限制：内容五工具页面与真实部署域名在 SCK-LCM-07/08/10 接入，本票不授予运营账号能力。
