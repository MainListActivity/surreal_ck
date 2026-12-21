# 主机静默故障巡检（sck-host-health）

把主机上会静默的故障接进公司 ops_alert，复用 `scripts/deploy/ops-alert/sck-ops-alert.py`
公司通道，不新造告警出口。脚本只读：df / systemctl is-active、show / journalctl / 证书探测。

## 检查项与阈值

| 检查 | 告警条件 | 级别 |
| --- | --- | --- |
| 根分区磁盘用量 | ≥85% / ≥92% | warning / critical |
| 根分区 inode 用量 | ≥85% / ≥92% | warning / critical |
| 单元状态（sck-tikv-pd/sck-tikv-store/surrealdb/caddy/surreal-ck-hono） | failed 或 inactive | critical |
| 单元重启风暴 | 15 分钟内重启 > 2 次 | critical |
| 接流数据库意外重启 | 已恢复运行，但自动重启计数增加或进程启动标识变更，且不是已确认的计划动作 | warning |
| TLS 证书（l/www/o/data/status/delivery-upload.maplayer.top） | 剩余 < 14 天 | critical |
| TLS 探测失败（dns/timeout/handshake/no-cert） | 单域连续 2 周期失败 | warning |
| TLS 证书采集本身 | ≥3 主机全部取不到、连续 2 周期 | critical |
| origin 5xx 比例 | 最近 10 分钟 > 5%，连续 2 个周期 | critical |

常态告警的去重与恢复：同一告警 key 1 小时内只发一次；条件恢复时发一条 `已恢复`（info）。
5xx 需要连续两个周期（防抖动）；升级（warning→critical）不受去重阻塞。
采集故障一律当作无数据（不告警不恢复），绝不当作违约——is-active 空输出/D-Bus 断连属于此类。
TLS 例外有两层：单域 dns/握手/超时失败连续 2 周期发 warning（对生产域这是站点不可达级事实，
但单次可能是监测侧抖动，故按 5xx 同节律连 2 周期）；全部主机连续两周期取不到（检查本身失效）critical。
有阈值的检查项可用 env 覆盖（见下），演练调阈值即用它。

### 接流数据库意外重启

原有检查只能看到巡检当时仍未恢复的故障，或 15 分钟内超过 2 次启动；一次快速自愈可能完全漏报。
新增检查只读 `HOST_HEALTH_UNITS` 里唯一的数据库单元（legacy 或蓝绿中的接流色），保存
`NRestarts`、进程启动标识和 boot ID。即使下一轮已恢复 active，基线变化也会出一条公司 warning，
不受常态告警 1 小时冷却限制。一次观测内累计多次自动重启会合报，时间取可核对的最近退出记录。
已确认投递的事件不会随下轮巡检重复；投递失败保留同一个事件 key 重试。若对端已收到、但本机未收到
确认，重试仍可能产生原始重复记录；公司侧同一未关闭事件按 source/key 聚合。

- 使用同版本的蓝绿脚本切流时，接流清单和交接基线一同原子写入，无需手填 `HOST_HEALTH_DB_HANDOFF`。
  新色在切流确认前已启动不报警；其新进程在切流确认后启动，即使发生在首轮巡检前也会判定。
  若缺少交接数据、首次安装尚无旧基线，或启动恰发生在切前取样与切流确认之间，不反推为接流时重启。
  蓝绿脚本在少数旧镜像路径会主动同色重启；仅匹配 root 写入的前后进程标识、且无替代自动重启时才作为计划动作。
  未走脚本的手工同色重启没有计划标记，仍可能报出。
- 退出时间和退出码取自 PID 1 对相同 unit、相同 boot 的主进程退出记录，不用新进程的状态填旧退出码。
  蓝绿 unit 主进程是 Podman，告警里的退出码是 **systemd 记录的服务主进程退出码**，不是经过独立核对的容器内数据库退出码。
  若 journal 不可读、轮转或记录无法匹配，标“退出码未取得”，仍报告可得的启动或检测时间；主机重启不归因为数据库崩溃。
- 需要正常巡检和留存状态；瞬间反复切流、监控清单未更新、重启计数归零及 journal 缺失可能限制还原，
  既有 failed/inactive 和重启风暴检查继续独立生效。

### TLS 证书的监测对象（2026-12-15 实测）

- `l` / `www` / `status` 走 Cloudflare 代理，外部拿到的是 CF 边缘证书（Google Trust Services），
  不是主机 Caddy 管的证书。盯它们兜的是「CF 边缘证书过期」——CF 会自动续，基本不会出事，
  但留着成本低、且能佐证采集链路活着。
- `o` / `data` 不走代理（DNS-only），拿到的是主机 Caddy 签发的 Let's Encrypt 证书——
  这才是本检查的真正兜底对象：Caddy 自动续期失败时 14 天内必被发现。
- `delivery-upload` 在覆盖清单内（2026-12-17 维护者确认正确子域名，证书至 2027-03-05）：
  若 DNS 或握手失败，会按『探测失败连续 2 周期』warning 显性暴露。

## 主机安装步骤（root，一次性）

