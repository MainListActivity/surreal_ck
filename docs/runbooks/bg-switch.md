# blue↔green switch 操作单（含 SOLE true/false 正式流程）

适用：生产已完成 adopt、处于蓝绿形态后的每一次换色/升级切换。首次 adopt 见 fork-e9593fb-cutover.md。

## 机制事实（演练机实证）

- **SOLE 稳态=true**：生产实测 false 代价大——空闲 CPU 1.90 对 0.76 核、kv_scan 3949 对 823 次/秒、
  25 表计数 546 对 97ms。稳态接流色必须 true。
- **切换窗口两色必须都 false**：true 模式跨事务复用目录缓存，另一节点的目录变更不可见——并行期 DDL 会分叉。
- 实现：模板第二个 EnvironmentFile `<色>.sole.env` 覆盖 unit.env 兜底（systemd 实证后者覆盖前者）；
  `sole-writer` 子命令优先走 c5a6 起的 `/_internal/catalog-mode` 运行时接口（POST 翻转即刻生效、
  不重启）；接口 404/缺失（旧镜像）才退回改写文件+重启（约 2s 服务中断）。
  运行时翻转后脚本立刻把 sole.env 启动参数写成同一值——接口只改内存，重启回落启动参数，
  不对齐会在机器重启后悄悄变回。POST 未拿到明确成功（HTTP 200 且快照 effective 与目标一致、
  转 false 还须 drained=true）脚本中止且不起另一色。
- `sole-writer <色> true` 只允许打在接流色上（双 true 是目录分叉风险，脚本硬拒绝）。
- switch 的 sole 门：任一色为 true 即中止；门读的是 podman inspect 容器运行值，不只是 sole.env 配置——配置与运行值不一致、或 service.d 下存在覆盖 ExecStart 的机制外 drop-in，同样中止。
- stop-old 自动恢复：旧色停掉后接流色自动回 true（重启约 2s，演练机实证容器内 env 生效）。

## 配置一致性约束（大值写入一致性约束）

- 写入侧：`SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE` 与 `SURREAL_TIKV_MUTATION_SIZE_LIMIT`
  必须同值，生产为 16777216（16MiB）。前者是 gRPC 编码上限；后者是 v3 引入的单 mutation 预检
  （默认 8MiB，不设会把 15MB 级单值写入打回——v3 上线前实测发现的回归点）。
- 读取侧：`SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE` 限制的是一次读回的整批数据，不是单个值，
  必须不小于「单值上限 × `SURREAL_EXPORT_BATCH_SIZE`」，取 167772160（160MiB，对应 16MiB × 8 加余量）。
  只设 16MiB 时，8 行合计超过 16MiB 就会让导出失败，整轮备份随之失败。
  不要用减小 `SURREAL_EXPORT_BATCH_SIZE` 代替：它同时决定备份里每条 INSERT 的行数，
  实测每批 1 行时恢复慢近 7 倍。
- configure 生成器对写入侧两项按 16777216 兜底，共享 env-file 或 drop-in 显式值优先；
  对读取侧按 160MiB 下限处理，drop-in 里更小的显式值会被提高。
- 内存：最坏情况（4 个库同时导出连续的 16MiB 单值）数据库进程峰值实测约 4.2GB，容器上限须留足。
- TiKV 侧 `raft-entry-max-size` 必须不小于这个值（生产 32MB，留有 raft 开销余量）；
  调大 surreal 侧而不调 raft-entry，大值会在 raft 层被拒，故障形态更难读。

## v3（075ceac3）上线记录（2026-12-18，实证案例）

步骤按本操作单：rows 快照 → prepare blue（v3 镜像）→ 接流色 green 转 false → switch →
verify → stop-old（自动恢复 blue=true）→ 快照对比。结果：blue 接流并独占写入，
green（fcb44d9）停止留作回退；9MB/15MB 单值写读成功，17MB 被预检拒绝且报错写明
大小与上限（预检语义正确的实证）；行数快照对比无漂移。

