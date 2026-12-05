# 2026-12-03 TiKV 事务心跳风暴与 OOM

状态：已缓解，根因未查清（需要在 fork 侧排查）

## 时间线（UTC）

- 07:00:16 TiKV 重连 PD；07:00:19 SurrealDB 开始大量报 `While sending heartbeat ... TxnNotFound`，约 4,000 条/分钟，持续到 12:12:35（全天合计约 94 万条）。
- 08:00 起 origin 查询错误从每小时几十条升到约 2,600 条（`Transaction conflict ... !qm`、`Failed to resolve lock`、`this node's heartbeat has lapsed`）。
- 08:47、10:51 TiKV store 两次被 OOM killer 杀掉（cgroup `MemoryMax=4096M`，config 中 `memory-usage-limit=1024MB` 未约束住实际 anon 内存）。
- 11:47 发布 14439c5 重启 origin；11:47–12:12 /health 约 30% degraded（探测/root 连接 5s 超时、89 次重连）。
- 12:12 风暴停止；12:20 起查询错误、健康超时、重连均归零；origin 本机 30 次探测全部 ok。

## 已做

- 12:59 `systemctl set-property sck-tikv-store MemoryMax=6144M`（在线生效，未重启 TiKV，drop-in 位于 `/etc/systemd/system.control/sck-tikv-store.service.d/50-MemoryMax.conf`；回退：`sudo systemctl revert sck-tikv-store` 后 daemon-reload）。事后 TiKV anon 稳定在约 3.55GB，主机可用内存 16.5GB。

## 根因排查（2026-12-03，生产镜像 f9a94e3a / surrealdb-tikv-client 0.5.0）

已确认的事实：

- 失败事务全部是 **LIVE 查询注册**：11:00 一分钟 3,529 条心跳错误，主键全部是 `/$<节点>!lq<LIVE id>`（node_live_query），同一 SurrealDB 节点，1,104 个不同 LIVE id，每个失败约 3 次（同 id 多个 start_ts，即重试）。
- 错误含义：tikv-client 在 `commit()` 开始时启动心跳，首次心跳在 10s（`MAX_TTL/2`），而锁初始 TTL 只有 3s（`DEFAULT_LOCK_TTL`）。提交耗时超过 3s 时，其他事务或周期性锁清理遇到这把锁就把它当过期回滚，原事务提交失败（TiKV 日志 `txn conflict (lock not found)`），10s 时心跳报 `TxnNotFound`。每条心跳错误 = 一个提交超过 10s 且已被回滚的事务。
- LIVE 不在 executor 的只读语句白名单里（只有 USE/SHOW/KILL），注册时要走 `ensure_writable()` 读所在库的 `!qm`。
- TiKV 后端 `shared_locked_reads() = false`，业务写事务提交时对所在库的 `!qm` 做 `put_compare_key`：**同一库的所有写事务都写同一个键**，乐观事务下并发写互相冲突。origin 侧冲突全部发生在 `main/_system`（配额 worker 5 个环路每 tick 写 `quota_worker_heartbeat`、`quota_sweep_cursor`），`_system` 即冲突键中的 ns1/db1。
- 起点 07:00:16 TiKV 重连 PD 后提交变慢 → 3s 锁 TTL 大量过期 → 回滚、重试、再变慢的正反馈；TiKV 内存涨到 OOM（08:47、10:51）进一步放大；11:47 origin 重启切断其重试后 12:12 停止。

未能确认：

- **每分钟 1,100 个新 LIVE 订阅的来源**。服务端代码不发 LIVE（只有浏览器 `web/src/lib/*` 直连订阅）；当前到 :8000 只有 9 条连接；Caddy 未开访问日志、SurrealDB INFO 级不记 RPC，07–10 点 journal 已被 4GB 上限轮转掉。怀疑是某个长时间打开、处于重连循环的浏览器页（SDK 重连时以原 id 重新注册 LIVE），但无证据。

## 12-03 已完成的跟进

- #410 已发布（cc3e678）：配额循环连续失败指数退避（间隔 × 2^(n−1)，封顶 15s，±25% 抖动）。发布后本机 40 次 /health 全 ok，quotaWorker 五环 0 错误，surrealdb 心跳错误 0。
- Caddy `/rpc` 连接日志已上线：`/var/log/caddy/rpc-access.log`（caddy 用户可写，删除 Authorization/Cookie/Sec-WebSocket-Key 与 query token，不记响应头；50MiB × 10，30 天）。备份 `/etc/caddy/Caddyfile.bak-20261203`。注意：以 root 运行 `caddy validate` 会以 root 创建日志文件导致 reload 失败，需 chown caddy。
- journald `SystemMaxUse=10G`、`SystemKeepFree=12G`（`/etc/systemd/journald.conf.d/50-sck-retention.conf`）。surrealdb 每行日志被 podman 与 conmon 各记一次（体积翻倍），修复需改 unit 并重启数据库，未做。
- 首批连接日志观察：来自 `https://company.maplayer.top` 的一个浏览器每约 102s 断开重连（16 次，时长 101.4–103s），每次重连 SDK 会重新注册全部 LIVE；待查是哪一侧在 ~100s 断开（客户端心跳超时 / 服务端关闭不读的 socket）。

