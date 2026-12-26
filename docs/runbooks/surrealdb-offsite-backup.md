# SurrealDB 异地备份与隔离恢复

目标为每日一份可验证的异地归档，RPO ≤ 24 小时，数据库恢复与验证 RTO ≤ 4 小时。首次生产全量归档与异机演练的耗时已记录在下方回执。范围为同一实例的所有命名空间和数据库，包括 `_system`、各 workspace、`platform_content` 及同实例上的公司库。对象附件、会议存证文件、IdP、服务环境和签名材料需按各自的备份流程保护。

许可证签发和订单检查点使用[交付状态备份](self-host-delivery-backup.md)的独立对象前缀、保留规则和定时器。

## 设置与每日执行

1. 在独立故障域创建私有对象存储，启用服务端版本/留存策略。按前缀设置 35 天保留，覆盖最近 7 天每日点及四周以上恢复点。备份使用仅允许该前缀写入和回读的凭证，恢复使用独立只读凭证。关闭公开访问。
2. 在独立恢复环境生成专用 RSA 3072 位或更强的密钥和 X.509 证书。保留证书指纹及轮换记录。生产只持有公钥证书，私钥存入独立密码库，恢复时才经批准暂时取出。证书轮换后，旧私钥至少留到关联归档全部过期。
3. 在已有受限运维执行环境准备 OpenSSL、rclone、Python 3.10+ 和同版公司 fork。scratch 使用 0700，放在加密磁盘上，预留可容纳数据库逻辑导出、转换副本与归档的空间。数据库凭证用 0600 JSON 文件（`user`、`password`）；rclone 配置用 0600。路径由执行用户独占。
4. 复用现有运维定时框架每日执行。**方案 C（2026-12-16 起）：备份不需要任何写围栏**——每个库的逻辑导出是单事务一致快照，读写、LIVE、连接全程零中断，不停任何服务、不改 caddy、不动 iptables。定时框架负责锁与告警，退出失败进入运维告警。
5. 在窗口执行下列命令。把成功 JSON 放入独立受限回执存储。失败退出码非零，或者上一个核验成功的回执距现在超过 24 小时，均通过现有健康检查告警。脚本会回读异地对象并比较 SHA-256。禁止将 scratch、凭证或 SQL 日志加入上传清单。

生产 TiKV 实例使用 `--backend tikv`。脚本核对 `/capabilities` 报告的后端、认证状态和运行实例 Git SHA。回执中的 `backend` 与 `fork_sha` 记录本次操作连接的实例。省略 `--backend` 时按 RocksDB 校验。

```bash
python3 scripts/deploy/surrealdb-offsite-backup.py backup \
  --endpoint http://127.0.0.1:<port> --backend tikv --git-sha <source-fork-commit> \
  --credentials <root-json> --scratch <encrypted-private-scratch> \
  --certificate <recipient-cert> --rclone-config <private-rclone-config> \
  --remote offsite:<bucket>/surrealdb
```

导出复用受控逻辑搬迁器，并发 4 个库（宁可慢也不抢在线读流量）。**行数从导出内容本身统计**——清单与数据构造性一致；配额用量不在导出中（逻辑导出只含用户表），恢复时由 `REBUILD QUOTA IF NEEDED` 按数据重建，与恢复行严格一致。逐库执行「采集目录→导出→复核」：表级 DDL 漂移即重采重导（3 次为限），持续漂移判失败；导出期间新建的库不进本次备份（正确语义）；导出期间被删除/归档的库跳过并记入清单 `skipped`，不判失败。遇到无法恢复的 root 或 namespace 定义、不可重建的配额状态时停止，本次执行不记成功。定义中被导出机制隐藏的 access 签名密钥需要保管原密钥或制定重签会话计划。

新归档先用一级 gzip 压缩，再用 CMS AES-256-GCM 加密。恢复支持压缩归档及旧的未压缩归档，回执 SHA-256 仍校验密文对象。

## Namespace 只读身份登记（默认关闭）

异地备份可放行一个明确登记的身份：`main` 下 `sck_claims_viewer`，且角色必须恰好只有 `VIEWER`。备份目录下不存在登记文件时保持原行为。其它命名空间、其它用户名、任何额外角色，以及所有 namespace ACCESS 和其它未支持定义仍会使备份非零退出；校验发现问题不上传、不写成功回执，沿用备份单元的 `OnFailure`。迁移工具的普通导出、恢复目标校验和 root 目录规则不放宽。