**两次重启的原因（教训）**：green 转 false（21:32:52）与 stop-old 恢复 blue=true（21:38）都走了
重启路径，origin 断连约 3 秒（21:32:52–55）。不是二进制缺接口——fcb44d9 与 v3 都有
`/_internal/catalog-mode`（候选复验 features 与演练双重实证）；原因是主机部署脚本安装回执
122f3dde（#1074，14:20 +0800）早于 catalog-mode 运行时路径合入（#1053，15:08 +0800），
脚本里根本没有接口调用代码。**部署脚本版本与机制版本的错位本身就是故障源**——
切换前核对安装回执 commit 是否包含所需机制，应成为 preflight 的一部分。
重装 9e62dc8d 后 switch/stop-old/rollback 已走接口；手工 sole-writer 子命令走 smart
分派是后续提交（#1102）才生效的——9e62dc8d 不含此修复。生产装上含 #1102 的提交后
必须实测一次再纳入依赖：选一个不影响服务的 false→false 或接流色 true 翻转，
确认 journal 出现「运行时生效且启动参数已对齐（未重启）」且无容器重启记录。
**已在生产验证**（dba0b983，2026-12-18）：`sole-writer blue true --require-runtime` 输出
「运行时生效且启动参数已对齐（未重启）」，容器 StartedAt 前后不变。

**配置一致性实证**：SURREAL_TIKV_MUTATION_SIZE_LIMIT=16777216 在切换前加入共享 env-file
（v3 默认 8MiB 会把 15MB 单值打回——升级前不换二进制行为就退化的典型）；旧版 fcb44d9
忽略未知变量，共存无害。SHA256SUMS 覆盖度缺陷（5→19 行）由 c5a6 不重编译重发清单修复，
复核逐行一致后才放行——证据链完整性是上生产的前置门，不是事后补票。

## 第 0 段：安装/升级部署文件（一条命令）

```bash
# bootstrap：取安装器本身（<commit> 换为目标提交的完整 40 位 sha）
curl -fsSL "https://raw.githubusercontent.com/MainListActivity/surreal_ck/<commit>/scripts/deploy/sck-bg-install.sh" -o /tmp/sck-bg-install.sh
# 装齐全套：主脚本/configure/核对/行数/会议门 -> /usr/local/sbin，模板单元 -> systemd，自动 daemon-reload + 回执
sudo bash /tmp/sck-bg-install.sh <commit>
# 有维护者给的 sha256 清单时加 --expect-sha256 <清单文件> 逐件比对
```

升级模板单元后必须重生成两色 unit.env（旧版缺 SURREAL_BG_SOLE_WRITER 兜底行）：

```bash
cd /usr/local/sbin
sudo python3 surrealdb-bg-configure.py blue   --image "$(grep '^SURREAL_BG_IMAGE=' /etc/surrealdb/blue-green/blue.unit.env | cut -d= -f2-)"
sudo python3 surrealdb-bg-configure.py green  --image "$(grep '^SURREAL_BG_IMAGE=' /etc/surrealdb/blue-green/green.unit.env | cut -d= -f2-)"
```

## 第 0.5 段：从生产现状迁移到新机制（一次性，只重启一次）

生产现状：维护者曾用 `surrealdb-bg@blue.service.d/20-sole-writer.conf`（覆盖整条 ExecStart 的 drop-in）
把 blue 打成 true。该 drop-in 会让 sole.env 机制失真，必须先收敛：

