# TODOS

**本文件不是派工台账。** 调度与验收的唯一权威台账是 [`.scratch/EXECUTION_PATH.md`](.scratch/EXECUTION_PATH.md)；详细需求、验收条件和讨论记录在 `.scratch/<feature>/issues/*.md`。

原 2026-09-18 版全文已过时并删除（VER/VO 主线、MCP 07、wayfinder 09..12、原生配额推广等状态均已被后续事实推翻，保留只会误导派工）。历史原文可从 git 历史查阅（删除前最后一个版本见本文件的上一次提交）。

## 当前状态摘要（2026-12-09，与 EXECUTION_PATH.md 对齐）

- 无待派工的实现票：`virtual-employee-runtime` VER-01..06、`virtual-office` VO-01..06、`legal-content-mcp` 01..10（含 PRD）、`claims-vertical` 01..06、`operating-iteration-plan` 01..18、`web-app-i18n` 01/02/04（03 为 needs-triage 走查票，未派发）、`workspace-settings` 01..03、`workspace-as-db` 01..09、`web-dashboard-migration` 01、`profile-center` 01、`mastra-router-migration` 01..09、`agentic-ai-product` 01..12 的实现均在 main。
- 票头 `Status: done` 只表示实现记录完成，不等于验收勾齐、更不等于生产验收；不得据此重复派发实现。
- 剩余事项全部是证据/QA/运营类，跟踪于 EXECUTION_PATH.md 的 Open items 与 Operations-only remainders，主要为：
  - VER-06 / VO-06 生产 QA 复验（QA 持生产访问权）；
  - pilot-production-readiness/04 唯一余项 P04.1 外部门户真人浏览器生产回执（QA，并入 06）；
  - 原生配额生产推广状态确认（老板确认 PR #59 冻结是否仍生效）；
  - 法律真实来源授权、持续采集与生产来源注册（老板/运营事项）。
- 排期顺序、门禁红线与下一执行者工作方式以 EXECUTION_PATH.md 为准。