登记文件是运维控制的非秘密策略，不是凭据，也不创建数据库用户。生产路径为 `/opt/surreal-ck-backup/backup-ns-viewer.allow`，若经批准启用，内容必须是单行 `main:sck_claims_viewer:VIEWER` 加换行，文件为 `root:root 0644`、不能是符号链接或硬链接；父目录均须由 root 持有且不可由组或其他用户写入。校验投影只使用用户名称和角色，不把认证元数据、密码哈希或该账号写进归档或回执。恢复到空目标时不会重建它；若确实需要，恢复完成后另行登记与授权。

**不要为了预演方便创建长期账号。** 在同一命名空间内，`VIEWER` 可读多个数据库，包括应用层行权限原本不开放的表；它只限制写权限，不限制可读数据范围。仅安装代码不等于登记或授予权限。若后来决定使用该例外，应由运维先批准具体用途，采用受限、短期的维护身份，凭据不交给任务执行端、不得写入日志，验收完撤销。确认只读时要重查合成行原值不变，不能只看 UPDATE HTTP 或语句状态。

### v1 人工安装与验收

不改 `sck-surrealdb-daily-backup`、定时器、写围栏或监控回执格式。选在备份窗口外，确认现有每日单元不在运行或启动中，先审阅发布提交的 `surrealdb-offsite-backup.py` 与 `surrealdb-tikv-transfer.py` 全文及 SHA-256；保留两份主机旧脚本。两个文件都装在原有 root 控制的 /opt/surreal-ck-backup 目录。先原子替换兼容旧调用的传输库，再原子替换入口脚本。用 `python3 -I -B /opt/surreal-ck-backup/surrealdb-offsite-backup.py --help` 只验证模块可加载，不启动备份。首阶段保持登记文件不存在，观察下一次已计划的备份成功、密文回读 SHA-256 匹配且落下新回执，不额外跑生产备份或负例。

若以后经批准登记，应先安装并核对策略文件，再由运维另行授权身份；只读回 NS 的用户名称和角色，不输出原始定义。下一次已计划的备份通过才算生产放行有效。回退前先由授权运维撤销该 NS 身份，再移除登记并恢复两份原始脚本（先恢复入口，再恢复库）；否则旧规则将正确拒绝备份。不要在窗口期间改登记或身份。

## 安装与升级（方案 C，2026-12-16 起）

主机安装用 `scripts/deploy/backup-window/sck-backup-v4-install.sh`，与下列五个文件放在同一目录
（`sck-surrealdb-daily-backup`、`surrealdb-offsite-backup.py`、`surrealdb-tikv-transfer.py`、
`surrealdb-upgrade.py`、`surrealdb-offsite-backup.service`）的 sha256 内嵌强制核验，CI 保证校验值与仓库一致。顺序：

```bash
sudo bash sck-backup-v4-install.sh preflight   # 只读核查（凭证 ubuntu:ubuntu 600、单元、依赖、payload）
sudo bash sck-backup-v4-install.sh install     # 原子安装 + systemd 单元 User=ubuntu + 保留 v1 回退包
sudo bash sck-backup-v4-install.sh measure     # 真实导出一次：报告耗时/字节，不上传，临时文件即删
sudo systemctl start surrealdb-offsite-backup.service   # 手动首备验证
```

回退：`sudo bash sck-backup-v4-install.sh rollback`——入口与 systemd 单元一并回退 v1
（v1 需 root 停起服务，单元 User=ubuntu 下必坏，两者不可分割）。

历史的 v2/方案 A 围栏编排已被生产否决并删除（原因见 `scripts/deploy/backup-window/README.md`）；
删除前生产一直运行 v1（停机约 185 秒）。本节的回执验收与告警链路不变：

1. **R2 回执落盘**：`/var/lib/surrealdb-offsite-backup-receipts/` 出现新的 `surrealdb-…cms.receipt.json`（0640 ubuntu），内容 sha256 与 R2 对象一致；同时 `/var/lib/surreal-ck-backup/receipts/` 的 `backup-<UTC>.json` + `latest.json` 更新。两者不能互相代替。
2. **在线影响**：方案 C 无围栏——备份期间读写、LIVE、连接应全程零中断；measure 的 `export_seconds` 供评估在线影响与窗口安排。

## 失败通知

每日备份失败时，`OnFailure=` 触发 oneshot 模板单元 `sck-ops-alert@<失败单元>.service`，由 `sck-ops-alert` 读取 `/etc/surreal-ck/server.env` 中与 server 相同的出口配置，发一条 `critical` 告警（`source: surreal-ck-host`）：

