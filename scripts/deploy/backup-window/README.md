# 备份窗口编排（不停机写围栏）

> **警告：本目录两套方案（v2 caddy 围栏、方案 A 纯 quiesce 屏障）当前都不得安装到生产。**
>
> **方案 A（`sck_backup_quiesce.py` + `sck-backup-v3-install.sh`，#1015）被生产实测否决（2026-12-16）**：
>
> 1. 生产 measure 实测屏障内时长 81–89 秒（两次），远超 20 秒硬上限——装上后每晚必败。隔离环境
>    的 10–11 秒不代表生产：生产数据库空闲时也有每秒约 3,200 次读取，导出被在线负载拖慢约 8 倍。
> 2. 设计缺陷（READY/ARMED 握手引入）：before-snapshot 移到屏障之前后，快照到屏障生效之间有
>    约 70 秒可正常写入。配额用量参与前后比对，此间任何写入（公司库心跳每分钟都有）都判备份
>    失败；counts 写入清单而 restore_bundle 恢复后拿它核对——即使备份「成功」恢复也会因行数
>    不符失败。
>
> 代码保留作参考，**不得装机**。替代方向为方案 C（无全局屏障、逐库一致快照）。
>
> v2（`sck_backup_window.py` caddy 围栏）从未在生产运行：12-09 安装因 atomic_write 权限事故
> 当天回退；生产至今运行 v1（停机约 185 秒）。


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

fork 实证（sck_inflight_boundary_test.py，**生产同版 fork .5+sha.34b789f56a49 + TiKV 后端**，CI 从生产 digest 镜像提取二进制、sha256 固定校验 PD/TiKV 二进制自举单节点集群）：

- HTTP /sql 与 WS 写：客户端断开后服务端取消执行，不提交（TiKV 后端）
- 超时真实终止超时写且不提交（504 Query timeout，精确 3.0s）
- 沉降窗口（超时+余量）后状态稳定，不再有新提交落地
- **退化场景**：TiKV SIGSTOP stall 8s 期间发起写→客户端断开→TiKV 恢复后无迟到提交——「已受理 COMMIT 是否有确定上界」的直接证据：单节点健康/退化 TiKV 上均未观察到撤回失效
- 提交延迟量级：千行批量提交秒级以内（余量 15s 覆盖一个数量级以上）
- 导出不受 query/transaction timeout 约束（451MB 导出 4.7s 完成于 3s 超时配置下，rocksdb 实证）——备份与超时配置无冲突

### 上界算术（2026-12-10 修正——原算术作废，v2 以 fork 屏障原语为放行前提）

**修正声明**：此前版本的算术（commit RPC 受 tikv client `request_timeout_secs` 10s 限定，settle 45 = 30+15）**经进一步源码阅读证伪**——tikv 后端自带 `WRITE_COMMIT_BOUND = 50s`（`kvs-tikv/src/lib.rs`：跨 region 两阶段提交的上界，RPC 层会重试，fork 级上界才是有效约束），且被放弃的 commit 由 fork 按 `ABANDONED_COMMIT_SETTLE = 30s` 继续追踪。最坏可见性时刻 = T_close + 事务超时 30s + 50s + 30s = **T_close + 110s**，固定 settle 窗口在数学上无法闭环。

**正确机制 fork 已内置**：完整的写屏障子系统（`core/src/kvs/write_barrier.rs`，为索引构建设计）——`LiveWrites` 按 epoch 计数全部在途写（开启计入、commit/cancel 返回计出），**被放弃的 commit 也在计数中保持 30s**（hold_commit）；epoch 围栏可在 commit 时拒止新写。这正是「已受理 COMMIT 有确定上界且可观测」的现成答案，但当前仅供索引构建内部使用，无用户面暴露。

**放行前提**：fork 暴露写静止原语（`SYSTEM QUIESCE WRITES`）后，备份编排改为事件驱动屏障等待，固定 settle 退役。完整方案（改什么/风险/验证）见 [fork-write-quiescence-proposal.md](fork-write-quiescence-proposal.md)。在此之前 v2 首跑暂停，v1 每晚停机备份一致性无回退。

## 写静止屏障编排（quiesce 模式）

