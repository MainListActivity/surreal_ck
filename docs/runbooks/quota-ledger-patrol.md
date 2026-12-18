# 配额账本卡死每 5 分钟巡检

本任务在数据库主机上每 5 分钟（UTC）只读巡检 NS `main` 下所有库的配额账本：`INFO FOR QUOTA ON DATABASE \`<db>\` STRUCTURE` 的 `ledger.state` 不是 `ready`、或 `usage_trusted=false`，且连续两轮命中（约持续 5–10 分钟以上）时，向公司 `ops_alert` 投递 warning。**只告警，绝不自动执行 REBUILD**。

背景：`DEFINE QUOTA` 超时后账本可能永远停在 `rebuilding`，该库所有写入被拒，重启不自愈。告警中带恢复语句（USE NS-only 会话的 `REBUILD QUOTA`，drill 实证见 `scripts/ops/sck-quota-ledger-patrol.py` 注记）；恢复决策由人执行。

安全语义：全程只用 `surreal-ns` 请求头，不发任何 USE 语句——USE 带库名会自动建库，只读巡检绝不能有建库侧写。`ON DATABASE` 子句自带库名，不需要库上下文。告警以 `quota-ledger-stuck:<db>:<UTC 日期>` 去重，投递成功才记回执，失败下轮重发。

## 安装（Tomas 在主机执行）

凭据使用 root（`INFO FOR QUOTA` 需要跨库读取全部工作区库的账本结构）。`db.env` 用脚本从现有凭据生成，不手打，只需两键：

```dotenv
SURREAL_USER=<root用户>
SURREAL_PASS=<root密码>
```

`ops-alert.env` 与 entitlement-patrol 相同的公司通道（`OPS_ALERT_COMPANY_URL`、`OPS_ALERT_COMPANY_KEY` 及非默认时的 `OPS_ALERT_COMPANY_NS/DB/ACCESS`），可直接复制。两份文件由 root 保管，systemd 经 `LoadCredential` 交给动态用户。

**脚本必须装 0755**：service 是 `DynamicUser`，root 0600 的脚本动态用户读不了（首跑 Permission denied 实证）；脚本本身不含密钥。密钥只进 `/etc` 的 cred 文件（0400/0600），不进脚本。

```sh
install -o root -g root -m 0755 scripts/ops/sck-quota-ledger-patrol.py /usr/local/sbin/sck-quota-ledger-patrol
install -o root -g root -m 0644 scripts/ops/sck-quota-ledger-patrol.service /etc/systemd/system/
install -o root -g root -m 0644 scripts/ops/sck-quota-ledger-patrol.timer /etc/systemd/system/
install -d -o root -g root -m 0700 /etc/surreal-ck-quota-patrol
install -o root -g root -m 0400 "${QUOTA_PATROL_DB_ENV:?}" /etc/surreal-ck-quota-patrol/db.env
install -o root -g root -m 0400 /etc/surreal-ck-entitlement-patrol/ops-alert.env /etc/surreal-ck-quota-patrol/ops-alert.env
systemctl daemon-reload
```

首轮干跑验证（真实扫描、不投递告警）：

```sh
/usr/bin/python3 -I -B /usr/local/sbin/sck-quota-ledger-patrol \
  --db-env /etc/surreal-ck-quota-patrol/db.env \
  --ops-env /etc/surreal-ck-quota-patrol/ops-alert.env \
  --state-dir /var/lib/surreal-ck-quota-patrol --dry-run
```

确认输出 `stuck_now=[]` 后启用定时任务：

```sh
systemctl enable --now sck-quota-ledger-patrol.timer
systemctl list-timers sck-quota-ledger-patrol.timer
journalctl -u sck-quota-ledger-patrol.service -n 10 --no-pager
```

## 收到告警后的恢复路径（fcb44d9 实证）

新开一个 root 会话，同一条 query 里只 `USE NS main;`（不选 database），然后 `REBUILD QUOTA ON DATABASE \`<db>\`;`。不能用已经选了 database 的会话——执行器的围栏预检只在会话同时选了 ns 和 db 时触发，选了 db 的会话会被 `quota_ledger_unavailable` 拒绝；大库超时就原样再跑一次。drill 实证：2M 行 kill -9 中断卡死形态 287ms 恢复到 ready。
