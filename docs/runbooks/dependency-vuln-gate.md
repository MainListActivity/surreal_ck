# 依赖漏洞门禁（dependency-vuln-gate）

## 是什么

质量门 checks job 内的一步（`bash scripts/ci/audit-dependencies.sh`，#663/#664）：
osv-scanner（固定 v2.7.1 + sha256 校验，下载到 runner 临时目录）扫描 `pnpm-lock.yaml`，
`scripts/ci/check-dependency-vulns.py` 过滤——凡 **CVSS 3.1 base score ≥ 7.0**（high/critical）
且未豁免的漏洞实例即退出 1，PR 不可合入。ma_hono 仓库有同构门禁（`scripts/audit-dependencies.sh`）。

豁免写在仓库根 `osv-scanner.toml` 的 `[[IgnoredVulns]]` 段：`id` + `effectiveUntil`（到期自动
失效）+ `reason`（必须写明为什么可以接受）。豁免语义由过滤脚本自身实现——osv-scanner
v2.7 对 lockfile 扫描不应用 IgnoredVulns（2026-12-09 实证），不能依赖扫描器原生豁免。

## 正常信号

CI 日志一行：`dependency-vuln-gate: 无未豁免 high/critical（CVSS3.1 ≥7.0）`。

## 失败信号

```
dependency-vuln-gate: N 条未豁免 high/critical：
  GHSA-xxxx <包名> CVSS=<分> <摘要>
```

## 谁处理、怎么处理

引入该依赖的 PR 作者。处置顺序：

1. **优先修**：小版本升级或 `pnpm.overrides` 消除漏洞副本；涉及大版本或 Mastra /
   SurrealDB SDK / Svelte 核心依赖的，先评估兼容性再动，不要硬升。
2. **确不可修才豁免**：在 `osv-scanner.toml` 加 `[[IgnoredVulns]]`，`reason` 写清
   「生产运行路径不可达」的证据（仅构建期/未使用的API/上游误报等），`effectiveUntil`
   给一个会迫使人复审的日期（惯例 ≤ 12 个月）。豁免过期后门禁自动恢复红色——
   这是设计而非故障。
3. 仅构建期/工具链传递依赖（不进生产运行包）可以豁免，但理由必须具体到包的角色。

## 回滚

门禁本身无运行时影响（纯 CI 检查）。误伤时的合法路径是修豁免条目，不是绕过门禁；
确需紧急合入可按仓库既有流程处理，事后必须补门禁状态对齐。

## 已知误报与边界

- xlsx（SheetJS）两条 high 为 OSV 范围未标修复上限的误报，豁免理由含上游修复版
  核对与钉版 SHA-512（见 `osv-scanner.toml` 原文）。
- 门禁扫描全量锁文件，不区分直接/传递、生产/开发依赖——是否生产可达由豁免理由
  人工论证，这是有意设计（依赖角色随版本演进变化，自动分类不可靠）。