```bash
# 1. 先写 sole.env=true（单元运行中，写文件不触发重启）
sudo bash /usr/local/sbin/surrealdb-bg-update.sh sole-writer blue true
#    若脚本因 drop-in 检测中止，直接手工写：
#    echo "SURREAL_BG_SOLE_WRITER=true" | sudo tee /etc/surrealdb/blue-green/blue.sole.env

# 2. 删除机制外 drop-in 并 daemon-reload
sudo rm -rf /etc/systemd/system/surrealdb-bg@blue.service.d
sudo systemctl daemon-reload

# 3. 只重启这一次：drop-in 移除与 sole.env 生效在同一重启内完成
sudo systemctl restart surrealdb-bg@blue.service
sleep 5
curl -fsS --max-time 5 http://127.0.0.1:18000/health && echo

# 4. 核对运行值仍是 true（podman inspect 容器实际环境）
podman inspect surrealdb-blue --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | grep SOLE \
  || sudo podman inspect surrealdb-blue --format '{{range .Config.Env}}{{println .}}{{end}}' | grep SOLE
# 预期: SURREAL_TIKV_SOLE_CATALOG_WRITER=true——若变 false 说明 sole.env 未生效，停止排查
```

判停：第 4 步运行值不是 true——不得继续，查 unit.env 是否有 SURREAL_BG_SOLE_WRITER 兜底行、
模板是否含 `EnvironmentFile=-/etc/surrealdb/blue-green/%i.sole.env`（旧模板没有，先重跑第 0 段安装）。

## 第 1 段：切换前（只读核对）

```bash
sudo bash /usr/local/sbin/surrealdb-bg-update.sh preflight
# 输出含 sole-writer 配置: blue=X green=Y——稳态预期：接流色 true、另一色 false
sudo python3 /usr/local/sbin/sck-rowcount-snapshot.py snap /root/rows-pre-switch.json
# 快照必须 0 错误退出，否则先解决再切
# 核对主机实际安装的提交：cat /var/lib/surrealdb-blue-green/install-receipt.json
# 与预期 commit 逐字一致——v3 夜的两次重启根因就是脚本版本与机制版本错位
# （回执 122f3dde 无 catalog-mode 代码而二进制有接口）。要求免重启时还需确认
# 回执提交包含手工 sole-writer smart 分派修复（见 v3 上线记录）。
```

要求免重启的切换：sole-writer 与 switch 加 `--require-runtime`——开启后 catalog-mode
探测只要不是 200（含 404、鉴权异常、超时）一律硬中止，不再退回重启路径。
探测不明确就重启违背免重启意图，宁停勿猜。

窗口条件照旧：活跃会议房间 0、无进行中发布、冻结窗口外、备份回执新鲜。

## 第 2 段：接流色转 false（约 2s 服务中断）

```bash
sudo bash /usr/local/sbin/surrealdb-bg-update.sh sole-writer <接流色> false
# 预期: sole-writer <色>=false 已生效（重启后 <端口> 健康）
```

## 第 3 段：prepare 新色（如换版本）+ switch

```bash
# 仅换版本时需要；同版本纯换色可跳过 prepare
sudo bash /usr/local/sbin/surrealdb-bg-update.sh prepare <新色> \
  --image <repo@sha256:digest> --expect-commit <40位提交>

sudo bash /usr/local/sbin/surrealdb-bg-update.sh switch <新色>
# sole 门：任一色 true 即中止——回到第 2 段核对
# 跟踪: tail -f /var/lib/surrealdb-blue-green/switch-*.log；完成后 verify
```

## 第 4 段：重叠核对（switch 独有的双色并行期）

```bash
# 两入口写入与 LIVE 互通、行数抽样——清单沿用重叠演练第 5 段
sudo bash /usr/local/sbin/surrealdb-bg-update.sh verify
```

## 第 5 段：stop-old（自动恢复新色 true）

```bash
sudo bash /usr/local/sbin/surrealdb-bg-update.sh stop-old <旧色>
# 脚本在停掉旧色后自动 sole-writer <新色> true 并确认重启后健康（约 2s 中断）
# 核对: grep SOLE /etc/surrealdb/blue-green/<新色>.sole.env 应为 true
```

