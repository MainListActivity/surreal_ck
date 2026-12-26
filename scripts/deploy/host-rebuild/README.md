# 主机配置加密备份（host-config-backup）

重建必需的 A/B 类文件每日加密异地备份。设计细节见主机重建操作单。

## 与现有数据库备份监控的非干扰证明（item 7）

1. **对象名不误认**：`sck-backup-monitor`（backup-monitor.py）用完整匹配正则
   `surrealdb-([0-9]{8}T[0-9]{12}Z)\.cms`（带微秒 12 位）筛选数据库备份对象；
   本任务对象名 `host-config-%Y%m%dT%H%M%SZ.cms`（无微秒、前缀不同）**不匹配该正则**，
   不会被误认为数据库备份，也不会影响其新鲜度判断。
2. **回执不混淆**：监控筛选回执时同样先按对象名正则匹配，host-config 回执被跳过；
   反之类推——host-config 回执文件名也不含 `surrealdb-` 前缀。
3. **前缀隔离**：对象上传独立前缀 `host-config/`；数据库备份在 `surrealdb/`。
   桶保留策略按前缀设置（35 天）——**安装时需在对象存储控制台为 `host-config` 前缀
   加同样的生命周期规则**，这不属于脚本能力（操作单注明）。
4. **无删除路径**：仓库内无任何脚本按前缀清理异地对象（保留由桶生命周期负责），
   因此 host-config 对象不会被任何清理任务删除；数据库备份的清理也不触及该前缀。
   验证命令：`grep -rn "delete" scripts/deploy/backup-monitor.py scripts/deploy/backup-window/`——无异地对象删除逻辑。

## 安装（维护者在主机执行）

```bash
install -m 755 sck-host-config-backup.py /opt/surreal-ck-backup/
install -m 644 host-config-whitelist.txt /opt/surreal-ck-backup/
install -m 644 surreal-ck-host-config-backup.service surreal-ck-host-config-backup.timer \
  surreal-ck-host-config-drift.service surreal-ck-host-config-drift.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now surreal-ck-host-config-backup.timer surreal-ck-host-config-drift.timer
# 对象存储控制台：host-config 前缀加 35 天生命周期
# 首次手动验证：systemctl start surreal-ck-host-config-backup.service
```

## schema 符合性扫描（sck-schema-conformance.py）

只读、限速、id 游标分页、可中断续跑。生产量级实测推算的请求数：
- 每表：1 次 INFO TABLE + 1 次合并类型计数 + ceil(行数/200) 次游标扫描
- 6900 表 × 2 + 39 万行 ÷ 200 ≈ **1.6 万请求**；限速 4/秒约 **70 分钟**（另有超 2 秒自动降速与 2 小时总时长上限）

覆盖边界（如实）：ASSERT 只求值备案、record 不验目标表、array 元素类型不递归、嵌套字段 a.b / tags[*] 计入 fields_unchecked。

## 「真实导出试导入」路线评估（item 6）

**结论：可行，且它验证的是「能不能恢复」本身，比静态扫描更接近真实风险——建议作为独立的定期验证，扫描留作日常预警。**

- 依据：整机重建演练已实证导出→加密→解密→导入全链在隔离实例可行（4 分钟数据层）。
  试导入不需要等整机灾难：起第二个单机实例（rocksdb 或独立 tikv 命名空间），
  把每日备份直接 restore 进去，记录每库成败与失败语句类别。
- 它比扫描多验证的：导出格式本身可解析、多语句事务边界、quota 重建、access 密钥轮换分支。
  扫描比它多的：逐字段定位（试导入只知道哪条语句失败）、无恢复环境也能跑。
- 成本：恢复一个全量副本的存储与算力；390k 行规模估 10 分钟内。
  建议频率：每周一次而非每日；每日仍用扫描预警。
- 风险：试导入目标的凭证与网络隔离必须严格（fork 参数隔离已内建 --confirm-isolated-target）。


## 每周试导入（sck-trial-import.py）