- **默认出口：公司系统**。`OPS_ALERT_COMPANY_URL` + `OPS_ALERT_COMPANY_KEY`（可选 `OPS_ALERT_COMPANY_NS/DB/ACCESS`，默认 `company` / `main` / `ops_alert_writer`），经 `/rpc` 以最小权限 RECORD access 登录后调用 `fn::ops_alert_report` 写 `ops_alert`，由公司系统的 `route:incident` 转成 incident 任务。
- **可选第二出口：webhook**。`OPS_ALERT_WEBHOOK_URL`（可选 `OPS_ALERT_WEBHOOK_SECRET`，签名格式同 server）。

全部未配置时 no-op；任一出口失败只写 journal（不含 URL 与凭证），不影响备份单元。文件在 `scripts/deploy/ops-alert/`。

告警 `detail` 自 2026-12-09 起携带 `failure_excerpt`：失败单元尾部 journal 的最后 4 行非空行（每行 ≤240 字符、总计 ≤800 字符，常见凭证模式遮蔽为 `[masked]`），用于在 ops_alert 里直接看到失败原因（如转换拒绝的具体行），不必先上主机查 journal。脱敏为尽力而为，单元 stderr 按约定本就不应输出密钥。

在生产主机按下列步骤安装（以 root 执行，不改备份脚本与定时器）：

```bash
# 1. 确认定时器触发的服务名，下文以 surrealdb-offsite-backup.service 为准；不同则改 drop-in 目录名。
systemctl show -p Unit surrealdb-offsite-backup.timer
# 2. 安装脚本与单元。
install -m 0755 -o root -g root scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
install -m 0644 -o root -g root scripts/deploy/ops-alert/sck-ops-alert@.service /etc/systemd/system/
install -d -m 0755 /etc/systemd/system/surrealdb-offsite-backup.service.d
install -m 0644 -o root -g root scripts/deploy/ops-alert/surrealdb-offsite-backup.service.d/10-ops-alert.conf \
  /etc/systemd/system/surrealdb-offsite-backup.service.d/
systemctl daemon-reload
# 3. 核对 drop-in 已生效（OnFailure= 应列出 sck-ops-alert@surrealdb-offsite-backup.service.service）。
systemctl show -p OnFailure surrealdb-offsite-backup.service
# 4. 演练告警链路：未配置出口时 journal 记「未配置运营告警出口…跳过」；配置后公司系统应出现一条 ops_alert / incident 任务。
systemctl start sck-ops-alert@surrealdb-offsite-backup.service.service
journalctl -u sck-ops-alert@surrealdb-offsite-backup.service.service -n 20
```

- 出口配置经 GitHub `production` Environment 的 `ORIGIN_ENV_OPS_ALERT_*` 随 origin 发布写入 `server.env`，主机脚本与 server 共用，不另存一份。`server.env` 须保持仅 root/服务用户可读。
- 其他主机定时任务要接同一出口时，复制该 drop-in 到对应 `<unit>.service.d/` 即可。
- 更新脚本时重复第 2 步；卸载时删除 drop-in 与模板单元后 `systemctl daemon-reload`。

## 恢复与演练

1. 启动同版且后端已认证的公司 fork，绑定独立主机的 loopback，使用**全新空存储**和 `--no-defaults`，以同名的临时 root 引导。只删除命名空间不等于空存储；root/system 节点注册不在命名空间内，TiKV 演练的每个来源和目标都必须重建空集群或使用从未写入的独立 keyspace。归档使用逻辑 SurrealQL，可跨认证后端恢复。异机 RocksDB 演练使用 `--backend rocksdb`，`--git-sha` 填写恢复目标运行的 Git SHA。演练实例与生产连接、身份系统、后台任务和流量隔离。TiKV 演练实例使用与生产 drop-in 相同的非敏感运行参数：`SURREAL_VM_QUANTUM=16`、`SURREAL_EXPORT_BATCH_SIZE=8`、`SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE=16777216`、明确的 `SURREAL_QUERY_TIMEOUT` / `SURREAL_TRANSACTION_TIMEOUT`，以及恢复窗口要求的 `SURREAL_QUOTA_WRITE_FENCE_DRAIN=true`。
2. 从独立备份回执取得对象名和 SHA-256。执行下列命令。恢复入口 `surrealdb-offsite-backup.py` 与同目录的 `surrealdb-tikv-transfer.py`、`surrealdb-upgrade.py` 必须来自同一当前仓库版本；若使用主机预装副本，先同步这三个文件，不能混用旧副本。脚本完整核对密文、解密认证标签和每库 SHA-256，再向空目标写入。目标初始 `QUERY_TIMEOUT` 必须与归档目录一致；脚本只在批量导入、全量验收和失败清理窗口临时解除该预算，并在命令返回前或清理后原样还原，不要手工省略或修改。若检测到被隐藏的 access 签名密钥，只有在接受轮换并完成重签准备后才传 `--allow-access-key-rotation`。
3. 复核 `_system` 工作区路由、代表 workspace 内容及索引、平台内容、公司库目录与记录数。抽查业务权限、OIDC/JWKS、原生配额行为和 LIVE 订阅。RECORD 会话必须做端到端验证而不能只抽查定义：在恢复目标上用一个既有 record access 用户执行真实 SIGNIN（密码或既有注册方式），并用该会话读取一行其有权读取的记录、确认其无权读取的行返回空——access 签名密钥经轮换或原密钥恢复后，只有真实登录才能把密钥链路验穿，目录与记录数对账覆盖不到这一层。写入开始后任何失败都会使命令非零退出；脚本会把已通过空目标检查的隔离目标清回空命名空间/默认目录。若清理本身报错或目标状态存疑，丢弃演练目标，保留独立证据与原归档，用新的空目标重试。正式恢复的流量切换另走批准流程。