入口传 `--quiesce-credentials` 即启用（当前入口默认启用）：连接清零后编排器经 loopback HTTP `/sql` 以 root 执行 `SYSTEM QUIESCE WRITES TIMEOUT 60s LEASE 900s`——屏障激活即拒一切新写 commit（含 hono loopback，数据库层是唯一真理点），等在途写（含被放弃 COMMIT 的追踪保持）归零后才返回，导出一致性由此事件驱动成立。要点：

- **fail-closed 全程**：fork 无此原语（语法错误）、凭证不可读、数据库不可达、屏障 TIMEOUT 到期未归零——任一失败围栏回滚、备份不执行。TIMEOUT 到期屏障保持激活（写仍被拒），绝不静默放开。
- **LEASE 自动过期**（900s）：编排器崩溃不会永久拒写；`SYSTEM UNQUIESCE WRITES` 幂等解除，unfence 时在 owner 启动与网络恢复之前执行。解除失败不阻断网络恢复（lease 兜底）但 unfence 非零退出驱动告警。
- **凭证不落地**：state.json 只存凭证文件路径，密码绝不写盘。
- **预检在围栏建立之前**：凭证可读性 + `INFO FOR ROOT` 连通性预检失败即快速失败，无围栏副作用。
- HTTP 客户端超时 = 屏障 TIMEOUT + 15s 余量——服务端计时才算数，客户端不得先放弃。
- quiesce 模式下固定沉降（`--settle-seconds`）不参与；无 quiesce 时 settle 路径保留为降级但不再用于首跑。

fork 执行器架构事实（仍然成立）：

1. **语句计算**严格包裹在 transaction-timeout 预算内（`common::time::timeout(left, execute)`），超时即 `txn.cancel()` 回滚
2. **普通写**的 commit 在查询 future 内联执行；客户端断开 → future 丢弃 → 事务取消（TiKV 实证：HTTP/WS 断开均不提交，WS 实证含握手完成证据）
3. **带 after-commit 等待的写** commit 在 detached task 运行——客户端断开**不撤回**（dot 生产复现的机制），结局判定受 `WRITE_COMMIT_BOUND` 约束，被放弃后由 `LiveWrites.hold_commit` 继续追踪 30s
4. **未配置超时时 `after_commit_bound` 返回 None——commit 无期限**：主机配置超时仍是前提（运行进程核验，非磁盘文本）

超时影响盘点：业务写/读毫秒级；AI 工具调用为多次小查询编排；唯二受影响候选是 migration 单事务与 REBUILD QUOTA——操作员值守可重试。导出不受超时约束：`Datastore::export` 是 kvs 层流式扫描不经执行器，与两后端实证一致。

## 窗口缩短

身份模型：编排器以 root 运行（围栏需要 caddy/iptables/systemctl）；备份进程经 su 以 ubuntu 运行（与 v1 一致），fork SHA 实时读 capabilities，回执三件套（backup-<UTC>.json + latest.json，ubuntu 0600）写 /var/lib/surreal-ck-backup/receipts/，锁与 v1 同路径。等价性由 sck_daily_backup_entry_test.py 契约固化。

`--notify-export-complete`：导出+一致性复核完成即写标记文件（/run/surreal-ck-backup/，0700 ubuntu，root 入口创建），编排器看到标记立即解除围栏——**加密与 R2 上传（占原窗口大半时长）在围栏外进行**。预期围栏时长从约 150s 降至导出耗时（10–30s 量级，实测以回执为准）。

**归档发布门（父进程显式放行）**：备份进程写完标记后不得自行发布——它必须等到编排器写入 `<标记>.approved` 放行文件（`--require-approval`）才继续加密上传。编排器仅在核验通过时放行：导出全程 canary 逐次明确被拒 + 首尾 epoch 令牌相等 + 屏障未失效；核验不通过（epoch 不连续、canary 失效、凭证首读失败）则放行文件永不写入、备份进程组被终止——**无放行即无正式对象、无可被巡检采信的成功回执**。凭证单读共享：编排器首读失败即 fail-closed 不备份（连围栏都不建立），读到的凭证贯穿 fence/抽测/核验全程，杜绝「首读失败、fence 重读成功」导致的验证静默跳过。

