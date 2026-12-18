# SurrealDB 存储高可用：PD / TiKV

SurrealDB 蓝绿切换只覆盖计算节点，不覆盖 TiKV/PD。当前单机各运行一个 PD 和 TiKV store，升级任一存储服务以及宿主机维护都需要停机窗口。

## 最低拓扑与容量

- **3 台独立故障域的机器**：每台一个 PD 成员和一个 TiKV store。PD 以 2/3 保持仲裁；TiKV 每个 region 配置 3 个有投票权的副本，每个故障域各一份，任一故障域离线时剩余 2/3。不能用同一台机器上的三个实例替代故障隔离。
- 若现有宿主可作为其中一个故障域且容量达标，**至少新增 2 台**；否则新建 3 台。需独立扩缩容时，PD 与 TiKV 可各用 3 台，总计 6 台，仍须按故障域分散。计算节点的容量与故障隔离单独计算；不应默认在一台现有的 4 核 / 23 GB 主机上同时承载两色计算节点和存储的满峰负载。
- 每个 store 的容量按**一份完整逻辑数据**外加索引、Raft 日志、压缩临时空间、增长和运维水位规划。三副本约需三份容量，不等同于三台均摊一份。验收一台离线后两台持续处理峰值读写时的 CPU、磁盘空间、IOPS、网络和 p95/p99；跨域 RTT 会影响提交时延。

## 单节点 TiKV 重启的实测代价（2026-12-18 生产）

在 12G 数据目录、store-pool-size=1、apply-pool-size=1、grpc-concurrency=2、CPUQuota=200% 的现役配置下，一次 `systemctl restart sck-tikv-store` 的实测时间线：

| 阶段 | 耗时 | 说明 |
| --- | --- | --- |
| 优雅停止 | ~21 秒 | graceful-shutdown-timeout=20s 期间仍在服务写入 |
| 进程退出到 Storage started | **2 分 46 秒** | TiKV 启动恢复（raft 日志回放/region 恢复），数据量越大越慢 |
| green 恢复写入 | 再 ~2 分钟 | 心跳 fence 30 秒失效后需重新记录心跳；恢复撞上 60 秒 cadence 的 lock cleanup 全键空间扫描（冷缓存下单次 244 秒）与重试风暴 |
| **全程不可用** | **约 5 分钟** | 演练机小数据量测不出此值，本表以生产实测为准 |

## raft-engine 瘦身后的一秒级重启（2026-12-18 生产二次实测）

当日下午应用 raft-engine 瘦身配置（`raft-log-gc-size-limit` 8MiB、`raft-log-gc-count-limit` 4096、
`purge-threshold` 512MiB、`graceful-shutdown-timeout` 0s）后的生产实测：

| 阶段 | 第一次重启（仍含 9G 历史日志） | 第二次重启（瘦身完成后） |
| --- | --- | --- |
| 停止 | 20.6s（旧进程按旧配置） | **0.4s** |
| raft 回放 | 113.5s | **185ms** |
| 健康恢复总计 | 164.5s | **0.9s** |
| green 写入恢复 | 30 秒内 | 立即，0 个 ERROR |

purge 在启动后 2 秒内执行（"purged 70 expired log files"），raft-engine 从 9097MB 降到
652MB 后稳定。**此后维护性重启 TiKV 是一秒级操作。**

**注意**：若 raft-engine 因故再涨到 G 级，瘦身后的首次重启仍要按字节回放（生产约 55MB/s）。
重启前检查：`sudo du -sm /var/lib/private/sck-tikv-store-retry2/raft-engine`——结果在
几百 MB 以内则重启是一秒级；若异常涨到 G 级，按上面的 3-5 分钟窗口规划。

教训与判停修正：

- 不要用演练机的秒级恢复外推生产；维护窗口按 **5-10 分钟**不可用规划。
- 60 秒判停线不适用启动恢复阶段：TiKV 已 active 且在加载时，回退只会重来一遍同样的启动。判停应改为「进程死亡/退出码异常/启动日志停止推进超过 5 分钟」才回退。
- 缩短路径的候选方向（待复盘结论）：raftstore/apply 池并行度、grpc-concurrency、lock cleanup 在重启后的扫描节奏。

**raft-log-gc 与三副本的互斥警告**：2026-12-18 的 raft-engine 瘦身把 `raft-log-gc-size-limit` 压到 8MiB、`raft-log-gc-count-limit` 压到 4096、`purge-threshold` 压到 512MiB——这套值只在**单节点**成立（压缩只删已 applied+persisted 的条目，单节点没有 follower 需要追日志）。扩成三副本前必须把 `raft-log-gc-size-limit` 调回 192MiB 级、`count-limit` 调回十万级，否则落后或重加入的 follower 会因日志已被压缩而频繁走 snapshot 全量拷贝；purge-threshold 也要随三副本的活水规模重新评估。

## 落地与滚动升级准入

1. 按目标云机器的实际故障域给 TiKV 标记拓扑并设置 placement；从 PD 确认所有 region 都有 3 个健康投票副本，且不共故障域。三个 PD endpoint 都交给运维；确认两色的 TiKV 客户端能从剩余 PD 建立/恢复连接。
2. 在非生产环境压测并轮流下线一个 PD、一台 TiKV store、一个共置故障域；持续检查业务读写、原生配额、PD 仲裁及 region leader 转移。验证备份可恢复；高可用不代替备份。
3. 每次只动一个成员或故障域，操作前后检查 PD、store、region 副本与 leader，等恢复健康后才动下一个。三台是仲裁下限：一台维护期间没有第二次故障余量；需要维护期间仍保持三副本，应先安排可接收副本的第四个故障域及余量。

## 月成本估算

共置三台的月总成本：

```text
Σ(每台实例月价 + 持久盘 GiB × 每 GiB 月价 + 额外 IOPS/吞吐月费)
+ 跨域复制实际 GiB × 每 GiB 跨域价
+ 备份 GiB × 每 GiB 月价 + 备份请求/下载费
+ 可选临时第 4 台、独立计算节点和监控的月费
```

独立 PD/TiKV 用同一公式，第一项按 6 台计算。月净增成本为新拓扑月总成本减去**确实退役**的现有资源月费；复用现有宿主时仅计它相对当前账单的新增成本。一次性迁移流量或双跑费用另计。

报价前需要填写：供应商、区域/可用区、实例规格及折扣 `[实例单价]`、当前逻辑数据与增长量 `[GiB]`、每盘规格和水位 `[容量、IOPS、吞吐及单价]`、高峰写入和预估实测复制流量 `[GiB/月及跨域单价]`、备份频率与保留期 `[GiB/月、请求及下载单价]`、`[现有月费]`，以及是否需要第 4 个故障域与独立计算节点。