stop-old 只在旧色连续 8 秒满足以下条件时停机：`draining=true`，且 WebSocket、待投递 LIVE、
在途 HTTP、未结束写事务、提交中事务、维护任务六项都返回整数 0。`null`（结果未知）、缺字段、
接口不可达都不算 0。等到上限（默认 120 秒）仍不满足就退出并写明卡在哪一项，旧色保留运行，
不会强停。例如客户端一直不读完大响应时，会报 `http_in_flight=1`；客户端读完或断开后重试即可。

从没有返回全部六项的版本换走时，自动停旧一定会被拒绝，这是预期行为：必须由维护者人工
核对后停机，再手工完成 stop-old 剩余的步骤（只让接流色自启、接流色恢复 `sole-writer true`）。

### 旧色没有返回维护任务计数时的人工核对

只在 stop-old 因缺字段拒绝时使用；返回全部六项的版本直接用 stop-old。

1. **先核对主机实际的任务间隔**，不要按默认值判断：

   ```bash
   sudo podman inspect surrealdb-<旧色> --format '{{range .Config.Env}}{{println .}}{{end}}' | grep _INTERVAL=
   # 生产的索引压缩、断点索引恢复、变更日志清理是 300s（引擎默认为 5s、30s、30s）
   ```

2. 其余各项（排空、连接、待发送字节、索引就绪、会议）先过，最后跑：

   ```bash
   sudo python3 -I scripts/ops/sck-old-db-idle-check.py <旧色端口>
   # 索引压缩间隔不是 300s 时加 COMPACTION_INTERVAL=<秒>（sudo 后面写：sudo COMPACTION_INTERVAL=5 python3 …）
   ```

   它会等索引压缩刚做完一次，再报「空闲」和可停机的秒数，一般 6 分钟内。退出码 1 是仍在忙，2 是无法确认，都不能停。
   库多时，任务每次只翻一页目录，「做到上限仍有剩余」是常态；判据是翻完一整圈且没有实际迁移，不是剩余次数为 0。

3. 在它给出的秒数内正常停止旧色（`systemctl stop`），**不要 `kill -9`**。预期几秒内退出，退出码 0。

4. 停后到新色 `/metrics` 核对任务已接手：`surrealdb_task_pass_total{lease="held",outcome="success"}` 从 0 变为正数。
   没有主动交出租约的命令，靠租约过期（间隔的 2 倍），加新色下一次检查（1 个间隔）：
   - `index_compaction`、`resume_index_builds`、`changefeed_gc`：间隔 300s 时最长约 15 分钟；
   - `reclaim_tombstones` 约 3 分钟，`live_query_gc` 约 90 秒，其余约 30 秒。
   空档只会让索引压缩晚一点做，不影响查询结果，也不必等它们全部接手才恢复 `sole-writer true`。超过 20 分钟仍没有接手，按异常排查。

## 第 6 段：切换后核对

```bash
sudo python3 /usr/local/sbin/sck-post-switch-check.py \
  --since "<切换开始时刻，如 2026-12-18 21:30:00>" \
  --rows-pre /root/rows-pre-switch.json
# 四段：S1 verify+接流色 catalog-mode effective（必须 true）；S2 origin error 按秒聚合
# （量化中断窗口，信息段）；S3 大值探针 1/9/15MB 写读一致、17MB 必须被预检拒绝；
# S4 rows 快照 diff。任一 FAIL 即非零退出。凭据从 /etc/surrealdb/surrealdb.env 读，不回显。
# 正常写入的表在 diff 里有差值属预期；其余表行数与主键指纹必须一致——判读在人。
```

## 判停与回退

| 时点 | 动作 |
| --- | --- |
| switch 中新色未就绪 | 流量未动，脚本自动停新色——查日志重来 |
| switch 后业务异常 | `rollback <旧色>`（旧色未停前） |
| stop-old 报「排空未确认」 | 旧色仍在运行、流量不变——处理列出的项后重试，不要直接 kill |
| stop-old 后异常 | 旧色镜像有 keep 标签仍在主机：prepare <旧色> + rollback |
| sole 翻转后端口不健康 | 脚本已硬中止——人工 journalctl 查新色单元 |
