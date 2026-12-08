> **已过时（2026-12-08 标注，产品负责人授权）**：本文件 dated 2026-09-18，VER/VO 主线、MCP 07、wayfinder 09..12 等状态均已被后续事实推翻。调度与验收的唯一权威台账是 `.scratch/EXECUTION_PATH.md`。不重写本文件的理由：重写只会复制 EXECUTION_PATH 内容并制造第二个需要同步的账本。保留原文仅供历史考古。

# 接下来要做

更新于 2026-11-28 UTC，依据 `origin/main` 的 `38913c81`（PR `#335`）及同日生产实测。

本文是仓库级的下一步工作索引。详细需求、验收条件和讨论记录仍放在 `.scratch/<feature>/issues/*.md`；这里只维护当前优先级、开工顺序和容易忘掉的跨主题风险。

## 维护规则

- 新的可执行事项优先写成 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`。
- issue 状态使用 `docs/agents/triage-labels.md` 中的五个状态：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`；完成后直接标为 `done`。
- 本文只列“下一批要做”和“暂缓原因”，不要复制 issue 的完整验收清单。
- 每次完成一个 issue 后，同步更新本文的“当前主线”和“下一批候选”。
- 排期顺序以 [`.scratch/EXECUTION_PATH.md`](.scratch/EXECUTION_PATH.md) 及下列新主线 PRD 为准，本文只做索引。
- 工单头 `Status: done` 只表示实现已记录完成，不等于验收勾齐全、更不等于生产验收；不得凭 `done` 推断生产结果，也不得据此重复派发实现。
- **平台红线不变**：法律/破产词汇只留在 `workbook_template` 数据里，平台代码、数据库 schema、API 与系统提示不得出现法律硬编码。

## 当前主线（种子律所交付双主线）

根据种子律所真实反馈，律所除破产债权台账与外部协作者门户外，在日常保密办公及破产流程（债权人会议）中均刚需**保密协同与会议**（数据保密无法在公开的腾讯会议、飞书完成），且必须妥善覆盖**外部人员免下载客户端、免注册账号参会**等全部现实场景。同时需补齐生产容灾、端口安全与官网合规底线。

### 主线 1 — 全场景保密协同与会议（`.scratch/meeting-and-collaboration/`）

首期债权人名单核验和参会使用 Web。隔离真实全栈、Chrome 和 Apple Silicon ad-hoc 预览的本轮回执已归档。正式签名、跨公网真机和独立 QA 放行仍待完成。[本轮本地验收](docs/runbooks/meeting-pilot-web-verification.md) · [会议 PRD](.scratch/meeting-and-collaboration/PRD.md) · [M-12 验收回执](.scratch/meeting-and-collaboration/issues/12-meeting-e2e-and-pilot-acceptance.md) · [管理人手册](docs/pilot/meeting-host-guide.md) · [外部参会指南](docs/pilot/external-participant-guide.md)

- **波次 1（架构锁盘 + 原生客户端改版 + 公网互通）**：
  - `01-meeting-architecture-adr`（`ready-for-agent`）：全场景会议架构与外部参会安全 ADR（日常小会 P2P+托管TURN vs 外部正式大会私有 SFU、零注册/零 DB 凭证边界、隐私与录制红线）
  - `02-native-client-ux-shell-v2`（`ready-for-human`）：Apple Silicon ad-hoc 预览与无信任配置门禁启动、壳层检查已过，待原生真实身份登录、物理设备状态和视觉取证。
  - `03-native-client-chat-files-prejoin-v2`（`ready-for-human`）：原生库与无界面交互已验，传输夹具双向三路媒体已验，待已装包的桌面文件、会前权限、共享及迷你条实测。
  - `04-managed-turn-and-cross-network`（`ready-for-human`）：签发与本地真实 coturn 双向 relay 已验，待授权公网 TURN 和三账号跨网取证。
- **波次 2（免下载 Web 会议 + 日常外部访客）**：
  - `05-web-meeting-client-and-interop`（`ready-for-human`）：实际 Web 与微信 UA 引导、同机原生传输 ↔ Chrome 已验，待已装原生应用与完整 Web 的身份、音视频、消息和设备回收联测。
  - `06-external-guest-join-and-waiting-room`（`ready-for-human`）：本地隐私 Chrome 的免注册、等候、双向媒体/消息、共享、移出和原链接重入拒绝已验，待公网真人挑战与跨端复核。
