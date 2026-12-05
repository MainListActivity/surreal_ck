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

## 实施记录（12-03 22:40，分支 `fix/live-fence-tikv-heartbeat`，worktree `../surrealdb-live-fence`）

- A 落地时发现第二处：LIVE 注册调用 `bump_table_lives_cache` 改写表定义（只改 `cache_lives_ts`），`changed_definition_body` 把它当表定义变更走 `track_quota_catalog_key` → `ensure_writable_for_update()` + `bind_database()`，即**每个 LIVE 都对 `!qm` 取更新锁**。这才是 LIVE 与同库业务写冲突的主因（入口栅栏只是读）。
  - 改动：`datastore/src/tx.rs` 新增 `rewrites_only_live_cache_stamp(prior, val)`，两端都能解码且除 `cache_lives_ts` 外相同则不做配额跟踪。表数量、表类型不变，计费不受影响。
  - 入口 `bypass_quota_fence` 同时豁免 `TopLevelExpr::Live`。
  - 回归：`quota_rebuild_test::live_queries_register_and_kill_while_usage_maintenance_refuses_writes`（维护期 CREATE 被拒、LIVE/KILL 成功）。只改入口时该用例失败于第二处，补上后验证。
- B 落地：`kvs-tikv` 写事务 `heartbeat_option(FixedTime(1s))`。核对客户端：prewrite 的 TTL 是 `lock_ttl + elapsed`，即从加锁时算起 3s；心跳在 commit 开始时启动，1s 一次足以覆盖。

## 生产切换第一次失败（12-04 06:19–06:22 UTC，停机约 3 分钟）

- CI 自动触发的 candidate.290（digest `7576b8f1…`）是 **rocksdb** 构建（receipt `capability.storage_backend: rocksdb`），生产以 `tikv://` 启动时报 "The `tikv://` scheme is not enabled in this build"，systemd 反复重启失败。
- 06:22:42 把 drop-in digest 换回 `f4c2d3a7…`（candidate.281，`.2`）后恢复；origin 因启动门检查失败退出一次后自动重启，06:23 起 /health 200。备份在 `/root/99-sck-tikv-251.conf.bak-candidate281-*`。
- 漏检：切换前只核了 `version` 输出与 source sha，没核 `storage_backend`。11-30 的 281 是手动 dispatch `backend=tikv`。
- 06:23 手动 dispatch TiKV 构建：run 47280977899（`git_ref=f8c6ac5f…`, `backend=tikv`）。

## 生产切换完成（12-04 07:52 UTC）

- candidate.292（tikv，digest `9bba38aa0bb1f21263f1bd714b490691189d6f1d810ee4cc94935815325608be`，源码 f8c6ac5f，`.3`）。切换前核 receipt `storage_backend=tikv` + 以 `tikv://127.0.0.1:1` 起容器确认报 "PD cluster failed to respond"（即 tikv 编进去了）。DB 4 秒健康，origin 07:52:07 重启通过启动门。备份 `/root/99-sck-tikv-251.conf.bak-pre292-*`。
- 25 分钟对比（07:26–07:51 vs 07:53–08:18）：心跳错误 0/0、lock not found 0/0、DB ERROR 0/0、rpc 断开 0/0、内存 372MB/6GiB。
- `!qm` 冲突 2 → 12：13 条全部是 `_system` 的 `native_audit_sweep` claim 事务（30–60ms，可重试），与业务写/LIVE 无关，属 C 项（worker 间 `!qm` 热点）。重启后 25 分钟内偏高，06:22 那次重启后也出现同样的抬升；需继续观察是否回落。
- 待验：公司库发布迁移 <1 分钟（等下次带 schema 的发布）。

## `.4` 生产切换（12-04 22:41 UTC）

- 内容：#75（opt-in 写栅栏排空，`!qm` 不再被业务写）+ #76（`!qg` 改每事务 delta key、DELETE 锁收窄），均受 `SURREAL_QUOTA_WRITE_FENCE_DRAIN` 控制，**默认关**，本次只换镜像未开开关。
- candidate.303（tikv，digest `5ba0c62fe3e44c503eb1cd52ec183fb0380b28d3972086cd9c38f082ca5a9c59`，源码 da48181e）。切换前：receipt `storage_backend=tikv`、`version` = `.4+sha.da48181eaad4`、`tikv://127.0.0.1:1` 启动去连 PD；surreal_ck #435 已部署（兼容白名单含 `.4`）。drop-in 备份 `/root/99-sck-tikv-251.conf.bak-pre303-*`。
- 插曲：重启时遗留的已退出 `surrealdb` 容器占用名称，systemd 连续 6 次 125 失败；`podman rm -f` 后 2 秒健康。DB 不可用 22:41:07–22:41:51，origin 启动门失败自愈 22:41:54。
- 切换前先修复并补跑异地备份（见下）。
- 下一步：观察稳定后，择低峰在 drop-in 中开启 `SURREAL_QUOTA_WRITE_FENCE_DRAIN` 并重启；关开关前必须先重建（见 fork `doc/NATIVE_QUOTA_4_0_UPGRADE.md`）。