### 恢复后开放写入前的强制步骤（方案 C）

方案 C 的归档是逐库一致快照，库间存在秒级时间差——恢复态等价于各库在不同时刻崩溃重启，
收敛依赖应用层既有机制。**正式恢复（非演练）接入流量前，必须按下列顺序完成并核对：**

1. **配额重建核验**：恢复脚本已对每库执行 `REBUILD QUOTA IF NEEDED`（用量从数据重建），
   复核方式是对照恢复核验输出（verify 全量快照比对通过即含配额状态一致）。若有个别库跳过，
   手工补 `REBUILD QUOTA IF NEEDED ON DATABASE <db>;` 并复核。
2. **成员对账**：启动 origin 后 reconciler 自动收敛 `_system.user_workspace_index` 与各工作区
   库内 user 表的漂移。接入流量前确认 reconciler 首轮跑完且日志无残留 drift 报告；
   未收敛前用户可能暂时看不到自己刚加入的工作区（不丢权限，索引修复后即恢复）。
3. **付款事件链核验**：付款事实链（provider_event_inbox → billing_event → entitlement）全部
   在 `_system` 单库内，单库快照自洽、不丢钱。未决的 provider 事件会由 Paddle 自动重发，
   inbox 幂等可安全重放；接入流量前核对 inbox 无积压未处理事件，必要时手工重放。
   退款/权益收紧最多晚几十秒生效（与生产 refresh 延迟同构），属可接受范围。
4. **开通中工作区核验**：恢复时处于 provisioning 中间态的工作区（`provisioning_stage`
   非 completed）由 saga checkpoint 机制续跑或补偿；逐个核对 `provisioning_stage` 非
   completed 的记录，确认续跑完成或按补偿路径清理。
5. 以上全部完成后，才按批准流程开放写入/切流量。

**导出期间被归档跳过的库**（清单 `skipped`）不在备份中——恢复后这些库不存在，
与「备份期间它们已被删除」的生产事实一致，不属于数据丢失。
4. 每月做一次异机全链路演练，核对备份时点、实际 RPO/RTO、访问审计和清理回执。

```bash
python3 scripts/deploy/surrealdb-offsite-backup.py restore \
  --endpoint http://127.0.0.1:<isolated-port> --backend <target-backend> --git-sha <target-fork-commit> \
  --credentials <isolated-root-json> --scratch <encrypted-private-scratch> \
  --certificate <recipient-cert> --key <private-key> \
  --rclone-config <read-only-rclone-config> --remote offsite:<bucket>/surrealdb \
  --object <object-from-receipt> --sha256 <digest-from-receipt> --confirm-isolated-target
```

## 首次生产备份与异机恢复