- **波次 3（私有 SFU + 受控外部正式会议闭环）**：
  - `07-sfu-private-media-plane`（`ready-for-human`）：隔离 LiveKit 和多上下文接入已验，待部署管理口边界、30+ 隔离容量基线与手机实际切网。
  - `08-roster-verified-external-meeting`（`ready-for-human`）：隔离浏览器已验 34 条签发、移动视口、单活替换/拒并发及名册零 DB 权限，待实际手机和生产 Turnstile 挑战。
  - `09-host-order-controls-and-hand-raise`（`ready-for-human`）：隔离浏览器已验举手排队、点名和撤麦、全员静音、共享聚焦及三端散会断流，待跨端与部署复核。
  - `10-meeting-attendance-voting-writeback`（`ready-for-human`）：隔离浏览器已验两项表决、异议与 PDF、散会自动回写、多段签到去重和双 CSV 导出，待完整音视频轮及跨端回归。
  - `13-meeting-recording-and-evidence-bundle`（`ready-for-human`）：隔离浏览器音频轮已验管理员下载、独立验真及篡改拒绝，待短发言封存修复、完整音视频时间轴、容量和部署存证域验证。
- **波次 4（正式签名分发 + 综合验收）**：
  - `11-native-client-release-signing-pipeline`（`ready-for-human`，依赖 `02`、`03`、`04`）：macOS Developer ID 签名公证、生产更新信任根/feed、媒体供应链锁定与安全接收原生 CI
  - `12-meeting-e2e-and-pilot-acceptance`（`ready-for-human`，依赖 `03`、`05`、`06`、`09`、`10`、`11`、`13`）：本地隔离全栈与无证书测试回执已回写，候选公网、已装包跨端及产品和 QA 独立验收仍待完成。

### 主线 2 — 种子律所生产就绪与商业收口（`.scratch/pilot-production-readiness/`，可与主线 1 并行）

依据：[`.scratch/pilot-production-readiness/PRD.md`](.scratch/pilot-production-readiness/PRD.md)，共 6 张可独立验证工单：

- `01-surrealdb-offsite-backup-and-restore`（`done`）：生产 R2 全量加密备份、异机恢复演练、VPS 每日 19:45 UTC 自动定时任务与健康检查及 `company-landscape.json` 登记均已验收完成
- `02-vps-port-lockdown-and-retire-legacy`（`done`）：VPS IPv4/IPv6 端口收口持久化、Caddy `/sck-mcp/*` 移除（404）与宿主机残留 plist 清理均已验收完成
- `03-marketing-commercial-and-legal-compliance`（`done`）：官网商业文案、隐私/协议上线与试用漏斗全链路实测通过（回执 `7db09d49...`，零隐私泄漏、双表清理归零），2026-11-28 UTC 老板正式确认现行隐私/协议文本作为首期试点口径定稿
- `04-public-portal-turnstile-and-rate-limit`（`ready-for-agent`）：生产 Turnstile 拒绝路径、第 13 次 `429 + Retry-After` 限流、官网真人浏览器 Turnstile 提交（`7db09d49...`）均已通过，老板已确认首期外部名册统一走 Web 端（原生移交 M-08）；唯一余项为外部门户浏览器复测（并入 `06`）
- `05-native-quota-rollout-decision-and-cutover`（`ready-for-agent`）：`synthetic_internal`（31/31）已通过 32.5h+ 零报错观察窗；**`one_percent`（`sck-g2-r3-1791227485` / `ws_229157feb021`）已于 `2026-11-29T12:31:41Z` 完成切流与逐表零差异对账（全局 `in_sync: 35 / external_drift: 15`）**，进入 24h 强制观察窗至 `2026-11-30T12:31:41Z`，随后按 `ten_percent`（48h）→ `fifty_percent`（48h）→ `remainder` 推进余下 15 个 `standard` 工作区
- `06-legacy-done-tickets-production-evidence`（`ready-for-agent`）：已派发管理员定向生产 QA 任务 `87a18bf8`（复用已装 `bankruptcy-claims` 模板工作区 `qa-cv02-seed` / `qa-ver05-gate`），补齐 VER-06 / VO-04 / VO-06 / claims-vertical / external-collaborator-portal（含 P-04 外部门户浏览器复测）实测证据与清理回执

