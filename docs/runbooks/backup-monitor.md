# 两路异地备份监控：新鲜度与每周异地回读

**此监控不创建备份，也不等于恢复演练。** 它验证两路已经产生的备份：数据库的加密逻辑归档，以及会议存证的已封存密文归档。以受信任的本地成功回执为对照，逐路判定；R2 自报的摘要、对象列表、文件修改时间和 timer 的 active 状态都不是成功备份的依据。参见[数据库备份](surrealdb-offsite-backup.md)和[存证备份](meeting-evidence-offsite-backup.md)。

| 检查 | 定时（UTC） | 证明范围 |
| --- | --- | --- |
| 新鲜度 | 每小时第 25 分 | 最新成功恢复点是否超过 26 小时；这是告警阈值，不是把数据库的 24 小时 RPO 放宽至 26 小时。 |
| 异地 SHA-256 | 周日 06:25 | 完整下载选中对象的密文字节以核对受信回执；不解密，不写回，不宣称整个历史或数据库恢复经过验证。 |

两个 timer 均设置 `Persistent=true` 以便恢复运行后补一次。机器长时离线或监控自身没启动时无法主动报错，因此公司值班还应核查两路调度是否实际运行；不要把补跑记作准时执行。

## 准备输入和身份（仅 root 在批准的主机操作）

- 旧数据库备份只在 stdout 打成功 JSON，连恢复也会打印成功；巡检不读 journal 当回执。本版生产者新增 `--receipt-dir`，仅 backup 在上传及完整回读匹配后原子落盘。先给真实生产者配置持久目录，并等待生成首份新格式回执；绝不从 R2 列表、restore 输出或手写时间戳补造。
- 会议存证读取真实 custody 回执（D51 默认根盘 `/var/lib/surreal-ck-meeting-evidence-custody`）。不使用待封存数据、删除栅栏、保留名或裸归档作为成功信号；不把完整回执、内部路径、scope 或 roots 发进告警。回执写明 `complete: false`（有不认识的文件没有备份）时，对象核对照常进行，结果按 `backup_failed` 告警。
- root 为监控准备**单独的只读** rclone 配置，只允许读取这两路指定前缀所需操作。监控不沿用 D51 备份单元的共享读写凭据；没有只读授权时不要按可验收处理。公司告警凭据应只指向批准的公司出口，禁止老板/个人通道。源配置文件 root:root 0600、父目录 0700，使用 systemd `LoadCredential`；不把内容放在命令行、unit、journal、shell history 或仓库。不输出配置，不复制备份生产者的 DB 管理身份、解密密钥或会议签名材料。
- 监控以 ubuntu 运行以便读取既有 0700 回执目录。单元只读挂载宿主文件系统，仅给本次检查的私有 scratch 写权限。不要放宽回执目录的权限或把文件改成全机可读来排错。

## 安装（仅 root；未执行即未安装）

从同一核准发布提交安装监控、支持 `--backup-check` 的告警 helper 和支持 `--receipt-dir` 的 DB 备份程序；保留现网 DB helper 的相邻依赖与现有调用参数。先查数据库定时器实际调用的 unit、包装脚本与运行用户。不要将含敏感参数的完整 unit/环境输出粘贴进工单。

```sh
# 在已核准源码树中以 root 执行；其他生产者用户须先完成下文部署审核。
case "${DB_BACKUP_USER:?须先核实生产备份身份}" in root|ubuntu) ;; *) exit 1;; esac
umask 077
install -d -o "${DB_BACKUP_USER:?须先核对生产备份运行用户}" -g ubuntu -m 2750 /var/lib/surrealdb-offsite-backup-receipts
install -d -o root -g root -m 0700 /etc/surreal-ck-backup-monitor
install -o root -g root -m 0600 "${READONLY_MONITOR_RCLONE_CONFIG:?}" /etc/surreal-ck-backup-monitor/rclone.conf
install -o root -g root -m 0600 "${COMPANY_ONLY_ALERT_CONFIG:?}" /etc/surreal-ck-backup-monitor/ops-alert.env
# 这必须是真实现网脚本的已核准绝对路径，不是猜测或新的备份入口。
test -f "${DB_BACKUP_SCRIPT:?请核实真实数据库备份程序路径}"
test ! -L "$DB_BACKUP_SCRIPT"
install -m 0755 scripts/deploy/surrealdb-offsite-backup.py "$DB_BACKUP_SCRIPT"
install -m 0755 scripts/deploy/backup-monitor.py /usr/local/sbin/sck-backup-monitor
install -m 0755 scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
install -m 0644 scripts/deploy/backup-monitor/*.service scripts/deploy/backup-monitor/*.timer /etc/systemd/system/
```

