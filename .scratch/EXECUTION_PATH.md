# .scratch issue execution path

Updated: 2026-12-09（四簇审计轮；事实基准 `origin/main` 含 PR #620 `e4cbe074`。上一轮：票据对账轮）

This file is the canonical scheduling order for the next agents.

2026-11-27 生产读回为 a06046e1。PR #278 仍开放，已核对部分历史验收记录。登录态复验与生产配额裁决见[生产验真记录](../docs/runbooks/pilot-production-acceptance.md)。

Current entry point: no code ticket is open for dispatch in the virtual employee runtime (VER-01..06), the virtual office (VO-01..06), or the platform legal content MCP (`legal-content-mcp` 01..10, including `07-mcp-oauth`). Their implementation is on `main`. Next work is evidence collection, ticket bookkeeping, and operations, listed under "Open items" and "Operations-only remainders".

A ticket header `Status: done` means the implementation was recorded as complete. It does not mean acceptance boxes are checked, and it does not mean production acceptance. Do not re-dispatch implementation for these tickets. Do not report a production result from a header alone.

## Non-negotiable constraints

- Do not revive Electrobun, sidecar windows, external WebView research windows, renderer/main RPC, service JWT, NS-admin, backend business CRUD proxies, or SurrealDB LIVE forwarding.
- Use `pnpm` only.
- Code lives in `server/`, `web/`, `shared/`, `ops/`, `marketing/`; there are no legacy folders left.
- Business data reads/writes default to browser direct SurrealDB. Allowed backend exceptions are the Workspace Scope Module, Mastra `/api/chat*`, resource save confirmation SSE, the employee/office runtime, the ops MCP and content endpoints, and root maintenance paths.
- Employees write office records with employee `$auth` and DML only; any DDL is executed by the issuing human's browser admin session.
- Mastra implementation work must load the `mastra` skill first.
- SurrealQL implementation work must load the `surrealql` skill first and follow the project SurrealDB rules. If the skill is unavailable, say so and verify against existing ADR/schema patterns before writing schema.
- Implementation work follows the `tdd` skill: one public-interface behavior test, then the minimum implementation, then the next behavior. Do not write broad horizontal test suites ahead of implementation.

## Gates and red lines (restored from origin/main 7263024b)

These are the gates and red lines from the `origin/main` version of this file, plus the claims-vertical highest constraint from its PRD. They still apply. Do not weaken them.

Phase 1, virtual employee runtime:

- Router workflow output, tool permissions, and stream events are unchanged after `VER-01` (ticket title: "保持 Router 零回归").
- Employee sessions are opened and closed by lifecycle transitions. Root is only used for the workspace index and employee credentials.
- The existing daily claims-risk reminder still reaches users, now through the generic trigger runtime.
- A crashed process re-establishes active, waiting, and suspended runs without duplicating business side effects.
- Limits emit a structured runtime signal instead of silently widening.

Phase 2, virtual office:

- The shipped daily claims-risk reminder and inbox keep working while `user_notification` generalizes.
- Employees write office records with employee `$auth` and DML only. Any DDL is executed by the issuing human's browser admin session.
- Office UI reads through browser direct SurrealDB LIVE, never backend LIVE forwarding.
- Budget and loop guards from `VER-05` prevent infinite task loops in a deterministic test.

Claims vertical (highest constraint, from `.scratch/claims-vertical/PRD.md`, "Further Notes"):

- Repository code, platform schema, and platform prompts must not contain legal domain vocabulary. All legal vocabulary stays in `workbook_template` rows. Legal content must be removable as a whole by not seeding the template package or by deleting its template rows. — NOTE: the literal reading of this constraint was retired by product decision D44 (`.scratch/product-decisions.md`, 2026-12-08). The operative constraint is now: template mechanism neutral; packs removable; no vertical content without seeding; non-template workbooks unaffected; and vertical judgment must not be hardcoded into generic table/query/formula paths in ways that change non-legal workspace behavior.

Evidence for these gates is the named tests in items 1–6 of each phase. No gate is verified as a whole in this file, and no production gate is verified.

## Current inventory