本次生产 TiKV 全量备份与每日定时调度（P-01，已通过首次 `2026-11-28T19:45Z` 自动自跑校验）、VPS 端口与遗留面锁闭（P-02）、官网商业文案/法务口径与真人浏览器 Turnstile 试用闭环（P-03）均已结案 `done`；P-04 公开入口 `429 + Retry-After`、真人 Turnstile 提交与首期外部名册只走 Web 策略已落盘（仅余外部门户浏览器复测并入 P-06）；P-05 原生配额已完成 `synthetic_internal`（31/31）与 `one_percent`（1/16 `standard`）切流（全局 `in_sync: 35 / external_drift: 15`，`native-audit` 零报错，24h 观察窗至 `2026-11-30T12:31:41Z`）；P-06 独立生产 QA（`87a18bf8`）已派发执行。[生产验真记录](docs/runbooks/pilot-production-acceptance.md)

## 已经落地的底座（不再派发实现）

Web pivot 的五个需求簇（A 仓库重组、B Hono 骨架、C workspace-as-database、D1 Router workflow、D2 前端迁移）以及 D3 dashboard 迁移、运营迭代计划（OIP-01..18）、资源检索（RR-001..014）、工作区设置、个人中心、home 重设计全部 done。此外：

- **订阅配额控制面**（`.scratch/native-resource-quota/`）：SCK-NQ-01..10 全部 done，生产实测基线为认证的 `4.0.1-native-quota.1` TiKV 后端，compose 只接受 digest 固定的自有镜像。配额切流收口见主线 2 工单 `05`。
- **虚拟员工 runtime & 虚拟办公室**（`.scratch/virtual-employee-runtime/`、`.scratch/virtual-office/`）：VER-01..06、VO-01..06 全部 `Status: done`，实现已上 `main`。生产验收证据补齐见主线 2 工单 `06`。
- **律师破产债权垂直簇**（`.scratch/claims-vertical/`）：01..06 均 `Status: done`，实现已上 `main`。生产复测收口见主线 2 工单 `06`。
- **外部协作者门户**（`.scratch/external-collaborator-portal/`）：主干已合入（PR `#275` 等），生产验收记录见已合并的 PR `#278` 及主线 2 工单 `06`。
- **原生协同客户端与内部 P2P 会议底座**（`native-client/`、`native-call/`、`062-native-signaling.surql`、`069-native-meeting.surql`）：双人信令、工作区内部成员会议、UI v2、托管 TURN、Web 会议及私有媒体已合入 `main`，候选验收见主线 1。
- **shadcn 迁移 / server-skeleton / 法律内容 MCP / 法律内容持续采集**：实现工单均标 `done`（其中法律内容真实来源授权与持续采集未生产就绪，运营侧 bootstrap 现状需在主线 2 工单 `06` 核实）。
- **AI 产品层**（`.scratch/agentic-ai-product/`）：全部 done / wontfix，作为语义参考保留。

## 已 Cancelled / Superseded

- **同步 v2**：整体取消（Web pivot 后只有一个 SurrealDB 实例）。`.scratch/sync-v2/**` 已删除，`docs/adr/sync.md` 标 Superseded。
- **Electrobun sidecar 窗口**：`AI-009` wontfix，Web 浏览器无 sidecar 概念。
- 历史 issue 文本里的 pre-pivot 执行路径（`src/main/**`、renderer/main RPC、service JWT、NS-admin、后端业务 CRUD 代理、后端 LIVE 转发）一律不得复活。

## 长线风险与后续事项

- **中国法律数据合规**（P1 / pre-launch，Not started）：法律案件数据出境、国内数据中心选址与法务合同条款，建议单独立项 ADR + 持牌法务咨询。
- **SurrealDB root 凭证管理**（High，Not started）：文档化环境变量管理、禁打日志与轮换流程，后续评估短期 token / 密钥管理服务。
- **文件上传磁盘满错误处理**（Medium，进行中：开放 PR `#259` / `task/13e35c74`）：上传前校验可用磁盘空间并返回显式错误。
- **`GRAPH_TRAVERSE` 计算字段重算防抖**（Medium，Not started）：批量收集 dirty 计算字段，500ms 静默期后统一重算。
- **审计轨迹 UI**（P3 / post-MVP，Not started）：表格 UI 中按单元格/记录查看 mutation 轨迹。