## 异地备份连续 5 天静默失败（12-04 发现并修复）

- 11-30 起每日 19:45 备份 exit 1：`check_server` 要求 `fork.release == .1`（升级脚本 TARGET），生产升 `.2` 后必败；Python 报错未进 journal。最后成功 11-29 19:47。
- 修复 #440（稳态核验接受 `COMPATIBLE_RELEASES`，测试核对与 compatibility.ts 一致）；22:38 装到主机并手动补跑：`surrealdb-20261204T223809926629Z.cms`，15 ns / 72 db，120.9s，R2 回读校验一致。
- 缺口：备份失败无告警。
- 25 分钟对比（22:10–22:35 vs 22:42–23:07）：DB 心跳 / lock not found / ERROR 均 0/0；origin `!qm` 冲突 16 → 8（开关未开，仍是旧栅栏路径）；DB 内存 502MB → 404MB；NRestarts 0。
- **开关计划**：`.4` 先浸泡约 20 小时，12-05 19:45 UTC 每日备份成功后立即按 fork `doc/NATIVE_QUOTA_4_0_UPGRADE.md`「single-node」流程开启：确认无其他写节点（`podman ps -a` 只有 surrealdb 在跑；staging/probe 容器均已退出）→ drop-in 加 `--env SURREAL_QUOTA_WRITE_FENCE_DRAIN=true` → 重启 → 核进程环境、测试库 create/delete、测试库 `REBUILD QUOTA ON DATABASE` 后用量=物理行数 → 25 分钟对比。
- **关闭代价**：不能只改变量重启（delta 不计入，用量偏低）；须先停全部业务写、对每个有配额策略的库（约 72 个）执行 `REBUILD QUOTA ON DATABASE <db>`（非 IF NEEDED），再关开关重启。回滚到 `.1`–`.3` 同样要求。

## 写栅栏排空开关开启（12-05 19:52 UTC）

- 前置：12-05 19:45 每日异地备份成功（19:47:17，`surrealdb-20261205T194505842973Z.cms`）；`podman ps -a` 仅 `surrealdb` 在跑（staging/probe 已退出），单写节点。
- 手写 drop-in `99-sck-tikv-251.conf` 加 `--env=SURREAL_QUOTA_WRITE_FENCE_DRAIN=true`（备份 `/root/99-sck-tikv-251.conf.bak-pre-drain-20261205T195203Z`），19:52:03 重启，19:52:06 DB 健康，origin 19:52:05 重启后 /health 200。容器 env 已确认。
- 测试库 `main/zz_fence_probe`（已删除）：开关前 `DEFINE QUOTA ... RULE cap FOR RECORD MATCH REGEX /probe.*/ LIMIT UNLIMITED` 后 used=4=物理行数；开关后增删再查 used=6=物理行数；`REBUILD QUOTA ON DATABASE` 后 epoch 1→2，used=6。
- 基线（19:19–19:44，避开 19:45 备份）：origin `!qm` 冲突 10、DB 心跳/lock not found/ERROR 均 0、内存 535MB。备份期间（19:46）出现 13 次 TxnNotFound 心跳错误（双份日志 26 行），与开关无关。
- **注意**：#465 的 drop-in 模板化迁移时，模板必须带上该开关；关闭开关或回滚到 `.1`–`.3` 前须停业务写并对每个有配额策略的库 `REBUILD QUOTA ON DATABASE`（非 IF NEEDED）。
- 25 分钟对比（19:19–19:44 vs 19:53–20:18）：origin `!qm` 冲突 10 → 0；DB 心跳 / lock not found / ERROR / conflict 均 0/0；origin 配额错误 0；DB 内存 535MB → 382MB；NRestarts 0。开关生效，C 项（`!qm` 热点）在生产上消除。