1. 在数据库备份的真实 `backup` 调用增加 `--receipt-dir /var/lib/surrealdb-offsite-backup-receipts`，其他参数和安全围栏保持不变；如生产者 unit 使用 `ProtectSystem=strict`，仅加入该目录写权限。由生产者在上传、完整回读及摘要一致后才创建 0640 的回执；核对其属组 ubuntu、无 group write。监控仅接受 root 或 ubuntu 所有的回执目录；若实际 DB 生产者为其他用户，先暂停安装，由 root 审核部署身份、目录属主及受限 ACL，确认生产者能写、ubuntu 仅能读，且符合程序目录校验，再继续；禁止放宽全局权限。DB 回执文件名形如 `surrealdb-…cms.receipt.json`；源与监控的 remote 别名可不同，但桶和前缀必须完全匹配。等下一次正常成功，或由 root 在原维护窗口按原规程启动一次正常备份。不要用重定向 stdout 覆盖生产者新的原子写入，也不要把返回码 0、恢复、R2 时间或旧回执补签为新备份。
2. 在 root:root 0600 的 `/etc/surreal-ck-backup-monitor/monitor.env` 写入两条**非密**变量（下列 `monitor-ro` 仅为只读配置中已存在的别名，按实调整）：

   ```ini
   DB_BACKUP_MONITOR_REMOTE=monitor-ro:surreal-ck-offsite-backup/surrealdb
   MEETING_BACKUP_MONITOR_REMOTE=monitor-ro:surreal-ck-offsite-backup/meeting-evidence
   ```

   只读身份须能在指定前缀中按确切名称列出对象并获取它（List/Get/Head），无需桶写权限。没有按前缀授权的已批准机制时，可使用仅该私有桶的 Object Read Only（桶内其他前缀也只读；接受此范围由 root 决定）；禁止授予删除、上传或桶级管理权限。旧版 rclone 在读取对象时除 HEAD/GET 也会列该前缀，单放行 GET 会造成假失败。新鲜度用受限的 `lsjson` 精确匹配回执指向的对象，不下载；每周校验再用 `rclone cat` 读完整密文比对 SHA。若恢复/备份两次执行并行，监控使用独立缓存目录，不影响生产者。
3. 重新载入并手动跑**两种**检查。先不 enable timer；命令返回正常也可能仅代表失败已上报，仍须核对四条成功行及退出状态。

```sh
systemctl daemon-reload
for mode in freshness integrity; do
  unit="sck-backup-monitor@$mode.service"
  systemctl start "$unit"
  systemctl show -p Result -p ExecMainStatus -p InvocationID "$unit"
  id=$(systemctl show -p InvocationID --value "$unit")
  [ -z "$id" ] || journalctl "_SYSTEMD_INVOCATION_ID=$id" -o cat --no-pager | grep '^backup-monitor '
done
```

   身份库 D1 备份未启用（两个 `IDP_D1_*` 变量都未设置）时，每轮输出 `kind=idp-d1 ... status=not_enabled`：不算成功，也不告警。只设置其中一个按 `config_invalid` 告警。启用步骤见 [INSTALL.md](../../scripts/deploy/idp-d1-backup/INSTALL.md)。

   巡检与告警 helper 必须一起升级：旧 helper 不接受 `backup_failed` 分类，会使该告警投递失败并改报 `monitor_failed`。

   两种模式各自必须对 `kind=surrealdb` 以及会议存证各有一条对应 `check=<模式> status=ok`，且 `ExecMainStatus=0`。若系统不保留已完成 oneshot 的 InvocationID，按启动前记录的 UTC 与精确 unit 查询本轮固定格式行，不采信历史轮次。失败行形如 `backup-monitor kind=... check=... status=failed category=... alert=ok|failed`。退出 10 表示至少一路失败且已报告，公司告警确认后修复并重跑；`SuccessExitStatus=10` 仅避免重复告警，不算业务验收成功。其他错误（如 1 代表投递失败）触发独立 OnFailure 静态公司告警；若连告警配置/网络都失效，两条通路可能同时失败，人工核查 journal。不要在生产篡改/删除对象制造失败，隔离夹具验证告警分类与去敏。
4. 两种手动检查全通过后才启用，再验证下个实际自动轮次和公司告警出口，保留 UTC、工具提交、模式、两路通过情况及脱敏回执索引。不要公开原始 journal、remote、对象名、回执、下载链接或凭据。

```sh
systemctl enable --now sck-backup-monitor-freshness.timer sck-backup-monitor-integrity.timer
systemctl list-timers --all sck-backup-monitor-freshness.timer sck-backup-monitor-integrity.timer
```

**交接边界：** 仓内 fixture、systemd 文件和 CI 通过不等于生产已有有效输入、计时器已启用、执行成功或公司告警已送达。数据库恢复仍走隔离目标；会议恢复仍依赖可信根及最新删除权威，监控通过不能解除恢复封锁。