- Implementation recorded complete (ticket header `Status: done`, code on `main`): `virtual-employee-runtime` VER-01..06; `virtual-office` VO-01..06; `legal-content-mcp` 01..10 (07 included); `claims-vertical` 01..06 (issues already split from the PRD); `shadcn-migration` 01..04; `server-skeleton` WP-B-06; `native-resource-quota` 01..10.
- Decision and scope tickets recorded complete in their headers (not proof of an implemented program): `legal-data-product-wayfinder` 01..12. Tickets 01..11 are `## Question` decision tickets. Ticket 12 is a scope ticket that says the collection program is not implemented; its body still says `in_progress` (see the historical-text conflict below).
- `legal-content-acquisition` 01..04 is the implementation split of wayfinder 12. Acceptance closed 2026-12-08: all boxes resolved with evidence (see Parallel slices); cluster PRD header reconciled to done. Real-source licensing, continuous collection, and production source registration remain open as operations/boss matters — not engineering gaps.
- Open, evidence or operations only (no new code tickets): see "Open items".
- Ticket text is historical. Several tickets disagree with themselves: a header `Status: done` with a body status line `ready-for-agent` (VER-01, VER-03, VO-01 — fixed 2026-12-08), a header `Label: ready-for-agent` (claims-vertical 01, 02, 05 — fixed 2026-12-08; `legal-content-acquisition` 02..04), or unchecked acceptance boxes (counts in Open items, item 5). Wayfinder 12 also has a `Status: done` header but says its ticket remains `in_progress` in the body (line 125); this update does not resolve that conflict. Treat those as bookkeeping, not as new work. Reconcile them only in a separate change that is authorized to edit the tickets.
- `.scratch/` folders outside the clusters named in this file were not audited — except `one-click-delivery`, `lawyer-team-data-operations`, `marketing-multi-region`, `legal-content-access`, audited 2026-12-09 (see ticket bookkeeping item below).
- `TODOS.md` rewritten 2026-12-09 with owner authorization: stale 2026-09-18 content deleted, now a short pointer to this file plus a current-state summary aligned with it.

## Phase 1: Virtual employee runtime (complete in code)

Reference: `.scratch/virtual-employee-runtime/PRD.md` (header reconciled to done 2026-12-08).

1. `VER-01` shared execution context seam: done. `server/ai/office/employee-runtime.ts`, `employee-runtime.test.ts`. Acceptance closed 2026-12-08: 5/5 boxes checked with evidence; identity boundary enforced by `server/ai/mastra/identity-boundary.test.ts` static guard.
2. `VER-02` idempotent employee lifecycle and session registration: done. Implementation note dated 2026-09-30 in the ticket; `server/src/routes/employees.ts`, `server/src/db/employee-lifecycle.integration.test.ts`. Acceptance closed 2026-12-08: 7/7 boxes checked, each mapped to lifecycle/routes test cases.
3. `VER-03` generic durable trigger runtime (takes over the daily claims-risk employee): done. `server/ai/office/employee-trigger-runtime.ts`, `employee-trigger-runtime.integration.test.ts`, `server/src/db/daily-claims-risk.integration.test.ts`. Acceptance closed 2026-12-08: 7/7 boxes checked; the office/employee integration tests were missing from the CI quality gate file list and are now included.
4. `VER-04` durable execution windows and idempotent side effects: done. `employee-trigger-runtime.ver04.integration.test.ts`.
5. `VER-05` budget, loop, retry, and global backpressure: done. `employee-trigger-runtime.ver05.test.ts`, `employee-trigger-runtime.ver05.integration.test.ts`.
6. `VER-06` connection supervision, observability, capacity: done in code. Implementation record in the ticket; `employee-supervisor.ts`; `employee-trigger-runtime.ver06*.test.ts`; `GET /api/ops/employee-runtime/health`. The capacity figures come from a single-instance test over an in-memory fake session layer. They are not production capacity data.

Gate status:

- The Phase 1 gates in "Gates and red lines" are not verified as a whole here. Code-side evidence is the tests named in items 1–6 above.
- Production-side gates have no recorded run in the repo. The runbook `docs/runbooks/employee-runtime-observation.md` says a successful scripted run is not production acceptance (its "运行成功不等于生产验收" line). It also says VER-06 renewal, reconnect, capacity, and long-term operation are not accepted, and that QA still has to revalidate in production. The QA script is `scripts/verify-employee-runtime.ts`. No run record exists in the repo. Treat these as unverified until QA records a run.

