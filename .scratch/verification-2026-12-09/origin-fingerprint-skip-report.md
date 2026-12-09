# 无意义 origin 重启消除：验证报告（2026-12-09）

## 交付物

| 项 | 证据 |
| --- | --- |
| 实现 PR | [#633](https://github.com/MainListActivity/surreal_ck/pull/633)，合并 `774a33cf0673285b3939028b8ab033f149c9bade` |
| skip 验证 PR（.scratch-only） | [#635](https://github.com/MainListActivity/surreal_ck/pull/635)，合并 `eb22572fb0785cd9bccac82d4438aefb5d802ac8` |
| 激活对照 PR（server 注释） | [#636](https://github.com/MainListActivity/surreal_ck/pull/636)，合并 `23eaa8eb582f0ba0170e0bb72fd573d26a9cce1c` |
| 统计文档 | `.scratch/verification-2026-12-09/origin-restart-stats.md`（随 #635 入库） |

## 7 天变更面统计

239 次 first-parent 发布中 **108 次（45%）与 server 运行时产物无关**却走完整 origin
激活并重启 hono（方法与口径备注见统计文档）。

## 设计要点

- 指纹范围（宁多勿少）：`server/`、`shared/`（含全部迁移 SQL）、`deployer/`、`patches/`、
  `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig.json`、`skills-lock.json`、
  `bunfig.toml`、`.npmrc`、`scripts/deploy/origin-pre-start.sh`、指纹工具自身，
  以及 env 增改内容哈希。`server/runtime-release.json` 刻意排除（逐次必变的元信息）。
- 跳过条件（全部满足）：新指纹 == `deploy-state/active-fingerprint` 记录值、记录的
  release 与 `current` 一致、**服务当前健康**（probe_once）。指纹只在 healthy 终态前
  写入；中断/回滚/手工切换后指纹缺失或失配即回退完整激活。
- 迁移/漂移预检等价性：迁移在 hono 启动时执行，SQL 全部在指纹集合内；指纹相同则
  迁移集合、漂移预检输入、静态门禁输入、env 合并结果逐字节相同，重跑产出与上次
  激活完全一致。env 密钥轮换必然改变指纹并触发完整激活。
- runtime-version 口径：`runtime-version.json` 由 web 构建期 emit、Cloudflare Pages
  提供，与 origin 激活无关——已由本次 skip 发布直接证实（见下）。

## 生产验证（三次发布链）

| 发布 | run | Hono origin 结果 | 证据行（job 日志原文） |
| --- | --- | --- | --- |
| `774a33cf`（#633 本体） | 48261011073 | 正常激活（首次写入指纹） | `origin activated: none→46aa999b…` 08:30:26Z，`state=healthy` |
| `eb22572f`（#635，.scratch-only） | 48263390269 | **跳过激活，17 秒收敛** | `state=skipped-unchanged`、`origin skipped: fingerprint unchanged 46aa999b…` 08:43:21Z、`origin activation skipped, runtime fingerprint unchanged (no restart)` |
| `1d7b12cf`（#634，marketing-only，另一会话） | 48264928886 | **跳过激活**（额外佐证：marketing 不在指纹内） | `state=skipped-unchanged` 08:52:54Z |
| `23eaa8eb`（#636，server 注释） | 48265871984 | **正常激活** | `origin activated: 46aa999b…→ed0c7c2f…` 09:00:31Z，`state=healthy` |
| `4e5e1ff`（#637 stream-restart，server 变更，另一会话） | 48268959119 | **正常激活**（指纹 ed0c7c2f→0da9f9d8，09:19:12Z） | Cloudflare 失败（#634 遗留 Playwright 问题） |
| `71d522b5`（#639，workflow-only） | 48270546030 | **跳过激活**（第三次独立佐证：workflow 不在指纹内） | `origin skipped: fingerprint unchanged 0da9f9d8…` 09:26:33Z；Cloudflare **success**（#639 修复生效），runtime-version 正确前进到 `71d522b5` |

runtime-version 核对：skip 发布后 `runtime-version.json` 正确变为 `eb22572f`
（Cloudflare 正常发布），证明版本核对口径不依赖 origin 激活。

MainPID 证据：见用户贴回的 `systemctl show surreal-ck-hono -p MainPID,ActiveEnterTimestamp,NRestarts`
读数（ActiveEnterTimestamp 应晚于 09:00:31Z 激活，且 08:43 与 08:52 两次 skip 发布
期间无重启）。

## 已知项与遗留

1. **Cloudflare production 失败已修复**：#634 的 `subset-pages-postbuild.mjs` 需要
   Playwright chromium，而 deploy-production 从未安装浏览器（`browserType.launch:
   Executable doesn't exist`），阻塞了 1d7b12c/23eaa8e/4e5e1ff 三次前端发布。
   修复 PR [#639](https://github.com/MainListActivity/surreal_ck/pull/639)（合并 `71d522b5f25eafa8c76883106d6395212de581e9`）：
   构建前镜像 quality-gate 的 `npx playwright install --with-deps chromium`。
   71d522b5 发布 Cloudflare success，runtime-version 前进到 `71d522b5`，前端发布链恢复。
2. skip 发布的 delivery update 步骤打印 `update-failed` 警告——预期噪声（release 未
   在主机解包；`deployer/` 在指纹内，跳过的发布按定义交付内容未变），已写入 runbook。
3. 无 secret/SSH/仓库设置变更。

## 阻塞项

无工程阻塞。运营侧可选：若想进一步减少重启，`deployer/` 可从指纹中拆出做独立更新
路径（当前 deployer 变更仍触发 hono 重启，与改造前一致，无回退）。