## 修复建议

1. **fork（根因级）**：LIVE 注册不应走配额写入栅栏（与 KILL 同列为免栅栏）；TiKV 后端 `!qm` 栅栏改为不写热点键的方式（或加锁读而非 put_compare）；tikv-client 首次心跳应早于锁 TTL（或提高初始 TTL）。
2. **可观测性**：Caddy 对 `/rpc` 开启只记连接（不记查询）的访问日志；journald 给 surrealdb 单独限流，避免 4GB 被一小时日志冲掉。
3. **应用侧**：配额 worker 5 个环路错开 tick，减少 `_system` 写冲突；web 端 LIVE 失败时加退避，避免重连风暴。
2. **TiKV 实际内存远超 memory-usage-limit**：anon 3.5GB vs 限制 1GB，OOM 由 `sst_import_misc` 触发。
3. ~~虚拟员工会话抖动~~ → 已查明不是故障（12-03 14:05）：claims-risk 与 office 两个 60s 调度器每分钟对**全部** active 员工各做一次 `runtime.reconcile`，每次新建员工连接 SIGNIN、查完即关；日志里的 `session disconnected` 是我们主动关连接触发的。按员工计每分钟 2–10 次，全站每分钟约 40+ 次连接开关，成批出现在每分钟固定几秒。不注册 LIVE，与风暴无关。优化方向（低优先级）：对账前先用 root 查是否有 pending/过期 lease，没有就不开员工会话。
4. ~~会议存证封存失败重试~~ → 已查明并修复（#411 记原因、#412 放弃永久失败）：3 个任务的工作区库已删除，1 个任务的会议/名册记录已删除。
5. 运维访问：本机 `~/.ssh/config` 中 129.146.179.37 条目绑的 `sck-deploy-ed25519` 无权限，可用的是 `id_servers_ed25519`（ubuntu）。

## 风暴来源（12-03 14:30 查明）

- `/rpc` 连接日志显示 `https://company.maplayer.top`（公司运营系统老板端，连同一个生产 SurrealDB 的 `company/main`）浏览器连接每条 101.5–103.5s 断开、约 3s 后重连，每条约 1.4MB 下行。
- 原因：surrealdb.js 2.2.2 默认 ping 30s、pong 超时 10s；跨洋弱网下 pong 排在 LIVE 推送与大读之后超过 10s，第 90s 的 ping 超时即关连接；重连后全量重读并重新注册 22 张表 LIVE，循环不止。
- 时间吻合：surreal-ck-operations v0.13.90（引入"22 表并行 LIVE 订阅"）提交于 06:58 UTC，风暴始于 07:00:19 UTC。
- 修复：surreal-ck-operations #2328 → v0.13.92（`pongTimeout` 60s），15:12 发布，线上 bundle 已确认 `pongTimeout=60000`；已打开的老板端页面需刷新才生效（15:25 仍在旧循环）。
- 发布 0.13.92 时公司库迁移（重放 schema，重建 4 个 OVERWRITE 索引）首次 14 分钟后连接关闭失败、重跑 11 分钟成功；0.13.91 同一步骤只用 43 秒，是数据库 DDL / 索引构建变慢的又一个信号。
- 根治方案：`2026-12-03-fork-fix-plan.md`。

## 22:30 追记：SurrealDB 容器内存上限过低

- 18:11:41 SurrealDB 被 memcg OOM 杀掉（限额 2560m，failcnt 5,877,805，即长期贴着上限回收内存），systemd 5s 后拉起。
- 18:00–18:56 节点注册更新多次超时 60s，随后 "this node's heartbeat has lapsed"，服务端主动断开 RPC 连接。
- 同期公司控制台（v0.13.92，pongTimeout 60s）仍每约 131s 断线一次：不是网络慢，是数据库在内存压力下 60s 内回不了 ping。
- 22:28 SurrealDB 内存 2.26GB / 2.5GB（84%）。处置：在线把容器 cgroup `container/memory.max` 调到 6GiB（不重启），并把 `/etc/systemd/system/surrealdb.service.d/99-sck-tikv-251.conf` 的 `--memory/--memory-swap` 改为 6144m 持久化（备份 `/root/99-sck-tikv-251.conf.bak-20261203`），daemon-reload。
- 主机 24GB：TiKV store 6G + SurrealDB 6G + 其余，空闲约 16GB。
- 跟进：该 drop-in 不在仓库里，下次 fork 升级切换（surrealdb-upgrade 工作流）要确认沿用 6144m；SurrealDB 内存为何涨到 2.5GB（LIVE 订阅数、缓存）待查。
