# 备份窗口编排（不停机写围栏）

每日 19:45 UTC 异地备份的窗口编排。替代 v1「systemctl stop caddy/hono/owner」的全站停机方案。

## 不变量

备份一致性要求：**从逻辑导出开始到导出后一致性复核完成，数据库不得有任何写入提交**。否则归档是跨表/跨库撕裂的混合时点，恢复后会出现部分表新、部分表旧、配额账本与实际不符的不可预期状态。post-export 复核只覆盖目录/配额这类可观察变化，UPDATE-in-place 不留计数痕迹——因此围栏必须真实覆盖全部写入路径，而不是尽力而为。

## 围栏四层（写入全部关闭、读取保持服务）

1. **hono SDK 写围栏**：`/etc/surreal-ck/maintenance-fence.active` 标记文件存在时，hono 进程内 SurrealDB SDK 的写方法与含写关键字的 query 同步抛 `MaintenanceFencedError`，错误中间件统一映射为 `503 + Retry-After: 120`（code `maintenance-write-fenced`）。读查询原样通过。拾取延迟 ≤2s（探针缓存 TTL）。
2. **caddy 配置手术**：`data.maplayer.top` 最终 fallback 的 `reverse_proxy 127.0.0.1:8000` 替换为 `respond 503`（带 `Retry-After` 头）。**caddy 进程不停**——匿名页面、静态站、hono API 路由全部不受影响。`caddy validate` 先于 reload；失败即恢复原配置并中止。
3. **iptables/ip6tables DROP**：非 lo 的 TCP 8000 INPUT（comment `surreal-ck-backup-window-8000`），阻断公网直连数据库的一切新旧连接。
4. **owner 服务停止**：`sck-owner-*` 不经过 hono SDK 写围栏，停止并记录，unfence 恢复。不对公众服务，无用户可见影响。

连接排空校验：reload 后 `ss` 轮询（30s 上限）确认 8000 上无非 loopback 对端、无残留 caddy→8000 代理连接；hono/备份自身的 loopback 连接合法保留。校验失败即围栏失败、回滚、不执行备份（fail-closed）。

## 在途写沉降（settle）

「连接清零」≠「服务端事务已结束」（生产实证边界）：客户端断开后在途写可能在服务端继续执行。围栏生效杜绝新写之后，在途写的终结上界由 SurrealDB `--query-timeout` / `--transaction-timeout` 给出——因此**主机 drop-in 必须配置超时（默认 30s，渲染器已内置），编排器 `--settle-seconds` 必须 ≥ 超时 + 余量（当前 45 = 30 + 15）**。计时从「最后一道写入口确认关闭」（连接排空校验通过时刻）起算，**围栏步骤耗时不抵扣**；fenced=true 复用路径同样从复核通过起全程等待。运行时解析主机 drop-in 实际生效超时值校验（`effective_db_timeouts`）：读不到、缺失、为 0 或 settle 不足即 fail-closed 不备份。

fork 实证（sck_inflight_boundary_test.py，**生产同版 fork .4+sha.da48181e + TiKV 后端**，CI 从生产 digest 镜像提取二进制、sha256 固定校验 PD/TiKV 二进制自举单节点集群）：

- HTTP /sql 与 WS 写：客户端断开后服务端取消执行，不提交（TiKV 后端）
- 超时真实终止超时写且不提交（504 Query timeout，精确 3.0s）
- 沉降窗口（超时+余量）后状态稳定，不再有新提交落地
- **退化场景**：TiKV SIGSTOP stall 8s 期间发起写→客户端断开→TiKV 恢复后无迟到提交——「已受理 COMMIT 是否有确定上界」的直接证据：单节点健康/退化 TiKV 上均未观察到撤回失效
- 提交延迟量级：千行批量提交秒级以内（余量 15s 覆盖一个数量级以上）
- 导出不受 query/transaction timeout 约束（451MB 导出 4.7s 完成于 3s 超时配置下，rocksdb 实证）——备份与超时配置无冲突

### 上界算术（fork 源码级，da48181e 实证阅读）

fork 执行器架构决定了在途写的确定上界链：

