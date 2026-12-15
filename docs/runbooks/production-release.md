# Surreal CK 生产发布（公开摘要）

具体生产目标、连接方式、拓扑、配置值、原始诊断及应急命令仅在内部受控发布清单中。授权执行者向发布值班负责人获取；公开资料不得反向推导为生产访问授权。

## 常规发布

1. 合并前确认独立 PR 的 Quality gate 真实通过。生产发布只允许同一仓库、受保护主分支的成功 push；手工入口也只能从受保护主分支派发。目标 SHA 与验收记录必须一致；若由后续发布承载，以目标提交是线上版本祖先为准。
2. 执行前只做不带生产凭据的来源及目标验证；选定目标须属于允许的主分支历史。production 环境另行限制为受保护的 main 分支，不允许 tag。
3. 发布 job 保持串行。等 Hono origin 和 Cloudflare 两项分别完成；跳过、等待、失败或未知都不能记为「已部署」。不得为补绿勾越过门禁。
4. 复核公开 runtime-version.json 的版本与发布 run，和 /health 的应用、数据库、后台任务状态。独立验收阶段、版本、漂移计数和回滚结果；新版本不符则保留阻塞，不覆盖证据。

## 会议发布闸

- origin 发布在两处清点 LiveKit 上游进行中的会议（`ck-meeting-` 前缀且有参与者的 SFU 房间；纯 Mesh 不在范围内）：发布作业开始时有会则每 60 秒复查、最多延后 25 分钟；激活临界点（停旧进程之前）再验一次，有会或状态未知都中止激活且不改服务。计数证据来自 LiveKit RoomService 实时查询，不依赖应用进程内存或任何快照文件；激活采样到切换之间的几秒残余窗口由会议重连机制兜底。
- 闸门状态未知（LiveKit 不可达、配置缺失、主机不可达、认证失败、条目无效）一律阻塞：「数不到」不等于「没有会议」。紧急越过只在 `Deploy production` 或 `Deploy origin (manual)` 手动派发时勾选 `meeting_override`，越过事实记入运行日志。
- 进程重启不再删除 LiveKit 上游房间；遗留空房由 `emptyTimeout` 自然回收，不需要人工清理。

## 回滚与诊断

- 回退目标必须是经批准、通过 Quality gate 且与当前数据兼容的版本。回滚也受发布门禁限制；不得绕过现实数据的资格或撤销检查。
- 签名、主机身份、环境配置和生产审计取证都在受控通道完成。公开 GitHub 日志、job summary 和附件只列固定状态、版本、阶段及必要计数。失败也不回显原始错误或配置。
- 验证未知或无法恢复时，停止扩大操作并交给授权值班负责人；如版本、健康、作业状态相互矛盾，分别记录证据并标为待核查。

## 激活诊断的日志位置

- 激活工作进程 stdout/stderr（含桥接走同端口还是旁路的定论行、各阶段计时）落在发布根目录下 `deploy-state/<release-id>.log`，不进 journald（保持发布工具不依赖主机日志的约定）。
- 桥接进程自身的应用输出（boot 步骤、`[server] listening` 端口与 reusePort 标志）在 `deploy-state/bridge.log`；每次激活开头截断，只保留最近一次。正式 unit 的应用日志仍按 systemd unit 正常进 journald。
- 排查「桥接是否就绪后才停主服务」类问题：对照 `<release-id>.log` 的 `bridge: ... is serving ... (reusePort, sha ...)` 行与 restart 行的时间顺序，以及 `bridge.log` 的 listening 时间戳。

## 文档中的站位符

- `<ORIGIN_HOST>`、`<ORIGIN_RELEASE_DIR>`、`<ORIGIN_ENV_FILE>`、`<ORIGIN_HEALTH_URL>`：从受控发布清单取值。
- 任何远程主机身份均独立核对。陌生或变更的指纹不自动接受；排障时不把真实指纹、私钥、地址、上游配置或内网细节复制到公开日志。

## 迁移的 expand-contract 规范（可回滚性）

回滚只切代码不回退 schema，旧二进制永远面对更新的 schema。因此迁移写法决定回滚安全性：

- **默认只允许 expand**：加表、加 `option<>`/带 `DEFAULT` 的字段、加索引、放宽约束（含移除 EVENT）
- **contract 拆分延后**：`REMOVE`、类型收紧、必填新字段须单独成迁移，且比最后一个写旧形状的版本晚一个完整发布周期
- **例外须留痕**：内部表+已核查无消费者的热修可在文件头写 `-- rollback-impact: reviewed <理由>`，CI 降级为警告
- CI 门禁 `scripts/ci/check-migration-rollback.mjs`（quality-gate lint）对 PR 新增迁移机器拦截三类 contract 写法