2026-11-27 UTC，生产 TiKV 在写围栏内完成首次全量加密异地备份。使用包含 [PR #332](https://github.com/MainListActivity/surreal_ck/pull/332) 的版本（`c92bea36`），以 R2 只读权限拉取同一密文，在 Mac 的空白隔离 RocksDB 实例完成恢复。两个命令均以退出码 `0` 结束。

| 项目 | 回执 |
| --- | --- |
| 密文对象 | `surrealdb-20261127T121836061943Z.cms`，202,381,029 字节（约 193 MiB） |
| 异地目的地与留存 | Cloudflare R2 `surreal-ck-offsite-backup/surrealdb/`，`expire-35d` 保留 35 天 |
| 加密与密钥 | gzip 后以 CMS AES-256-GCM 加密。RSA-3072 公钥证书指纹 `BB:A9:6F:57:59:DC:81:24:F8:EA:90:C2:47:04:1C:61:87:10:F4:E8:81:A0:13:D2:EB:14:16:FA:BF:99:E4:5E`。私钥以 `0600` 权限离线保管 |
| 密文 SHA-256 | R2 回读及恢复校验一致，`b7ca58316ae2edbe7d659dac38143d96dddeb0059e58ce16ade20f940be041e2` |
| 生产备份 | `status: ok`，`mode: backup`，`backend: tikv`，`fork_sha: 4a338150330d89f62c6a98d20ace7f8c6c2b48b4`，耗时 342.26 秒（约 5.7 分钟） |
| 隔离恢复 | `status: ok`，`mode: restore`，`backend: rocksdb`，`fork_sha: eab8473e4d4e9f0bfecde6013862ff18a7a676a9`，耗时 227.52 秒（约 3.8 分钟） |
| 全量对账 | 15 个 namespace / 72 个 database 全部通过。记录数、表结构、索引、事件及配额账本核对零差异 |
| 生产恢复与清理 | 解除围栏后，`l.maplayer.top/health`、`company.maplayer.top`、`www.maplayer.top` 均返回 200。演练临时库与目录已清理，`DRILL_CLEANED=true` |

### RPO、RTO 与每日调度

- 本次验证的恢复点对应归档标识 `2026-11-27T12:18:36.061943Z`，恢复后与该围栏快照的记录数及关键定义对账零差异。日常 RPO 目标为 ≤ 24 小时，待每日连续归档后按相邻成功回执的恢复点间隔实测。
- 实测全库恢复 RTO 为 227.52 秒，涵盖从 R2 拉取、校验、解密、导入及全库对账，达到 ≤ 4 小时目标。本次为隔离恢复计时，业务流量切换另行计时。该实测的恢复目标后端是 RocksDB，不代表 TiKV 恢复目标；TiKV 恢复耗时取决于逻辑导出字节数、行/事务形状、索引与目标 CPU/架构，不能由 TiKV 物理体积直接换算。
- 2026-11-27/28 已获老板授权在 VPS 部署并启用每日自动备份调度：`/usr/local/sbin/sck-surrealdb-daily-backup`（`flock` 互斥锁 + 自动写围栏与 `EXIT trap` 恢复）、`/usr/local/sbin/sck-surrealdb-backup-check`（校验 `latest.json` 状态与 `< 26h` 新鲜度，实测 `{"ok": true}`）、`surrealdb-offsite-backup.timer`（每日 `19:45:00 UTC`，已 `enabled/active waiting`），并通过 `surreal-ck-operations` PR `#2324` / `0.13.88` PR `#2325` 登记至 `landscape/company-landscape.json`。

## 隔离演练记录（合成数据）

2026-11-27 UTC 使用 `4.0.1-native-quota.1`（`eab8473e4d4e9f0bfecde6013862ff18a7a676a9`）运行两套临时 RocksDB，经 loopback S3 兼容存储完成上传回读和下载恢复。核对了两个命名空间中四个合成库的记录与唯一索引，密文中未出现样本标记，演练目录已清理。

归档 `surrealdb-20261127T082946337568Z.cms` 的 SHA-256 为 `81c62542902037c326c599441ea9f97a77cccdf1cc33a954bc283ac264615f29`。脚本备份耗时 0.66 秒，恢复耗时 0.43 秒。

## 12-04：fork 升级后备份静默失败

- 11-30 起生产升到 `4.0.1-native-quota.2`/`.3` 后，备份前的实例核验仍要求 `fork.release` 等于升级脚本的 `TARGET`（`.1`），每日 19:45 的备份连续 5 天失败（最后成功 11-29 19:47）。systemd 只记 `status=1`，Python 报错未进 journal。
- 修复：备份 / 迁移导出的稳态核验接受 `COMPATIBLE_RELEASES`（与 `shared/src/native-quota/compatibility.ts` 一致，测试核对），升级流程仍严格要求 `TARGET`。
- **每次新增兼容 fork 发布**（例如 `.5`），除 `compatibility.ts` 与两个 workflow 的 `IN(...)` 外，还要同步 `scripts/deploy/surrealdb-upgrade.py` 的 `COMPATIBLE_RELEASES`，并把新脚本装到主机 `/opt/surreal-ck-backup/`。