1. **语句计算**严格包裹在 transaction-timeout 预算内（`common::time::timeout(left, execute)`），超时即 `txn.cancel()` 回滚——计算阶段无上界情形不存在
2. **普通写**（无 after-commit 等待）的 commit 在查询 future 内联执行；客户端断开 → future 丢弃 → 事务取消（分阶段断开实证：92% 进度点断开仍不提交）
3. **带 after-commit 等待的写**（索引构建等）commit 在 detached task 运行——客户端断开**不撤回**（这正是 dot 生产复现的机制），但仍受两层约束：tikv client `request_timeout_secs`（默认 10s）限定 commit RPC 时长；不确定态事务由 TiKV 锁 TTL 机制最终解决（TTL 过期回滚不可见）
4. **未配置超时时 `after_commit_bound` 返回 None——commit 无期限**。这从源码证明了「主机必须配置超时」不是加固而是前提

余量算术：写开始 T0 < T_close（写入口关闭）；commit 最晚在 T0+30s（超时）开始，RPC 最长 10s → 可见性上界 T0+40s < T_close+40s。settle 45s = 30 + 15，其中 15s 余量 = 10s（tikv request timeout）+ 5s 缓冲。**若主机调大 tikv request timeout 或 query/transaction timeout，settle 必须同步重算**（运行时校验只核对 fork 超时，tikv request timeout 为默认 10s 是算术前提）。

诚实声明：退化实验的 SIGSTOP 场景覆盖 stall 类退化（无迟到提交实证）；RPC 层重试是否叠加超出 request timeout 未实证，由 5s 缓冲与 TiKV TTL 回滚机制兜底。超时对长查询的影响盘点：业务写/读为毫秒级；AI 工具调用为多次小查询编排；唯二受影响候选是 migration 单事务与 REBUILD QUOTA 维护操作——两者均为操作员值守动作，命中超时即报错可重试。导出不受超时约束另有一重源码证据：`Datastore::export` 是 kvs 层流式扫描，不经执行器（超时强制执行点在执行器），与两后端实证一致。

## 窗口缩短

身份模型：编排器以 root 运行（围栏需要 caddy/iptables/systemctl）；备份进程经 su 以 ubuntu 运行（与 v1 一致），fork SHA 实时读 capabilities，回执三件套（backup-<UTC>.json + latest.json，ubuntu 0600）写 /var/lib/surreal-ck-backup/receipts/，锁与 v1 同路径。等价性由 sck_daily_backup_entry_test.py 契约固化。

`--notify-export-complete`：导出+一致性复核完成即写标记文件（/run/surreal-ck-backup/，0700 ubuntu，root 入口创建），编排器看到标记立即解除围栏——**加密与 R2 上传（占原窗口大半时长）在围栏外进行**。预期围栏时长从约 150s 降至导出耗时（10–30s 量级，实测以回执为准）。

## 计时回执

`run` 输出一行 JSON：`fence_on`/`export_done`/`unfenced`/`backup_done`（单调秒）+ `backup_rc`。`unfenced - fence_on` 即用户可见写围栏时长，用于前后对比。

## 故障语义

- 任一步失败：已做步骤逆序回滚，备份不执行。
- 编排器崩溃/断电：状态文件 `state.json` 记录了所有已做步骤，`sck_backup_window.py unfence` 幂等恢复。
- hono 在围栏期间重启（发布激活）：迁移写入被围栏拒绝 → 启动失败 → 部署 fail-safe。备份窗口内不应发布。
- schema-drift-cli 等主机 CLI 同样装了写围栏补丁。

## 已知残留风险（诚实声明）

- post-export 复核抓不到 UPDATE-in-place：一致性完全依赖围栏真实性，四层覆盖+连接排空+在途写沉降是当前无 fork 变更下的最强保证。
- 在途写取消/超时/退化语义已实证于生产同版 fork + TiKV 后端；commit-accepted 精确瞬间断开的窄竞态难以构造，由超时+余量双层覆盖（见上）。
- 浏览器直连 WSS 的读在窗口内也 503（caddy 无法区分读/写）：已接受的降级，客户端应按 `Retry-After` 退避重连（配合 stream-restart 重连机制）。
- hono 侧若有绕过 SDK 原型补丁的写路径（直接 HTTP 调库）：grep 审计+测试兜底，目前无此路径。