```bash
# 0) 静态用户（DynamicUser 在 systemd 249 上 is-active 连 D-Bus 失败，必须用静态用户）
useradd --system --no-create-home --shell /usr/sbin/nologin sck-health 2>/dev/null || true

# 1) 安装脚本与单元（假设 repo 在 /home/ubuntu/surreal_ck）
install -m 0755 /home/ubuntu/surreal_ck/scripts/deploy/host-health/sck-host-health.py /usr/local/sbin/sck-host-health
install -m 0644 /home/ubuntu/surreal_ck/scripts/deploy/host-health/sck-host-health.service /etc/systemd/system/
install -m 0644 /home/ubuntu/surreal_ck/scripts/deploy/host-health/sck-host-health.timer /etc/systemd/system/

# 2) 凭据目录（复用现有 ops-alert 出口配置；内容同 cf-usage-alert 用的那份）
install -d -m 0700 /etc/surreal-ck-host-health
# ops-alert.env 内容（若已有现成文件可直接 cp）：
#   OPS_ALERT_COMPANY_URL=... OPS_ALERT_COMPANY_KEY=...（与现有备份巡检同源）
cp /etc/surreal-ck-cf-usage-alert/ops-alert.env /etc/surreal-ck-host-health/ops-alert.env 2>/dev/null || vi /etc/surreal-ck-host-health/ops-alert.env
chmod 0400 /etc/surreal-ck-host-health/ops-alert.env

# 3) 核对单元名单：默认已对齐生产（sck-tikv-pd.service sck-tikv-store.service
#    surrealdb.service caddy.service surreal-ck-hono.service）；有出入时在 ops-alert.env
#    里加一行：HOST_HEALTH_UNITS=实际单元1,实际单元2,...

# 4) 启用
systemctl daemon-reload
systemctl enable --now sck-host-health.timer
systemctl list-timers sck-host-health.timer   # 应看到 5 分钟周期
```

## 已安装主机升级（维护者执行，不重启数据库）

主机巡检测试只支持 **Linux**。Bash 夹具依赖 Linux 的 `/proc` 和系统工具约定，macOS 结果不用于验收。

在检出本次变更的仓库根目录运行新增用例；这些用例使用隔离的快照、journal 和 Bash stub，不调用生产数据库或公司告警。

```bash
python3 -B scripts/deploy/host-health/sck-host-health.test.py DbRestartTest BgRestartMarkerTest
sudo install -m 0755 scripts/deploy/host-health/sck-host-health.py /usr/local/sbin/sck-host-health
systemctl list-timers sck-host-health.timer
sudo journalctl -u sck-host-health.service -n 10 --no-pager
```

保留现有凭据、`sck-health` 的 `systemd-journal` 组及状态 JSON；不改 unit/timer、不需重启服务。
等待至少一轮正常巡检建立基线。只在**下次已安排的切流维护**中用同版本
`scripts/deploy/surrealdb-bg-update.sh`，安装本巡检不需要运行蓝绿脚本或故意重启数据库。
回退时以同样的 `install` 命令装回之前版本的巡检脚本，并继续保留状态。

## 真实触发演练（装好后验证通道，约 5 分钟）

原理：临时把 TLS 阈值调到不可能满足的极大值，巡检立刻判定违约并真发一条告警；
随后改回正常值，下一个周期发恢复通知。全程只改主机本地 env，不碰生产服务。

```bash
# 1) 把 TLS 阈值调到 400 天（任何证书都不可能剩这么久）
echo 'TLS_WARN_DAYS=400' >> /etc/surreal-ck-host-health/ops-alert.env

# 2) 手动触发一次巡检（不等 timer）
systemctl start sck-host-health.service
journalctl -u sck-host-health.service -n 5 --no-pager   # 应看到「巡检完成」

# 3) 在公司 ops_alert 面板确认收到 critical「TLS 证书 ... 剩余 ... 天（阈值 400）」
#    （6 个子域各一条，属预期——演练正好验证批量告警不互相阻塞）

# 4) 立即恢复正常阈值
sed -i '/^TLS_WARN_DAYS=400/d' /etc/surreal-ck-host-health/ops-alert.env

# 5) 再触发一次，确认收到「已恢复」info 通知
systemctl start sck-host-health.service

# 6) 演练结束。timer 每 5 分钟自动跑，无需其他操作。
```

若只想触发单条而不是 6 条，可临时把 `HOST_HEALTH_TLS_HOSTS=l` 一并写入再删。

## 排障

- 巡检日志：`journalctl -u sck-host-health.service`
- 状态文件：`/var/lib/surreal-ck-host-health/host-health-state.json`（含告警去重、数据库重启基线和待投递事件；不要为升级或常规排障删除）
- 升级重装：`install` 覆盖脚本与两个单元文件后 `systemctl daemon-reload`，timer 无需重启
- 单元名不对导致误报：按安装步骤 3 修正 `HOST_HEALTH_UNITS`
- 单元误报状态告警但 systemctl 手动查正常：确认不是 DynamicUser 运行的残留（静态用户 sck-health 必须存在且单元文件用 User=sck-health）
