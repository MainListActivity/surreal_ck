# Cloudflare 免费档用量告警

主机侧 systemd timer，每 15 分钟用 Cloudflare GraphQL Analytics 查询当天（UTC）用量，
越过阈值时写公司系统 `ops_alert`：

| 指标 | 免费档日上限 | 阈值 |
| --- | --- | --- |
| Workers 请求总数（`workersInvocationsAdaptive`） | 100,000 | 60% warning，85% critical |
| KV 写次数 | 1,000 | 60% warning，85% critical |

去重：同一（指标, 级别, UTC 日期）一天只发一次；warning 后升级到 critical 会再发一条。
告警通道对齐 company/main schema：source=`surreal-ck-host`，severity 枚举 critical/warning，detail 只含白名单计数键；定位信息（前 5 名脚本、一小时增量）进 title 与主机 journal
（不同级别不同 key）。告警正文含按脚本拆分的前 5 名（今日量 + 最近一小时增量），
便于直接定位用量来源。GraphQL 查询失败时发一条自身故障告警（同样按天去重，不刷屏）；
KV 查询失败只降级跳过，不阻塞 Workers 告警。

## 安装（root 在主机上执行）

代码合并后：

```bash
# 1. 安装脚本（注意去掉 .py 后缀，与 sck-ops-alert 一致）
install -m 0755 scripts/deploy/cf-usage-alert/sck-cf-usage-alert.py /usr/local/sbin/sck-cf-usage-alert

# 2. 安装 systemd units
install -m 0644 scripts/deploy/cf-usage-alert/sck-cf-usage-alert.service /etc/systemd/system/
install -m 0644 scripts/deploy/cf-usage-alert/sck-cf-usage-alert.timer /etc/systemd/system/

# 3. 创建凭据目录与 env 文件（root-only，systemd 经 LoadCredential 注入）
install -d -m 0700 /etc/surreal-ck-cf-usage-alert
# 两个 env 文件必须存在——systemd 的 LoadCredential 在文件缺失时
# 直接以 status=243/CREDENTIALS 失败，走不到脚本。token 未就绪时
# 先放空文件占位，脚本会以「未配置，跳过」正常退出。
install -m 0400 /dev/null /etc/surreal-ck-cf-usage-alert/cf-usage-alert.env
install -m 0400 /dev/null /etc/surreal-ck-cf-usage-alert/ops-alert.env
```

`/etc/surreal-ck-cf-usage-alert/cf-usage-alert.env`（`chmod 0400 root:root`）：

```
CLOUDFLARE_ANALYTICS_TOKEN=<token>
CLOUDFLARE_ACCOUNT_ID=<account id>
# 以下均可选，默认即免费档：
# CF_USAGE_WORKERS_DAILY_LIMIT=100000
# CF_USAGE_KV_WRITES_DAILY_LIMIT=1000
# CF_USAGE_WARN_PCT=60
# CF_USAGE_CRITICAL_PCT=85
# CF_USAGE_KV_DATASET=kvOperationsAdaptiveGroups
```

`/etc/surreal-ck-cf-usage-alert/ops-alert.env`（`chmod 0400 root:root`）——沿用
`sck-ops-alert` 的公司通道变量，与 backup-monitor 的 ops-alert.env 同格式：

```
OPS_ALERT_COMPANY_URL=<company origin url>
OPS_ALERT_COMPANY_KEY=<ops_alert_writer secret>
# 可选，默认 company / main / ops_alert_writer：
# OPS_ALERT_COMPANY_NS=company
# OPS_ALERT_COMPANY_DB=main
# OPS_ALERT_COMPANY_ACCESS=ops_alert_writer
```

```bash
# 4. 启用
systemctl daemon-reload
systemctl enable --now sck-cf-usage-alert.timer

# 5. 手动验证一次（journalctl 观察）
systemctl start sck-cf-usage-alert.service
journalctl -u sck-cf-usage-alert.service -n 30
```

注意：env 文件必须存在（可为空）——文件缺失时 LoadCredential 在启动脚本前
就失败（status=243/CREDENTIALS）。文件存在但缺 token/account id 时脚本
以退出码 0 静默跳过（journal 里有说明），方便先装 timer 后配 token。

## Cloudflare token 的创建

Cloudflare 仪表板 → My Profile → API Tokens → Create Token → Custom token：

- 权限只要一项：**Account → Account Analytics → Read**
- Account Resources：Include → 本账号
- 不设 TTL 或按需轮换

token 内容只写入上面的 env 文件，不进仓库、不进日志。

## 生产验证（告警演练）

把阈值临时调到 1% 触发一次 warning，确认公司系统出现 incident 任务，然后改回：

```bash
# 在 cf-usage-alert.env 里临时设置（当前用量必超 1%）
CF_USAGE_WARN_PCT=1
systemctl start sck-cf-usage-alert.service
# 公司系统确认 ops_alert/incident 任务出现（source=surreal-ck-host, key=cf-usage:workers:warning:<日期>）
# 然后删掉该行恢复默认，并把当天演练凭据清掉以便下次真实告警不被去重挡住：
rm -f /var/lib/surreal-ck-cf-usage-alert/workers-warning-$(date -u +%F).receipt
```

## 行为边界

- 去重凭据在 `/var/lib/surreal-ck-cf-usage-alert/`（StateDirectory，root 属主为动态用户）。
- KV 用量依赖 GraphQL 数据集 `kvOperationsAdaptiveGroups`；若 Cloudflare schema 有出入，
  查询失败只会降级（journal 有 `kv 查询失败` 字样），可用 `CF_USAGE_KV_DATASET` 覆盖，
  不需要改脚本。
- 每天 UTC 0 点换日期后，各级别告警恢复可发（新 key 新凭据）。