## Phase 2: Virtual office (complete in code)

Reference: `.scratch/virtual-office/PRD.md` (header reconciled to done 2026-12-08). The office ADR `docs/adr/virtual-office.md` is on `main`. Its section 9 covers the VO-06 onboarding, and section 5.1 covers browser-confirmed DDL.

1. `VO-01` office domain tables and generalized `user_notification` channel: done. `shared/sql/workspace-template/031-office-domain.surql`, `044-notification-generic-purpose.surql`, `server/src/db/office-domain.integration.test.ts`. Acceptance closed 2026-12-08: 7/7 boxes checked (first test's timeout rot from schema chain growth fixed with explicit timeout).
2. `VO-02` project-manager dispatch-to-report tracer: done. `server/ai/office/project-manager.ts`, `office-vertical.integration.test.ts`. Acceptance closed 2026-12-08: 8/8 boxes checked against the real-engine vertical slice.
3. `VO-03` human request once-only resolution loop: done. Note dated 2026-10-01 (resume fix for `waiting_on`/`requestId`); `041-office-request-resolution.surql`, `office-request.integration.test.ts`.
4. `VO-04` office live roster and activity page: done; all eight acceptance boxes are checked with ticket-linked evidence. Code: `web/src/screens/OfficeScreen.svelte`, `web/src/lib/office-runtime.ts`, real-fork browser integration test, and Chromium office-runtime/UI acceptance tests.
5. `VO-05` analyst-proposed, browser-admin-confirmed DDL: done. `045-office-analyst-ddl.surql`, `server/ai/office/analyst-ddl.integration.test.ts`, `web/src/components/OfficeDdlCard.svelte`.
6. `VO-06` idempotent onboarding from workspace creation to first report: done; all acceptance boxes checked. `POST /api/workspaces/:slug/office/bootstrap` (`server/src/routes/office.ts`), `web/src/lib/office-onboarding.ts` and its test, `046-office-onboarding.surql`. No production onboarding run is recorded.

Gate status:

- The Phase 2 gates in "Gates and red lines" are not verified as a whole here. Code-side evidence is the tests named in items 1–6 above.
- The production claims-risk reminder, inbox, and an end-to-end office run have no recorded production evidence in the repo.

## Parallel slices

- `claims-vertical`: 2026-12-08 验收证据收口完成（Devin 审计）：01/05/06 共 17 框全部按证据勾选。其中 4 个「严格字面义零法律词汇」约束框经产品负责人 D44 裁决退役字面义后按操作义证据勾选，框后已注明；D44 保留守卫（垂直判断不得硬编码进通用表格/查询/公式路径）由 `server/ai/mastra/agents/generic-path-neutrality.test.ts` 独立证明。01/02/05 标头 `Label` 与 PRD 标头已统一为 done。CLAIMSE2E 已在真实公司 fork 重跑通过并新增 sample-instantiation 检查点；CI 质量门每次运行并归档制品。
  - 06 end-to-end acceptance: the ticket has a 2026-10-02 comment (`06-end-to-end-acceptance.md`, line 39). It says the closure re-test's only blocker was fixed by task `2ffbc97b`, and that the remaining acceptance criteria were completed by `CLAIMSE2E`. The code fix is traceable: branch `origin/task/2ffbc97b` has commit `74cad9d0d6406640835184462a65b147b6f73b34` (PR #132). PR #132's merge commit `69d91ab2` is an ancestor of `origin/main` at `7263024b` (GitHub compare `69d91ab2...7263024b`: behind 0, merge base `69d91ab2`). The same fix is on `main` at `web/src/lib/workbooks.ts:452–457`, with regression tests in `web/src/lib/workbooks.test.ts` and `web/src/lib/bankruptcy-claims-template-pack.integration.test.ts`. `CLAIMSE2E` has no run record in the repo; it appears in that comment and the PR #132 description. The six acceptance boxes are unchecked. The production deployment re-test, named as the final confirmation step, has no record. Status: code fix on `main`; closure acceptance unproven; production unknown. Do not treat it as production acceptance.
- `shadcn-migration` 01/02/03: 2026-12-08 验收证据收口（PR #580）。17/19 框按证据勾选：CLI 封装结构、复用点接线、零手搓残留为结构证据；行为等价证据为新增 `web/e2e/shadcn-interaction.spec.ts` playwright 浏览器 harness（6 用例：SelectMenu 占位/选中/禁用/空值、键盘/Escape/外点、Dialog 焦点陷阱/scroll-lock/bind:open、AlertDialog、RecordPicker 搜索/选中/显示已选/清除），已纳入 CI 质量门。审计发现并修复一个真实缺陷（(c)）：RecordPicker `$effect` 在 untrack 内读 selected 导致新选中引用不进 cache、徽章停留裸 RecordId，已修复并有回归证据。3 个规格偏差框经 D45（PR #581）裁决后全部勾选：02 框 4 退役改按 panel 形态验收，03 框 1 接受 Popover+Command 终态。SHADCN-04 done 不受影响。
- `WP-B-06`: done. Docker-runtime compose 证据缺口已于 2026-12-08 闭合（本收口 PR）：新增 `.github/workflows/compose-smoke.yml`——在 GitHub Docker 运行时上 `docker compose up -d --build`（server 镜像实时构建 + fork digest 固定镜像），轮询 `/health` 断言 `{"status":"ok","surrealdb":"up"}` 并打印原文，然后 `down -v`。fork 镜像 digest 取自 `.env.example` 记录的当前生产 receipt（唯一事实源）；解析不到即失败，**不回退 vanilla**（AGENTS.md 约束）。触发：main 每次推送 + 改动 Dockerfile/compose/工作流的 PR。CI env 缺口用非 secret 测试值补齐（`docker-compose.ci.yml` 覆盖文件，值为格式合法的确定性测试常量，启动路径不实际调用 OIDC/AI/IdP）。本地 Docker 29.10.0 预验同样通过；首个成功 run 48098025311（PR #582）。历史记录：2026-09-29 podman 证据与 quality-gate docker build 步骤不变。
- `legal-content-acquisition` (the implementation split of wayfinder 12): 2026-12-08 验收证据收口（PR #580）。01 的 4 框与 03 的 5 框全部按证据勾选：(a) 类证据为 `pilot-2026-10-01.md` 真实来源准入记录（fgk.chinatax.gov.cn / cicc.court.gov.cn，submit-only 许可、sha256 快照、发布权缺失如实记为未知并由 `ADAPTER_ALLOWED_ACTION="submit"` 机制阻断）、`adapter/incremental.test.ts` 41/41 今日复跑、`server/src/content/store.integration.test.ts` 快照固化与 `service.test.ts` 13/13。02/03/04 标头 Label 与簇 PRD 标头已统一为 done。**如实保留的开放事实**：真实来源发布/客户读取许可未获授权（老板事项）、持续采集未启动、生产环境来源注册未执行——这些是运营/外部授权事项而非工程缺口，跟踪于 Operations-only remainders。adapter 测试为合成页面+注入 fetcher 的采集器正确性证据，未冒充真实来源实测。Do not treat the cluster as production-ready from its header.
- `legal-content-mcp` 01..04: headers `done`; all 12 acceptance boxes are checked with ticket-linked evidence. During evidence closure two real defects were fixed: operator intents now re-verify current operator capability before asynchronous execution, and the legacy customer-web ops console route was retired to a migration hint while archived workspace keyset pagination was implemented.

## Operations-only remainders

Not implementation work; do not open code tickets for them.

- Native quota production rollout: code tickets SCK-NQ-01..10 are done. The rollout steps (maintenance window, ledger backfill, cohort promotion, 24h/48h observation windows, product cutover, 30-day delayed cleanup) are described in `docs/runbooks/native-quota-release-cutover.md` and `docs/runbooks/native-quota-legacy-migration.md`. Do not run them from this file. Their status is to be confirmed:
  - `TODOS.md` was rewritten 2026-12-09 as a short pointer to this file; the stale 2026-09-18 content was deleted (retrievable from git history).
  - Unmerged PR #59 (`task/477e239e`, OPEN, not on `main`) records a boss decision dated 2026-09-29 to freeze the three-phase production closure. Production stays as it is, and the data-plane topology must not change. Phase 1 (exact-digest fork takes over the data directory and format migration) conflicts with that, and phases 2 and 3 depend on it. PR #59 is a to-confirm record. It is not a confirmed company decision on `main`.
  - Current production state: unknown from the repo. The owner must confirm whether the PR #59 freeze is in force before any rollout step.
- `legal-content-mcp` 07: done. `10-codex-e2e.md` records a production run on 2026-09-11 against `https://l.maplayer.top/api/ops/mcp` (DCR, PKCE, scope, refresh, reconnect, and refresh/access revocation; `--fixture --publish --full-lifecycle`, `ok=true`, 0 failures). This update did not re-run it. The same record says the production operator bootstrap config (OIDC subject and content capability) was not yet written at that time. 2026-12-09 read-only verification: the bootstrap config IS written in production (see the Operations-only remainders entry below for evidence). Value-level correctness optionally confirmable by owner read-only SQL.
- `legal-data-product-wayfinder` 01..12: decision and scope tickets only. Tickets 01..11 are `## Question` decision tickets. Ticket 12 says the collection program is not implemented, the scheduled task is not enabled, and it is not verified whether specific sites can be continuously fetched (ticket line 121). Its implementation split is `legal-content-acquisition` (see Parallel slices). Real-source licensing, continuous collection, and production source registration are unverified — owner: boss/external authorization for licensing; ops for production registration and any future scheduling. Per ticket 12 and the 2026-12-08 closure: acceptance boxes depending on real-source authorization or scheduled collection were NOT fixture-faked; the engineering evidence is collector correctness on synthetic harnesses plus the real-source pilot record.

## Open items (evidence, not implementation)

1. VER-06 production QA revalidation (renewal, reconnect, capacity, long-term operation). Owner: QA with ops access. Per the runbook. No run is recorded.
2. VO-06 production onboarding: no production run recorded. Acceptance is unknown in production.
3. claims-vertical 01/05/06 acceptance boxes: fully closed 2026-12-08. The four strict-reading constraint boxes were checked under D44 (literal reading retired; operational-meaning evidence plus the generic-path neutrality test). CLAIMSE2E re-run evidence is archived in CI artifacts.
4. Ticket bookkeeping. Fix only in an authorized ticket-hygiene change. Counts are unchecked acceptance boxes in tickets whose header is `done`:

   | Ticket set | Unchecked boxes |
   | --- | --- |
   | VER-01 / 02 / 03 | 0 / 0 / 0 |
   | VO-01 / 02 / 04 | 0 / 0 / 0 |
   | claims-vertical 01 / 05 / 06 | 0 / 0 / 0 |
   | shadcn-migration 01 / 02 / 03 | 0 / 0 / 0 |
   | legal-content-acquisition 01 / 03 | 0 / 0 |
   | legal-content-mcp 01 / 02 / 03 / 04 | 0 / 0 / 0 / 0 |

   shadcn-migration 三个规格偏差框已由 D45（PR #581，2026-12-08）裁决并勾选：02 框 4（含框 1 dropdown-menu 部分）退役改按 panel 形态验收（单测证据 + 登录态冒烟列 QA 阻塞项）；03 框 1 接受 Popover+Command 为终态。
   Body status line still `ready-for-agent`: none. Header `Label: ready-for-agent`: none in audited clusters (all reconciled 2026-12-08). PRD headers still `ready-for-agent`: none in audited clusters — legal-content-acquisition PRD reconciled to done 2026-12-08.
   2026-12-09 four-cluster audit (`one-click-delivery`, `lawyer-team-data-operations`, `marketing-multi-region`, `legal-content-access`):
   - `lawyer-team-data-operations` 01–13 all done, implementation in main via PR #26 (merge commit `013023ca`, server/web/shared/ops full chain); PRD header was stale ready-for-agent, reconciled to done.
   - `legal-content-access` 01–14 all done; acceptance boxes re-verified in the #586 audit (61 satisfied with main evidence / 9 boss-decision / 9 QA-login); no engineering gaps. PRD header stale ready-for-agent, reconciled to done.
   - `one-click-delivery` 01–03 done and verified in main (`deployer/` cloud modules #446, order/delivery chain #466/#469/#472/#477, ADR `docs/adr/self-host-bundle.md`). 04 needs-info is accurate: engineering complete (#446 modules, #453 fake-cloud integration tests); the remainder is real-cloud acceptance blocked on the boss designating four isolated cloud test accounts/projects/subscriptions plus operator, budget and acceptance window.
   - `marketing-multi-region` 01/02 done and verified in main (#409/#427/#600; sole unchecked box is QA visual walkthrough, not engineering). 03 needs-info: legal texts finalization is a boss content item (PRD §6 pending confirmations). 04 needs-info: explicitly blocked on boss items A1 (Paddle account) and A8 (pricing approval). 05 needs-triage: product review decided retention cleanup is delivered by the company feedback system separately — out of this repo, blocked on that system's maintainer.
   - Result: ZERO eligible ready-for-agent engineering tickets in the four clusters; everything not-done is boss/QA/out-of-repo blocked. No implementation dispatched from this audit.
   2026-12-09 reconciliation round (docs PR, this round): `agentic-ai-product/08`, `mastra-router-migration/07`, `profile-center/01`, `workspace-settings/02`, `workspace-settings/03`, `workspace-as-db/09` header `Label` reconciled ready-for-agent → done with closeout lines citing main evidence; `legal-content-mcp` PRD header open → done (all 10 issues done/verified); `web-app-i18n/04` ready-for-agent → done (implementation on main via PR #496/#577; production walkthrough remains a QA operations item); `pilot-production-readiness/04` kept open as ready-for-human — implementation complete (#323/#338/#348/#365/#480), sole remainder is QA human browser receipt for the external portal merged into 06. `native-resource-quota-wayfinder/13`, `web-dashboard-migration/01` and `operating-iteration-plan` 01..18 headers verified already consistent done/done. `web-app-i18n/03` remains needs-triage (not in the audited list; untouched).
5. Native quota production rollout status: to be confirmed. See Operations-only remainders, including the unmerged PR #59 record.
6. `legal-content-mcp` production operator bootstrap config (OIDC subject and content capability) — RESOLVED 2026-12-09 (read-only evidence): the origin deploy job log of run 48224466425 prints `env: set PLATFORM_OPERATOR_SUBJECTS` / `env: set PLATFORM_OPERATOR_CAPABILITIES` / `env: set PLATFORM_OPERATOR_GRANTOR_SUBJECT` (the same log distinguishes `env: unset` for absent keys), so the bootstrap config IS written in production server.env; values are secrets and were not read. Public surface verified same day: `GET /api/ops/.well-known/oauth-protected-resource` returns 200 with the correct resource/authorization_servers/scopes, and unauthenticated `POST /api/ops/mcp` returns 401 with a WWW-Authenticate challenge. Whether the configured subjects/capabilities match the intended operators can only be confirmed by reading `_system` `platform_operator`/`platform_operator_capability` rows — read-only SQL for the owner if desired: `SELECT subject, status, created_at FROM platform_operator;` and `SELECT * FROM platform_operator_capability;`

Code completion is not production acceptance. Do not report a production result from a ticket's `done` header alone.

## How each next agent should work

Before editing:

1. Read `AGENTS.md`, `CONTEXT.md`, and the relevant PRD + issue file.
2. Read the ADRs named in that PRD.
3. Confirm the issue belongs to the current phase and its dependencies are merged.
4. If the issue writes Mastra code, load the `mastra` skill first.
5. If the issue writes schema or SurrealQL, load the `surrealql` skill first; if it is unavailable, verify against existing schema patterns.
6. Name the first observable behavior before editing production code.

During implementation:

- Keep the issue's write scope narrow.
- Prefer integration tests that prove the user-visible boundary: HTTP status, SSE/WS event shape, db rows, permissions, and browser state.
- Use vertical tracer bullets: one failing behavior test, make it pass, then continue.
- Do not add application-level permission filters where schema permissions already enforce access.
- Do not use root for business writes.

Before handoff:

- Run the smallest meaningful checks for the touched workspace, plus `pnpm lint` and `pnpm typecheck`.
- Run `pnpm test` when touching shared/server public behavior, and include the focused package test command in the handoff.
- Update the issue status and note any changed assumptions.
- If a downstream issue's dependency is now satisfied, say so explicitly.
