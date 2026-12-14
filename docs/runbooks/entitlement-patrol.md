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

确认本机 SurrealDB HTTP 地址为 `127.0.0.1:8000`。分别在 `main/_system` 和 `main/platform_content` 建立数据库级 **VIEWER**；不建 namespace 级用户（会影响异地备份），定时任务也不使用 root/OWNER。以下两条由 Tomas 用 root 执行，先分别替换为不同的强密码，不把含密码的语句贴到工单或日志：

```surql
USE NS main DB _system; DEFINE USER patrol_system ON DATABASE PASSWORD "<SYSTEM_PASSWORD>" ROLES VIEWER;
USE NS main DB platform_content; DEFINE USER patrol_content ON DATABASE PASSWORD "<CONTENT_PASSWORD>" ROLES VIEWER;
```

用 root 逐库读回，只返回用户名和角色，不回显密码哈希。两库各应返回一个对应用户，角色为 `VIEWER`：

```surql
USE NS main DB _system; LET $info = (INFO FOR DB STRUCTURE); RETURN $info.users[WHERE name = "patrol_system"].{name, roles};
USE NS main DB platform_content; LET $info = (INFO FOR DB STRUCTURE); RETURN $info.users[WHERE name = "patrol_content"].{name, roles};
```

`db.env` 只需以下四项（替换密码占位符，不复制 root 配置）。脚本每次请求都以目标数据库作为认证库和查询库，两库各用自己的凭据。

```dotenv
SYSTEM_USER=patrol_system
SYSTEM_PASS=<SYSTEM_PASSWORD>
CONTENT_USER=patrol_content
CONTENT_PASS=<CONTENT_PASSWORD>
```

`ops-alert.env` 只需现有公司通道的 `OPS_ALERT_COMPANY_URL`、`OPS_ALERT_COMPANY_KEY` 及非默认时的 `OPS_ALERT_COMPANY_NS/DB/ACCESS`；不需要 webhook。两份源文件均由 root 保管，systemd 经 `LoadCredential` 交给动态用户。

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
```

确认 dry-run 成功并核对输出后，再启用定时任务：

```sh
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