## 数据库写静止屏障（ALTER SYSTEM QUIESCE WRITES）

在途写终结由 fork 的写静止屏障事件驱动保证：激活即拒一切新写 commit（含 hono loopback——数据库层是唯一真理点），并等在途写（含被放弃 COMMIT 的 30s 追踪保持）归零才返回。固定沉降窗口算术已被 tikv WRITE_COMMIT_BOUND(50s)+ABANDONED_COMMIT_SETTLE(30s) 证伪（最坏可见性 T_close+110s），不再使用。屏障 TIMEOUT 到期未归零即 fail-closed（屏障保持激活、备份不执行）；LEASE 到期自动解除——编排器崩溃不会永久拒写。

**屏障连续性核验（epoch 双端 + canary 抽测）**：取得屏障 ≠ 屏障一直有效——LEASE 到期或被解除后写恢复。主判据是 fork 原语的激活令牌：`ALTER SYSTEM QUIESCE WRITES` 返回本次激活的 epoch（每次激活单调不同），屏障仍激活时重发幂等返回同一令牌。编排器在 fence 激活时捕获令牌、导出结束端（完成标记检测点、解围栏之前）重发核验——相等即证明同一屏障全程未断；不等、读不到或非整数令牌（fork 过旧）都 fail-closed 作废归档。辅助证据是 canary 抽测写入：导出全程每 2s 探测一笔（专用 `sck_backup_canary` 库，预检阶段在屏障激活前建立并写一行预热——数据库史上首写的 quota 引导不停留在 lease 内应答，预热后探测才享受快速拒绝），严格语义为**只有「明确被拒」才算屏障有效**：写落地是失效铁证，unknown/超时/传输错误同样不能证明屏障持续有效——两者都立即终止备份进程、归档作废、非零返回。探测执行结果而非自报状态——自报可能说谎，执行不能；解围栏后清理 canary 行。

## 成功条件的严格合取

备份进程退出码 0 本身不构成成功。`run` 仅在以下全部满足时返回 0，缺任何一项返回非零（receipt `invalidated` 字段说明）：

1. 备份进程退出码 0；
2. 导出完成标记出现（缺失即「导出+一致性复核完成」无证据）；
3. 备份 stdout 出现有效完成回执（status ok / mode backup / 64-hex sha256 / 归档名——回执是归档校验和的载体，缺失即归档不可信）；
4. quiesce 模式下导出全程 canary 写逐次明确被拒，且屏障 epoch 双端相等；
5. 核验通过后编排器写放行文件——归档发布（加密/上传/回执）仅在放行之后发生。

## 计时回执

`run` 输出一行 JSON：`fence_on`/`export_done`/`unfenced`/`backup_done`（单调秒）+ `backup_rc`。`unfenced - fence_on` 即用户可见写围栏时长，用于前后对比。

## 故障语义

- 任一步失败：已做步骤逆序回滚，备份不执行。
- 编排器崩溃/断电：状态文件 `state.json` 记录了所有已做步骤，`sck_backup_window.py unfence` 幂等恢复。
- hono 在围栏期间重启（发布激活）：迁移写入被围栏拒绝 → 启动失败 → 部署 fail-safe。备份窗口内不应发布。
- schema-drift-cli 等主机 CLI 同样装了写围栏补丁。

## 已知残留风险（诚实声明）

- post-export 复核抓不到 UPDATE-in-place：一致性完全依赖围栏真实性，四层覆盖+连接排空+在途写沉降是当前无 fork 变更下的最强保证。
- 在途写终结已改由数据库写静止屏障事件驱动保证（见上节）；屏障本身的正确性由 fork 契约测试覆盖（压测零迟到提交/超时 fail-closed/解除幂等/非 root 拒绝），canary 覆盖屏障有效期。
- 浏览器直连 WSS 的读在窗口内也 503（caddy 无法区分读/写）：已接受的降级，客户端应按 `Retry-After` 退避重连（配合 stream-restart 重连机制）。
- hono 侧若有绕过 SDK 原型补丁的写路径（直接 HTTP 调库）：grep 审计+测试兜底，目前无此路径。
