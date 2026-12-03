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

## 修复建议

1. **fork（根因级）**：LIVE 注册不应走配额写入栅栏（与 KILL 同列为免栅栏）；TiKV 后端 `!qm` 栅栏改为不写热点键的方式（或加锁读而非 put_compare）；tikv-client 首次心跳应早于锁 TTL（或提高初始 TTL）。
2. **可观测性**：Caddy 对 `/rpc` 开启只记连接（不记查询）的访问日志；journald 给 surrealdb 单独限流，避免 4GB 被一小时日志冲掉。
3. **应用侧**：配额 worker 5 个环路错开 tick，减少 `_system` 写冲突；web 端 LIVE 失败时加退避，避免重连风暴。
2. **TiKV 实际内存远超 memory-usage-limit**：anon 3.5GB vs 限制 1GB，OOM 由 `sst_import_misc` 触发。
3. **虚拟员工会话抖动**（与风暴无关的既有问题）：ws_719b4fc1320c 的员工每 1–2 秒 registered → session disconnected → closed，全天约 1,000–2,500 次/小时。
4. **会议存证封存失败重试**（既有问题）：4 个任务每 30 秒失败重试，约 400–480 次/小时。
5. 运维访问：本机 `~/.ssh/config` 中 129.146.179.37 条目绑的 `sck-deploy-ed25519` 无权限，可用的是 `id_servers_ed25519`（ubuntu）。
