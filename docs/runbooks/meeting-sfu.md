# 私有会议 SFU

按 2026-11-27 决策，首期在受控清单指定的生产媒体主机同机部署单实例 LiveKit SFU、本机私网 Redis 与 Track Egress，后续按容量考虑独立媒体主机。固定软件版本和部署资源规格由内部清单提供。新增 systemd 单元、端口及 Caddy 路由先登记至内部运维清单。首期只运行一套 Bun 准入实例和一个专用 LiveKit 实例，房间及租约在进程内，重启不得视为无损滚动发布。

| 入口 | 允许来源 | 用途 |
| --- | --- | --- |
| 私网信令上游 TCP | 仅本机 Bun；公网不可达 | 信令上游和管理 API |
| 仅回环协调服务 TCP | 仅本机 LiveKit 与 Egress，须认证 | Redis 协调服务 |
| 仅回环签名回调 HTTP POST | 仅本机 LiveKit | 名册出席与轨道录制事件 |
| 公网信令 HTTPS | 获准参会客户端 | 仅公开信令路由，屏蔽 /twirp/* |
| 公网媒体入口 UDP，按清单可选 TCP | 参会端与托管 TURN | DTLS-SRTP 媒体 |

1. 固定 LiveKit 版本；配置私网监听 `<SFU_BIND>`、公网候选 `<SFU_PUBLIC_NAME>`、媒体端口 `<MEDIA_UDP_RANGE>`、受控清单中的 STUN/TURN、本机 Redis 与 max_participants。由受限环境文件注入 LIVEKIT_KEYS，不把密钥写入模板。
2. 信令 TLS 只转发 GET /api/meeting/sfu/signal/rtc 与 /api/meeting/sfu/signal/rtc/validate 至 `<SIGNAL_UPSTREAM>`，对 /twirp/* 返回 404。公开 Worker 不转发 SFU 信令；反代和监控不记录带短时令牌的 WebSocket 查询参数。
3. 通过受控清单配置 MEETING_SFU_PRIVATE_URL、MEETING_SFU_SIGNAL_URL、MEETING_SFU_APP_ORIGIN、同一对服务密钥与 MEETING_SFU_MAX_SEATS。客户端无法访问私网端口且公网管理路由返回 404 才开放。
4. LiveKit 的 webhook 配置使用 `<LOCAL_WEBHOOK_URL>`，只允许本机访问，按 LiveKit API key 验签；不要经公开 Caddy 或 Worker 转发。

   ```yaml
   webhook:
     api_key: "__MEETING_SFU_KEY__"
     urls:
       - "<LOCAL_WEBHOOK_URL>"
   ```

## 日常私有会议：停止发布

- 主持人停止发布先持久化同一参与者的降权，撤销旧发布资格并暂停旧信令转发；只有上游确认该参与者已不再发布（或确认移除）后才标注已停止。真实上游超时仍返回 503；失败不会重新开放旧发布资格。
- 需可写控制面状态目录（现有 `MEETING_SFU_STATE_DIR` 或存证目录中的 `sfu-control`）。没有存储或落盘失败时不承诺持久撤权已确认，当前进程仍拒绝旧发言并尽力移除；此配置下停止发布不能返回成功。
- 此处只适用于独立普通 SFU 房。V2 提升房由现有数据库成员/媒体控制链管理，不以独立房本地索引确认撤权；名册控制保持独立。
- 已持久撤权但实际媒体状态未确认，主持人可以重试同一操作；原有待移除维护步骤继续核对，真实确认后随现有名单刷新更新提示。已确认的监听者不会因重复点击再次被移除。双上游皆失联时，不能把旧信令已关闭或本地资格已失效当成已有声音已经停；实际媒体层强制停声另行设计。

## 名册出席和主持流水

- 上线前确认 Bun 已为 `PrivateMeetingSfu` 注册名册事件写入器。在隔离的名册会议实际连接媒体，主动离场、完整重连、替换并散会，验证账本中每对出入事件共享独立的连接编号、不同片段按同一名册记录归集。只发凭据、打开信令、未建立媒体的中止连接、仅续接同一 LiveKit 参与者的信令都不新增出席片段。新的 LiveKit 参与者 SID 开启新片段。
- `joined` 和正常 `left` 使用签名 LiveKit webhook 的 `createdAt`（UTC 秒转换为毫秒单位，不代表毫秒精度）。若替换、踢出、租约到期或散会时还未收到离场事件，旧片段最迟在 RoomService 确认删除后关闭；此时是 Bun 的操作完成时间。若新 SID 先于旧离场到达，以新入场时间为旧片段结束上界。不会为缺失的加入 webhook 伪造入场时间。
- `raised` 记录服务端首次接受的举手，`allowed`/`withdrawn` 记录 LiveKit 更新发布权限成功的操作（包括全员静音），时间来自 Bun。它们表示权限和申请，不表示实际发声。操作可能早于媒体加入，因而可以没有连接编号。
- Bun 按房间顺序投递事件，写入失败使用原事件键重试。已识别的名册 webhook 会等待当前队列写入，超时返回 `503`；归档也会在队列未写完时拒绝并提示重试。监控「名册遥测写入失败」和「收到缺少加入事件的名册离场」日志，并检查 LiveKit 投递失败告警。LiveKit 投递为尽力而为，Bun 队列不持久化：重启或长时间写入故障可能造成数据缺失或积压。计划停机前排空会议并检查账本；已移除席位的映射约保留 5 分钟以接收晚到 webhook。

## 容量与回滚

### 正式外部会议存证（M-13）

- 正式名册会议在生产中必须配置存证与录制；配置缺失时不开房，不回退至无录制。日常私有 SFU 房间默认不启动 Egress。受控房间通过同一签名 webhook 接收入场和轨道事件。
- `MEETING_EVIDENCE_DIR` 指向 Bun 专用的绝对路径，和普通工作区数据库的数据目录、备份及权限分开。启动时以 `0700` 创建缺失目录；已有目录必须为 `0700` 且允许 Bun 读写和进入，否则拒绝启动，不自动修改权限。用密钥管理设施部署独立 32 字节主密钥（`MEETING_EVIDENCE_MASTER_KEY`，64 位十六进制），单独保管密钥与可信根；不要经工作区导出密钥。
- LiveKit 和私有 Egress 共用本机私网 Redis（`<PRIVATE_REDIS_ENDPOINT>`，带密码）；把 Egress 的工作目录（`<EGRESS_WORKDIR>`，`0700 meeting-egress:meeting-egress`）与 `MEETING_EGRESS_SPOOL`（`<EGRESS_SPOOL>`）放在隔离目录；Bun 与 Egress 将暂存目录挂载为同一绝对路径。暂存根使用专用共享组 `meeting-egress` 和模式 `2770`；不要挂在公开文件服务下。同机部署于 2 vCPU 主机时，`egress.yaml` 仅服务 Track Egress（不跑无头浏览器合成），按 2 vCPU 调整 `cpu_cost`（`track_cpu_cost: 0.25`、`room_composite_cpu_cost: 1.5`）。源站安装 `ffmpeg`（含 libx264、drawtext）和 `fonts-dejavu-core` 字体；离线合成在停止录制或散会后排队，单进程同时只运行一个合成任务。
- 让 Egress 进程的**主 UID/GID**为独立系统用户 `meeting-egress`（UID 不同于 Bun 服务用户，无权读 `MEETING_EVIDENCE_DIR` 或 `server.env`），主 GID 等于暂存根的数字 GID，并让 Bun 服务用户加入 `meeting-egress` 组。`livekit-egress.service` 通过 `podman run --user <EGRESS_UID>:<EGRESS_GID>` 启动，入口先执行 `umask 0007` 再 `exec egress`；并将 `<EGRESS_WORKDIR>` 挂载到容器 `/home/egress`。上线前用一次真实轨道录制验证文件为共享 GID、组可读且其他用户无权限，并以 Bun 身份执行 `test -r <轨道文件>`。不要靠散会后手动 `chgrp` 或放宽卷权限来完成封存。
- 日常会议默认不录制；需录制时创建私有大会（SFU）。主持人可以手动开启，录制当前及随后发布的轨道，直到主持人停止录制或会议结束。停止录制会封存存证包，但会议可继续；一场会议只允许一份录制，需要再次录制时请创建新会议。端到端网状会议不经过 Egress。管理员可通过日常会议的 `daily:<会议室 UUID>` 存证编号查询并下载归档；日常录制不是正式名册存证，不要求会前知情确认。
- 封存任务先写入独立存证域，进程启动时恢复并每 30 秒重试；完成标记只在工作区投影校验通过后写入。运行单个封存进程，保留 Egress 原始轨道、合成输出与 Egress 任务元数据直至封存通过。活动录制不等于已结束的封存任务，请勿在活动录制期间重启 Bun。
- 媒体按 4 MiB 分块加密、增量计算整文件 SHA-256，下载流式输出 tar，不限制总包为 256 MiB。确保私有存证卷、暂存卷和下载反代超时能够容纳长会。支持文件选择器的浏览器直接写入磁盘；其他浏览器下载超长会议包时，可使用具备管理员认证的流式 HTTP 客户端。下载须使用同一管理员 OIDC 会话和 60 秒单次票据，反代不得记录下载查询参数。
- `MEETING_EVIDENCE_RETENTION_DAYS` 默认 365 天，管理员查询已封存会议时提前 30 天显示备份提醒；不自动删除。容量监控覆盖私有存证卷及暂存卷，独立于工作区配额。这不是离线副本有效期。D50 核实：数据库日备只包含会议元数据，不能恢复存证文件；当时宿主未安装存证文件离线备份。由 root 按[会议存证异地备份与隔离恢复](meeting-evidence-offsite-backup.md)另建 R2 35 天轮转，安装不等于已取得首份读回及恢复回执。管理员的可信根由独立存证域另行保管，不与离线对象同源自证。解开受控恢复的下载包后执行 `python3 scripts/verify-meeting-evidence.py <解包目录> --trusted-root <可信根>`，不要从同一个包选择可信根。

- 单实例共预留 30 席，含主持人；Bun 在房间创建前拒绝超额请求。媒体预算按 ADR 预留至少 135 Mb/s 出网；该预算不是实测值。
- 用隔离实例运行 `scripts/deploy/livekit/load.sh`。默认是 30 连接基线；若要测 31 连接，使用独立测试实例，先提高该实例的房间上限，再设 `LOAD_SUBSCRIBERS=29`。不在生产实例压测或提高上限。
- 在目标主机复测 CPU、RSS、出口带宽、丢包及恢复；资源余量不足时以下调后的席位上限重新验收，不沿用实验室的数字。当前准入按席位限制，不会按实时 CPU 或带宽自动降额。
- 排空大会后移除 Bun 的 SFU 配置并重启，关闭信令入口及媒体防火墙规则。未核验名册或强制存证的正式外部会议始终拒绝创建，不自动回退 Mesh。
