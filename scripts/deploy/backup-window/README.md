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

「连接清零」≠「服务端事务已结束」（生产实证边界）：客户端断开后在途写可能在服务端继续执行。围栏生效杜绝新写之后，在途写的终结上界由 SurrealDB `--query-timeout` / `--transaction-timeout` 给出——因此**主机 drop-in 必须配置超时（默认 30s，渲染器已内置），编排器 `--settle-seconds` 必须 ≥ 超时 + 余量（当前 45 = 30 + 15）**。沉降窗口从围栏开始计时，围栏各步骤耗时可抵扣。fork 二进制实证（sck_inflight_boundary_test.py，CI 从生产同 digest 镜像提取二进制运行）：

- HTTP /sql 与 WS 写：客户端断开后服务端取消执行，不提交（rocksdb 后端）
- 超时真实终止超时写且不提交（`Query timeout`）
- 沉降窗口（超时+余量）后状态稳定，不再有新提交落地
- 导出不受 query/transaction timeout 约束（451MB 导出 4.7s 完成于 3s 超时配置下）——备份与超时配置无冲突

诚实声明：以上语义在 rocksdb 后端实证；生产为 tikv 后端，主机验收须包含同语义复核（主机验收节）。超时对长查询的影响盘点：业务写/读为毫秒级；AI 工具调用为多次小查询编排；唯二受影响候选是 migration 单事务与 REBUILD QUOTA 维护操作——两者均为操作员值守动作，命中超时即报错可重试。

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
- 在途写取消语义实证于 rocksdb 后端；tikv 后端以主机验收为准，若 tikv 断开不取消，超时+沉降仍保证终结上界（设计不依赖取消语义）。
- 浏览器直连 WSS 的读在窗口内也 503（caddy 无法区分读/写）：已接受的降级，客户端应按 `Retry-After` 退避重连（配合 stream-restart 重连机制）。
- hono 侧若有绕过 SDK 原型补丁的写路径（直接 HTTP 调库）：grep 审计+测试兜底，目前无此路径。
