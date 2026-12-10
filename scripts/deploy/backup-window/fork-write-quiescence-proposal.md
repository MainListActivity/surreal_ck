# fork 写静默原语方案——备份导出的在途写终结证明

2026-12-10，回应 dot 复核 #699 第 3 点。证据引用生产同 sha fork 源码（da48181e，blobless 本地 checkout 实证阅读）。

## 问题重述

dot 放行条件二选一：(a) 证明「已受理的 COMMIT」在导出前要么已提交要么已取消（需可观测证据）；(b) 数据库侧屏障（拒写 + 确认活动事务为零）。当前实现的固定沉降窗口（settle 45s）无法满足，原因见下。

## 关键事实（fork 源码级，全部新发现）

### 1. fork 已有完整的写屏障子系统（`core/src/kvs/write_barrier.rs`，756 行）

为索引构建（DEFINE/REBUILD INDEX）设计，机制完备：

- **`LiveWrites`**（`datastore/src/triggers.rs`）：datastore 按 epoch 计数全部在途写事务——开启时计入、commit/cancel 返回后计出，快照获取前必已计入。
- **被放弃的 commit 也被计数**：`hold_commit` 把「调用方已放弃等待、结局未知」的 commit 继续在计数中保持 `ABANDONED_COMMIT_SETTLE`（**30 秒**）——「a wait that would pass it waits for it as for a commit still running」。这正是 dot 担心的迟到可见性问题，fork 作者已为索引构建场景解决过同一个问题。
- **写围栏**：`LiveWrites.fence`——epoch 低于围栏值的写事务**在 commit 时被拒绝**；屏障等待超 60s （`WRITE_BARRIER_WAIT`）仍在开启的事务被围栏拒止，防止一个长事务卡住所有等待。
- 单写者存储（`sole_writer`）上屏障 = 本地 LiveWrites 等待，无跨节点协议。

### 2. tikv 后端自带 commit 上界常量（`kvs-tikv/src/lib.rs`）

```rust
const WRITE_COMMIT_BOUND: Duration = Duration::from_secs(50);
```

「A TiKV commit is a two-phase commit across every region the transaction wrote, so a transaction of many thousands of keys outlasts the default bound」——50s 是 fork 给 commit 结局判定的上界，不是 tikv client 单次 RPC 的 10s（此前报告的相关说法据此修正：RPC 会重试，fork 级上界才是有效约束）。

### 3. 固定 settle 算术不成立（本轮自查发现的硬伤）

最坏可见性时刻 = T_close + 事务超时(30s) + WRITE_COMMIT_BOUND(50s) + ABANDONED_COMMIT_SETTLE(30s) = **T_close + 110s**，远超 settle 45s。即使调小超时也只是小幅改善——commit bound 与 abandoned settle 占主导。fork 自己的屏障算术（`exclude_after` = 30 + commit_bound + 30 + 10）证实同一量级。**结论：固定窗口方案在数学上无法闭环，必须用事件驱动的屏障等待**——这恰好是 fork 已有机制。

## 方案 A（推荐）：暴露屏障为维护原语

### 改什么（fork 侧，估计 200-400 行含测试）

1. **暴露静默等待**：新 SQL 语句（如 `SYSTEM QUIESCE WRITES TIMEOUT <duration>`）或 RPC method，语义：
   - 把 LiveWrites 的 epoch 围栏提升到当前 epoch——**此后开启的写事务在 commit 时被拒绝**（数据库侧拒写，dot 条件 (b) 的前半；网络围栏成为纵深防御而非承重墙）
   - 等待全部 epoch ≤ 当前的在途写（含被放弃 commit 的 30s 保持）计出——复用 `WriteBarrier::start/poll/done` 与 `local_writes_settled`
   - 返回 {quiesced: true, waited_ms} 或在调用方 timeout 到期时返回 {quiesced: false}
2. **解除**：`SYSTEM UNQUIESCE WRITES`（或带 lease 自动过期——lease 更安全：备份崩溃不永久拒写）
3. 仅限 root/owner 权限调用。

### 备份编排改造（本仓库）

```
fence（网络层，不变）→ 连接清零 → SYSTEM QUIESCE WRITES（带 lease）
→ 等待返回 quiesced=true（有界，超时即 fail-closed）
→ 导出 → SYSTEM UNQUIESCE → unfence
```

固定 settle 窗口退役为可选的第一重减损；quiesced=true 是导出的硬前置。

### 风险

- **对生产写路径的侵入**：围栏检查在 commit 路径上——但检查只是一次原子比较（`LiveWrites.fence` 已是现成的 per-commit 检查点，索引构建围栏已经走这条路），热路径成本近零。
- **lease 语义**：备份中断若 lease 不过期会永久拒写——必须带 lease 自动过期（如 20 分钟）+ unfence 时显式解除双保险。
- **长事务拒止误伤**：quiesce 期间开启的写 commit 时被拒——这正是目的（导出窗口内数据库层拒写）；业务侧表现与网络围栏相同（写失败可重试），错误消息需明确可识别。
- **migration/REBUILD 交互**：索引构建自身也用屏障——quiesce 期间并发的索引构建行为需定义（简单方案：互斥，先到者得）。

### 验证方式

1. fork 单测：quiesce 后新写 commit 被拒；在途写结束后 quiesced=true；被放弃 commit 在 30s 保持内仍阻塞 quiesce（可用 fork 的 `set_next_commit_applied_unknown` 测试钩子模拟——该钩子已存在于 triggers.rs）
2. 集成实证（本仓库 CI，TiKV 单节点 + 生产同 digest 镜像）：quiesce 中发起的写全部被拒且错误可识别；断开客户端的在途写不阻塞最终 quiesce；导出期间零写入落地
3. 主机验收：与现行 fence/unfence 验收合并

## 方案 B（备选，不推荐首轮做）：快照一致导出

让 `Datastore::export` 在单一 MVCC 快照 ts 上完成全量扫描——正确性不再依赖静默。改动更深（跨 namespace 顺序导出的 ts 固定、大导出与 TiKV GC lifetime 的交互、changefeed/版本戳语义），风险明显高于方案 A；但它是长期正确性方向，方案 A 落地后可再评估。

## 构建与验证基础设施

fork 构建在 CI 或 Devin 云机器运行（用户要求，本机不构建）。fork 仓库已有完整测试体系（language-tests、kvs tests）；新原语的测试随 fork PR 一并提交，本仓库的集成实证复用现有 `sck_inflight_boundary_test.py` 床（PD+TiKV 单节点自举已就绪）。

## 时间线建议

方案 A 落地前，v2 首跑维持暂停（v1 每晚 168s 停机备份照常，一致性无回退）。fork 改动是唯一的阻塞项；本仓库侧的编排改造与测试可以并行准备（TDD，mock quiesce 响应）。
