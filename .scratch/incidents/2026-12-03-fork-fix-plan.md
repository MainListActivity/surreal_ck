# 方案：fork 侧根治 LIVE 注册冲突与 `!qm` 热点（12-03 事故跟进）

状态：待实施。对应事故记录 `2026-12-03-tikv-txn-heartbeat-storm.md`。
生产镜像：`surrealdb-native-quota@sha256:f4c2d3a7…`，源码 `f9a94e3a`（4.0.1-native-quota.2）；fork `origin/main` 已领先 26 个提交，以下三处在 main 上都还没改。

## 问题回顾

1. **LIVE 注册要过配额写入栅栏。** `executor.rs` 的 `bypass_quota_fence` 只豁免 USE / SHOW / KILL。LIVE 也要调用 `ensure_writable()`，读所在库的 `!qm`，所以会和同库写事务的锁相撞。
2. **TiKV 后端的写栅栏在 `!qm` 上制造热点。** `shared_locked_reads() = false`，于是每个带配额的业务写事务，提交时都对所在库的 `!qm` 做一次 `put_compare_key`。同一个库的写事务两两冲突，乐观事务下只有一个能提交。`_system` 库里，配额 worker 的五个循环就互相冲突。
3. **锁 TTL 比首次心跳短。** surrealdb-tikv-client 0.5.0 的锁初始 TTL 是 3s（`DEFAULT_LOCK_TTL`），首次心跳却在 10s（`MAX_TTL/2`）。提交超过 3s，锁就会被别的事务或锁清理当成过期回滚，原事务以 `TxnLockNotFound` 失败，第 10s 的心跳再报 `TxnNotFound`。TiKV 一慢，这三点叠加就会形成正反馈。

## 改动

### A. LIVE 豁免配额栅栏（小改动，先做）

- 在 `bypass_quota_fence` 里加上 `TopLevelExpr::Live(_)`。
- 依据：配额模块（`datastore/src/quota.rs`、`exec/vm/quota.rs`）完全不涉及 LIVE。LIVE 只写节点级与表级的 live-query 注册键，不改变业务数据和用量。KILL 已经是豁免的，两者对称。
- 测试：加一条回归用例。库处于配额维护状态（`QuotaUsageNotReady`）时，LIVE 仍能注册，普通写入仍被拒。再加一条：并发写 `!qm` 时，LIVE 注册不再出现提交冲突（TiKV 集成测试）。

### B. 锁 TTL 与心跳对齐（小改动，先做）

- 方案一（首选）：在 `kvs-tikv` 的 `TransactionOptions` 里显式设置心跳间隔，并保证首次心跳早于锁 TTL。具体是 `heartbeat_option(HeartbeatOption::FixedTime(1s))`，用 1s 心跳覆盖 3s 的 TTL。
- 方案二：fork surrealdb-tikv-client，把 `DEFAULT_LOCK_TTL` 提高到 20s（与 `MAX_TTL` 一致），代价是崩溃留下的锁要等更久才释放。
- 先实测方案一：用 TiKV 测试集群注入 4–8s 提交延迟，确认不再出现 `TxnLockNotFound`；同时观察心跳 RPC 增加的开销，每个提交中的事务每秒多 1 次。

### C. `!qm` 栅栏不再写热点键（中等改动，单独评审）

- 目标：业务写事务只需要"提交时如果 `!qm` 已被维护操作改动，就让我冲突"，不需要真的写 `!qm`。
- 做法：TiKV 后端支持带锁的共享读，也就是 `shared_locked_reads() = true` 的路径，改用 TiKV 的 `lock_keys` / `get_for_update` 语义。代价是要把事务切成悲观模式，或者对 `!qm` 走 `key_only` 锁。另一种做法：维护操作（rebuild / epoch 切换）改为写 `!qm` 并**升级代次**，业务事务只读不写，提交前在同一事务里再读一次比对代次（快照隔离下，读到的就是开始时的快照，需要配合 TiKV 的 `assertion` 或 `check_not_exists` 类断言）。
- 这一项需要先读 fork 的 native quota 设计文档，确认"维护操作与业务写必须互斥"的正确性要求，再选方案，并补并发正确性测试（rebuild 与业务写交错时，用量不丢不重）。

## 发布

按 `docs/runbooks/native-quota-release-cutover.md`：fork PR → 发布 receipt → 新镜像 digest → 更新 `SURREALDB_NATIVE_QUOTA_IMAGE` → 生产切换（会重启数据库，选低峰）。A、B 合成一个版本先发；C 单独一个版本。

## 验收

- 生产 `surrealdb` 日志 `While sending heartbeat` 与 TiKV `txn conflict (lock not found)` 降到接近 0。
- origin `_system` 上 `quota_worker_heartbeat` / `quota_sweep_cursor` 的 `!qm` 冲突错误降到接近 0。
- 公司库发布迁移（重放 schema、重建 4 个索引）回到 1 分钟以内（12-03 15:01 那次用了 11 分钟，14:44 那次 14 分钟后失败）。
