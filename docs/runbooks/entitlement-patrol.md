# 跨库权益每小时巡检

本任务在数据库主机上每小时第 05 分钟（UTC）只读巡检，不调用产品 API、不消耗 Workers 请求、不做收敛写入。仅向公司 `ops_alert` 投递 warning，不使用 webhook、老板通知或 systemd `OnFailure`。

| 来源（NS `main`） | 内容 |
| --- | --- |
| A · `_system` | 按 workspace 当前权益指针读取状态、revision、digest、resolver、有效期和集合；不以最大 revision 代替指针。 |
| B1/B2 · `platform_content` | 对照投影、active gate 与其父投影；报告孤儿、错配、已失去权益的授权、许可证过期和无效的确认时间。合法但静置过期的确认窗口本身不告警：正常换票会重新确认。 |
| C · `_system` | 记录 `devin-meeting-ws` 当前修订号及缺少关联审计的修订号；目标缺失仅记日志。历史缺审计不是告警条件。 |
| 配额 · `_system` | active 工作区的 desired revision/digest 与 applied 不一致且 desired 已满 15 分钟；无 desired 不计。不是引擎策略 readback。 |

跨库读取不是同一快照；有候选时立即复读，只保留两次都命中的记录。日志不含正文、成员主体或凭据。公司告警只发送类别与计数，详细键在 journal。以 `entitlement-patrol:<类别>:<UTC 日期>` 去重：公司端使用原有告警键，主机仅在投递成功后记录回执。失败写 journal 并退出非零，下次可重试；未读全时不发送巡检结果。

## 安装（Tomas 在主机执行）

确认 SurrealDB HTTP 仅从本机 `127.0.0.1:8000` 使用。为本任务准备 `main` namespace 的 **VIEWER** 账号，不使用 root/OWNER。凭据格式沿用主机 env，但不要复制整份 root 配置：`db.env` 只需 `SURREAL_USER`、`SURREAL_PASS`。`ops-alert.env` 只需现有公司通道的 `OPS_ALERT_COMPANY_URL`、`OPS_ALERT_COMPANY_KEY` 及非默认时的 `OPS_ALERT_COMPANY_NS/DB/ACCESS`；不需要 webhook。两份源文件均由 root 保管，systemd 经 `LoadCredential` 交给动态用户。

```sh
install -d -o root -g root -m 0700 /etc/surreal-ck-entitlement-patrol
install -o root -g root -m 0400 "${PATROL_VIEWER_ENV:?}" /etc/surreal-ck-entitlement-patrol/db.env
install -o root -g root -m 0400 "${PATROL_COMPANY_ALERT_ENV:?}" /etc/surreal-ck-entitlement-patrol/ops-alert.env
install -o root -g root -m 0755 scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
install -o root -g root -m 0755 scripts/deploy/entitlement-patrol/sck-entitlement-patrol.py /usr/local/sbin/sck-entitlement-patrol
install -o root -g root -m 0644 scripts/deploy/entitlement-patrol/sck-entitlement-patrol.{service,timer} /etc/systemd/system/
systemctl daemon-reload
/usr/bin/python3 -I -B /usr/local/sbin/sck-entitlement-patrol \
  --db-env /etc/surreal-ck-entitlement-patrol/db.env \
  --ops-env /etc/surreal-ck-entitlement-patrol/ops-alert.env \
  --state-dir /var/lib/surreal-ck-entitlement-patrol --dry-run
systemctl enable --now sck-entitlement-patrol.timer
systemctl list-timers sck-entitlement-patrol.timer
journalctl -u sck-entitlement-patrol.service -n 20 --no-pager
```

`--dry-run` 仍只读本机数据库，不使用公司凭据或写告警/回执。暂停用 `systemctl disable --now sck-entitlement-patrol.timer`；保留 StateDirectory 中的已发回执以免同日重新启用时重复告警。

## 离线回放

```sh
python3 -B scripts/deploy/entitlement-patrol/sck-entitlement-patrol.test.py
```

合成夹具使用 56 个工作区、29 条投影、79 条 active gate，包括 7 条错配投影、16 条孤儿投影、有效父投影下 10 条错配 gate，以及只因静置而过期的有效授权。它不是生产数据副本；按夹具应得到 23 条陈旧投影和 65 条陈旧 gate 的一条告警，收敛后零告警。另注入到期许可证、无效确认窗口和未收敛配额，覆盖独立告警、同日去重、跨日重发及发送失败重试。
