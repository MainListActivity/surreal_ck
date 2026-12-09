Status: needs-info

# 06 · 历史已完成功能簇的生产验收证据补齐与工单对齐

**目标**：按 `EXECUTION_PATH.md` 记录的证据缺口，逐项补齐核心已实现模块在生产环境（`l.maplayer.top`）的独立 QA 实测证据，确保交付给种子律所前没有任何“代码合入但线上未验”的盲区。

## 范围

1. **破产债权垂直簇验收（`claims-vertical` 01/05/06）**：在 CI 归档 `CLAIMSE2E` 离线回归。独立在生产测试工作区实测模板建簿、Excel 别名导入校验、数据体检、AI 行分析提案确认写回与失败行重导，另行归档生产复验。
2. **外部协作者门户生产验收收口（`external-collaborator-portal` / PR `#278`）**：在已合并的历史验收记录上补测批量签发（CSV 防注入）、单人作废立即踢出会话、补正提交、结论发布与只读聚合看板（小分组合并 `<3` 规则）。
3. **虚拟员工与虚拟办公室生产抽检（`VER-06`、`VO-04`、`VO-06`）**：运行 `scripts/verify-employee-runtime.ts` 验证续约与重连，实测工作区 onboarding（`POST /api/workspaces/:slug/office/bootstrap`）与花名册/活动页展示。
4. **平台法律内容运营侧就绪核对**：核实 `legal-content-mcp` 生产运营 bootstrap 配置（OIDC subject 与内容 capability）及 `legal-content-acquisition` 当前真实授权内容覆盖范围，写明对种子律所可承诺与不可承诺边界。
5. **工单簿记一次性纠偏**：仅在取得真实测试或生产证据后，更新对应 `.scratch/` 工单的验收勾与状态头，并在 `TODOS.md` 标明最新核对基线。

## 非目标

- 不凭代码存在或历史旧记录直接勾选验收框；未实测通过项一律标为“失败并另建缺陷工单”或“明确未测及原因”。

## 独立验收标准

- [x] `claims-vertical` 离线整链通过公司 SurrealDB fork 内存回归，接入阻断性 CI 并归档 `CLAIMSE2E.json`。
- [ ] 〔P06.1〕`claims-vertical` 生产全链路（导入 → 体检 → AI 提案 → 人工确认写回）完成实测并归档脱敏证据（含生产 SHA、测试工作区清理回执）。
- [ ] 〔P06.2〕`external-collaborator-portal` 全模块生产验收完成，补测回执与 PR `#278` 的历史记录一并归档。
- [ ] 〔P06.3〕`VER-06`、`VO-04`、`VO-06` 产出真实运行/浏览器验收证据，明确区分已验证项与已知限制。
- [x] 输出一份《种子律所可承诺能力与已知边界清单》（含法律内容授权现状），供老板与 CS 团队对外沟通使用。（#450）

**依赖**：无（可与 `meeting-and-collaboration` 并行推进）。  
**验证方式**：独立 QA 生产实测（使用 `ck-test-kit` 专用测试主体，测完清理）+ 脱敏验收记录归档。

## 债权离线回归与剩余证据

- Quality gate 使用已固定版本及校验和的公司 fork 启动回环内存库，复用债权模板包与导入批次夹具。依次断言空簿两表、名册与申报各 2 行、首次体检 4 行和 1 条发现、人工确认仅写入采纳字段并拒绝重复确认、2 条失败回执按原行号重导，以及新会话读回的 2 条名册、5 条申报、8 条业务写入审计和复查零发现。
- 本地复跑可指定公司 fork 的发布二进制。CI 将成功或失败时生成的 `CLAIMSE2E.json` 放入同名制品，记录 Git 提交、fork/模板版本、UTC 起止时间和逐步状态与计数。失败文件另含中断阶段。

  ```sh
  env -i PATH="$PATH" HOME="$HOME" SURREAL_BINARY="$HOME/.surrealdb/surreal" \
    RUN_LOCAL_SURREALDB_CLAIMS_CHAIN_TESTS=1 CLAIMSE2E_RESULT="${TMPDIR:-/tmp}/CLAIMSE2E.json" \
    pnpm --filter @surreal-ck/web exec bun --no-env-file test ./src/lib/claims-chain-offline.integration.test.ts
  ```

- 离线夹具提供本地签发的调用者身份和确定性模型提案，确认走真实 API 及事务。P-06 仍需单独取得生产浏览器、OIDC、真实 AI 提案与写回的脱敏证据、生产 SHA 和测试工作区清理回执。外部门户、虚拟员工与虚拟办公室、法律内容授权的生产验收继续保留为待办。

## 2026-11-27 / 2026-11-28 UTC 核对记录

- 已归档[生产基线、PR #278 历史证据和对外口径](../../../docs/runbooks/pilot-production-acceptance.md)。
- 2026-11-28 UTC 已通过公司受控 QA 通道派发干净生产复验任务 `17785c49-637e-457e-bd28-a6ebda0a2274`（复用生产已登记测试账号，不调用 D1 建号）；QA 员工 `qa-claude-c4c68d` 已于 `03:49:05Z` 完成生产 `ops_login`（`sck-qa1`）并正在持续执行 `claims-vertical 01/05/06`、外部门户剩余项、`VO-04/VO-06/VER-06` 与法律内容边界实测，结案后补充完整脱敏证据与清理回执。

## Comments

- #278 的历史回执覆盖批量下载与即时作废、补正、催办及结论发布。#450 已提供 `docs/sales/seed-law-firm-capabilities.md`。剩余生产回执按 `docs/runbooks/pilot-production-acceptance.md` 归档，包含债权导入至人工写回的整链、P-04 门户复验与聚合看板、办公室 onboarding 与跨成员更新、员工续约与重连，以及测试数据清理。
- 待老板确认首期试点工作区及生产 QA 范围，并和法律内容负责人核定可商用语料、许可动作与运营授权。已有 QA 可先交回已实测的脱敏结果。Agent 可在隔离 fork 复跑破产模板、失败行重导、体检和人工确认写回，先补 `CLAIMSE2E` 的可复现记录。

## 本次逐框复核（main 基线 #591）

- **P06.1**：待 QA 登录态核验：先查任务 87a18bf8-643b-4b02-bc47-ffdaedb5a00d 的现有回执，核对部署 SHA、合成 Excel 导入/失败行重导、体检、真实 AI 提案、人工写回与清理。#573 明示 CLAIMSE2E 是隔离 fork，不是生产。
- **P06.2**：待 QA 登录态核验：沿用同一 QA 任务，比对 #278 的历史导出/作废/补正结果，补合成名册签发、CSV 公式处理、会话失效、补正、聚合小组保护、异议及清理回执。#475/#486 是看板实现和修复；缺 E06 的法律决定不得将全模块报过。
- **P06.3**：待 QA 登录态核验：归档运行观察的员工续约/重连/容量；两组测试工作区切换后核对路由及内容；再以第二位 QA 成员重入 onboarding 验证首位联系人与唯一触发。分别留版本、时间及清理证据；#255 区分代码完成与生产抽验。
