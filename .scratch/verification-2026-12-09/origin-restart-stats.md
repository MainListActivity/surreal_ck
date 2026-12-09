# origin 重启消除：近 7 天发布变更面统计（2026-12-02 → 2026-12-09）

## 方法

对 `origin/main` 7 天内全部 first-parent 提交（每个对应一次 Deploy production 触发），
按 diff 路径分类：触及 `server/`、`shared/`、`deployer/`、`scripts/deploy/origin-pre-start.sh`、
`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig.json`、`skills-lock.json`、
`patches/` 之一记为「运行时相关」，其余记为「运行时无关」。

## 结果

- first-parent 提交总数：**239**
- 运行时无关（origin 激活时 server 运行时产物实际没变）：**108（45%）**
  - 典型：`.scratch` 文档簇（票据/D 系列决策记录）、marketing 文案与字体、web 前端
    本地化/性能、QA 验收夹具、CI 拨测脚本、备份主机工具（手装不随 origin 发布）、纯注释（#631）
- 运行时相关：131（55%）

## 结论

近一半的 origin 激活属于「server 产物零变化却重启 hono」，每次重启都在 10s drain 后
断开全部长连接（聊天 stream、会议信令 WS）。指纹跳过（PR #633）消除这一类重启；
web-only 发布仍由 Cloudflare 正常更新 runtime-version.json，验收口径不受影响。

## 口径备注

- 分类以路径前缀为准，个别 `fix(ops)`/`fix(provisioning)` 提交若实际只改 ops 前端或
  脚本也被计入无关（偏向保守：低估节省比例的方向不影响结论量级）。
- 中间被并发取消跳过的发布未单独扣除；比例按触发口径统计。