验证「能否恢复」本身：逐库用与每日备份**同一段导出代码**（export_db_stable）导出，
把导出流经**与生产恢复同一的分块导入路径**（import_database_chunked，约 20MB/块逐块确认）
送进同镜像 digest 的一次性隔离实例（回环独立端口、一次性密码、--memory/--cpus 硬限）。
实例后端是**每次运行独享的临时 TiKV 集群**——rocksdb 在累计约 130MB 导入量处有服务端
死锁（三路对照+磁盘/tmpfs 双环境实证，fork 复现见 surrealdb/repro-import-stall/），
而生产恢复本来就是 TiKV：演练必须测同一个后端。集群 pd/tikv 二进制直接跑在服务 cgroup
（天然受 MemoryMax/CPU 约束、随服务停止被 cgroup 清理），数据目录在 RuntimeDirectory
tmpfs，结束即删，不落持久盘。整灌失败时换新实例逐语句回放，报出库名、语句序号和错误类别，
整轮不中止。

### 安全边界（硬约束）

- 不碰异地归档、不要解密私钥——导出直接来自生产实例，测的是备份同格式
- 隔离实例不落盘：TiKV 集群数据目录在 scratch tmpfs（systemd RuntimeDirectory），进程随服务
  cgroup 消亡，明文永不写持久盘；REMOVE NAMESPACE 只发给临时集群自己——它是库间清场手段，
  下一实例的「必须为空」检查独立复核，清不干净会中止报出而不是误判
- 容量口径：数据全部在 tikv tmpfs（导出体积 1-2 倍）+ pd/tikv 进程约 1GB——导出两倍余量超
  `--tikv-tmpfs-mb`（默认 5120）的库报 **skipped-too-large** 并告警——不硬灌、不逐条回放几十万条。
  实例进程内存固定小口径（`--instance-mem-mb` 默认 768）：分块导入内存有界，不再随库膨胀
- 脚本开头校验：trial 端口不在生产端口清单（默认 8000/18000/18001/8080）、实例必须为空，否则中止
- 与备份/维护互斥：surrealdb-offsite-backup.service active、维护栅栏文件存在，或换版期间蓝绿两个实例
  同时运行，即跳过并记录；运行途中出现则剩余库顺延。换版前先确认本服务没有在跑，它不会中断正在测的库
- 内存盘：单元启动时给 `/run/sck-trial-import` 单独挂 5GB tmpfs，结束后卸载，不占用 `/run` 的份额。
  启动前核对内存盘上限加各进程不超过 MemoryMax，且主机可用内存另留 `--host-reserve-mb`（默认 6144）
  给生产；不满足就不跑，报告写明原因并告警
- 空间：导入前按「导出体积 ×4 + 256MB」核对剩余（TiKV 数据约两倍，核对用的二次导出转换时存两份）。
  不够或写满时重建临时集群再试一次，仍不够则跳过该库并告警；报告的 `stage`、`size_mb`、`free_mb`
  写明在哪一步、当时导出多大、剩余多少
- 库间限速默认 10 秒（--db-pause）

### 安装（维护者在主机执行）

```bash
install -m 755 sck-trial-import.py /opt/surreal-ck-backup/
install -m 644 surreal-ck-trial-import.service surreal-ck-trial-import.timer /etc/systemd/system/
install -d -m 700 /var/lib/surreal-ck-trial-import
# TiKV 二进制（演练必备）：从 pingcap 发布取主机架构的 pd-server/tikv-server——
#   https://download.pingcap.org/tidb-community-server-v8.5.6-linux-amd64.tar.gz （x86_64）
#   arm64 机换 -linux-arm64.tar.gz；只需包内 bin/pd-server 与 bin/tikv-server 两个文件
install -d -m 755 /opt/surreal-ck-backup/tikv-bin
install -m 755 pd-server tikv-server /opt/surreal-ck-backup/tikv-bin/
systemctl daemon-reload && systemctl enable --now surreal-ck-trial-import.timer
# 先手动空跑一次确认：systemctl start surreal-ck-trial-import.service
# 只测一个库，结果写到单独的报告，不覆盖每周报告：
#   systemctl set-environment TRIAL_IMPORT_ARGS="--only main/platform_content --report /var/lib/surreal-ck-trial-import/only-report.json"
#   systemctl start surreal-ck-trial-import.service; systemctl unset-environment TRIAL_IMPORT_ARGS
journalctl -u surreal-ck-trial-import.service -n 50
```

镜像不写死：`--image auto`（默认）启动时从正在接流的容器解析——caddy 片段判接流色
（与 bg 脚本同一判据），恰一个 surrealdb-* 运行作兜底；tag 引用归一到 repo@digest。
换版自动跟随，`/etc/surreal-ck/trial-import.env` 不再需要 digest（文件可留空或删）。

