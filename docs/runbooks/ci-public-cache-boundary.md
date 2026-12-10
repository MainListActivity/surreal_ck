# CI 共享缓存：公开数据边界

来自 fork 的 PR 可读取默认分支可用的 Actions cache；key（含随机数或 run ID）不是权限边界。此处列的是路径/范围，不需要、也不应下载旧缓存核实内容。不可缓存凭据文件、登录态/trace、诊断全文或工作目录。

| 工作流 / 组件 | key 与可持久化路径 | 边界 |
| --- | --- | --- |
| production-public-surface-probe | `production-external-probe-gates-v2-<run>-<attempt>`；恢复前缀同上（去掉 run/attempt）；唯一文件 `runner.temp/probe-public-v2/state.json` | 先投影再存，只有告警状态机阈值计数（0、1、2）、布尔和严格 UTC 时间；无健康详情、检查目标或日志。内部状态目录及同目录新文件不会打包。演练、投影失败或取消均不保存。 |
| prod-qa（fixture、qa-acceptance）、post-login-synth | 不生成依赖缓存；setup-node 显式关自动缓存。 | 不使用 pnpm store 跨任务传递数据；QA trace/输出不走 cache。公开 artifact 是另一条独立白名单。 |
| native-client-macos-arm64-preview | Rust Cache 内部派生 key（含 `macos-arm64-dependencies-only-v2`）；仅 Cargo registry/git 依赖。 | `cache-targets:false`、`cache-bin:false`，无自定义缓存路径，不缓存构建结果、配置、签名文件或凭据。 |
| native-client-release | 移除 `native-<os>-<target>` 系列构建缓存。 | 带签名/发布材料的 job 不向 fork 可读缓存写入。 |
| quality-gate、deploy-production、release-frontend-recovery、native-quota-release-acceptance、sync-paddle-catalog 中 setup-bun | 固定 action 的 key 为 `bun-<公开下载 URL 的 hash>`；仅固定版本上游 Bun 可执行文件。 | 不是依赖目录或工作目录；不收集工作流诊断。 |
| setup-python / setup-java / opentofu / pnpm 安装 / Rust 工具链 / 签名工具 / 仓内 setup-fork | 未启用依赖存储；setup-fork 在 runner.temp 解包二进制。 | 本次盘点无额外仓库级 cache。MSYS2 显式关闭缓存；media-source-cache 在临时目录而非 Actions cache。 |
| post-login-synth 的普通/演练持久状态 | `synth-state` 是公开状态分支，**不是** Actions cache；两个固定文件分别保存。 | Contents 上传前按标量投影，拒绝非法字段值，额外字段不上传。不能存凭据、原始故障或附件。 |

旧的 `production-external-probe-state-*` 目录型缓存、旧 native 缓存和 setup-node 的历史 store 缓存不会因本次改代码被清空。本次未下载、未删除历史缓存，不推断曾有敏感内容。维护者可用 Actions → Caches 按旧 key、ref、创建时间清点元数据，按保留策略过期，或经独立授权移除。若已有证据指向凭据暴露，应独立撤销而非仅等缓存过期。新 probe 不恢复旧目录；切换后首个正常计划轮次重建阈值基线，检测到连续故障仍需两轮，已打开事件的恢复/重复通知需值班者按既有事件核对，勿把切换当作恢复。

复验：
- `bun test server/src/deploy/cache-privacy-contract.test.ts`（枚举全部 workflow 和 composite；用哨兵 trace/凭据/诊断运行真实暂存步骤，只留下白名单文件）。
- `python3 -B scripts/production-probe.test.py`（标量/类型、UTC、合成未知字段、符号链接拒绝、既有状态转换）。