### 运行语义（七点返修后）

- **stdout 逐行刷新**：每库结果一行 JSON 即出即见，`journalctl -fu` 可看进度
- **回放封顶**：整灌失败后的逐条回放只用于定位第一批失败——50 条失败或 5 分钟即停，
  报 `replay_truncated` 与「已定位部分失败」，不再几十万条空跑
- **导出单份**：restore 生成即删 raw，tmpfs 不同时存两份（曾 308+308MB 双占）
- **卷泄漏清零**：`--tmpfs /logs` 覆盖镜像声明卷，运行结束核验卷清单差集，泄漏即报告
- **流式回放**：分句逐块读取，内存占用为最大单条语句级而非整份导出
- **暂存残留**：启动即清上轮 tmp* 残留（SIGTERM 中途场景）
- **SIGTERM 语义**：捕获后清理容器以 0 退出——**人工 systemctl stop 不触发 OnFailure 告警**；
  真正的超时走内部时限 `--max-runtime`（默认 5.5h，须早于 TimeoutStartSec）到点非零退出；
  时限后到达的 SIGTERM 视为 systemd 超时补刀同样非零

### 结果语义与告警

- `ok`：全部库测过且导入行数一致；`partial`：有库未测（空间不足跳过或备份顺延）；`failures`：有库导入失败/行数不符
- 触发告警（退出非零→OnFailure）：导入失败、行数不符、**skipped-too-large**（大库超容器内存硬顶——扩 `--max-container-mem-mb` 或接受该库不覆盖）、**空间不足跳过**（资源配置失当，必须扩 MemoryMax 或清理）、**连续两周未测成同一库**（状态文件 `state.json` 记录每库最后测成的 ISO 周）、**内部时限到**
- 不告警只记录：备份/维护互斥导致的顺延（设计内行为）
- systemd 侧 MemoryMax 定径口径：**内存盘上限 + TiKV、pd、隔离实例的内存**。tmpfs 写入计入服务 cgroup，
  脚本逐库按 cgroup 真实余量复核，不足即跳过告警。演练实测：34MB 导出库在 MemoryMax=450M 下
  正确跳过（余量 292MB < 需求 324MB），600M 下完整导入 1350 行核对一致

### 预计总时长

导出是主要负载（与每日备份同源同速）。生产约 100 库：每日备份导出阶段实测耗时即基数，
每库再加容器启动+导入+拆除约 10-15 秒、库间限速 10 秒——**总计 ≈ 备份导出时长 + 35~50 分钟**。
建议排在备份完成后错峰执行（默认周日 05:30 UTC + 随机抖动）。连续失败或跳过会经
OnFailure 进 ops 告警链；跳过（互斥）以退出码 0 + 报告 reason=skipped 记录，不告警。

### 另一半：归档解密月检（维护者在持有私钥的机器执行，每月一次）

主机任务不覆盖「异地归档能否下载并解开」。每月在密钥机执行（不落明文）：

```bash
obj=$(rclone lsl offsite:surreal-ck-offsite-backup/ --include 'surrealdb-*.cms'       | sort -k2 | tail -1 | awk '{print $4}')
rclone cat "offsite:surreal-ck-offsite-backup/$obj"   | openssl cms -decrypt -binary -inform DER       -recip /path/to/backup-key.pem   | tee >(sha256sum | awk '{print $1}' > /tmp/plain.sha)   | tar -tzf - >/dev/null   && echo "PASS: $obj decrypts and tar structure complete"
# 独立核对：从主机回执目录（只读 scp 取回）抄出该对象记录的上传 sha256，
# 须等于 /tmp/plain.sha 的值：
#   scp <主机>:/var/lib/surrealdb-offsite-backup-receipts/ ./receipts/
#   python3 -c "import json,glob;print([json.load(open(f)).get('sha256') for f in glob.glob('receipts/*'+ '$obj' +'*')])"
```

通过标准：①openssl 退出 0 ②tar 能完整列出到末尾（流被截断时 tar 非零）
③管道算出的明文 sha256 与上传时记录的独立 sha256 一致。三条全过才算可信；
任一失败按「备份链失效」处理。明文只经管道，不落盘。
