# 主机容量：从安装后开始计量

无凭据、无网络、无数据库调用，不扫描数据文件。每分钟记录 Linux 主机数值到本地，按 UTC 日切分；只安装在值班人审完的单机。仓库/站点发布**不会**安装或启动服务。未满 24 小时不能给出首份 24h 容量结论；没有历史数据不能追溯。

## 安装（值班人）

先在可信的只读仓库检出上钉住已合入的版本；不要执行下载管道。下列命令从该检出的根目录开始。请全文阅读脚本、两个 unit 和 SHA256SUMS，再把 SHA256SUMS 与同一个已审 PR 的最终版本比较。脚本、service、timer 的逐文件 SHA-256 记录在 [SHA256SUMS](SHA256SUMS)。

```sh
set -eu
git rev-parse HEAD
cd scripts/deploy/host-capacity
cat sck-host-capacity sck-host-capacity.service sck-host-capacity.timer SHA256SUMS
sha256sum -c SHA256SUMS                  # 三行 OK
python3 -B test_capacity.py               # 全部通过（Python ≥3.10）
```

主机管理员仅需准备数据盘对应路径和安装文件。数据路径默认取仓库重建脚本的 TiKV store 目录，**先核对本机现存路径**，不同则设 DATA_DIR 再继续。将软链接解析成真实位置；只记录绝对路径和所属挂载点，不记数据目录内容/设备 UUID。若数据原本应在独立盘而 findmnt 给出 /，**停下**，不要把根盘当数据盘。

```sh
set -eu
DATA_DIR=${DATA_DIR:-/var/lib/sck-tikv-store-retry2}
DATA_PATH=$(realpath -e -- "$DATA_DIR")
test -d "$DATA_PATH"
DATA_MOUNT=$(findmnt -n --raw -T "$DATA_PATH" -o TARGET)
test -n "$DATA_MOUNT"
printf 'TiKV data=%s ; mount=%s ; root mount=/\n' "$DATA_PATH" "$DATA_MOUNT"
# 本安装片段只序列化普通无空白 Linux 路径；特殊路径请手工按 systemd EnvironmentFile 引号规则设置。
for path in "$DATA_PATH" "$DATA_MOUNT"; do
  case "$path" in *[!A-Za-z0-9_./-]*|'') echo '非简单挂载路径，停止自动安装'; exit 1;; esac
done
systemctl show -p Id -p ActiveState -p ControlGroup \
  surrealdb-bg@blue.service surrealdb-bg@green.service sck-tikv-store.service surreal-ck-hono.service
# 数据盘、活跃色、TiKV 与 Origin 的实际 unit 核对无误再继续。
sudo install -m 0755 sck-host-capacity /usr/local/sbin/sck-host-capacity
sudo install -m 0644 sck-host-capacity.service sck-host-capacity.timer /etc/systemd/system/
printf 'SCK_CAPACITY_DATA_PATH=%s\nSCK_CAPACITY_DATA_MOUNT=%s\n' "$DATA_PATH" "$DATA_MOUNT" | sudo tee /etc/sck-host-capacity.conf >/dev/null
sudo chmod 0644 /etc/sck-host-capacity.conf
cmp sck-host-capacity /usr/local/sbin/sck-host-capacity
cmp sck-host-capacity.service /etc/systemd/system/sck-host-capacity.service
cmp sck-host-capacity.timer /etc/systemd/system/sck-host-capacity.timer
sudo systemd-analyze verify /etc/systemd/system/sck-host-capacity.service /etc/systemd/system/sck-host-capacity.timer
sudo systemctl daemon-reload
sudo systemctl enable --now sck-host-capacity.timer
systemctl list-timers --all sck-host-capacity.timer --utc
```

脚本可执行位是 0755，采样进程为 systemd DynamicUser，不是 root；无需加入 docker/podman/systemd-journal 组。采样直接读取 system.slice 下只读 cgroup v2 populated 状态，不调用 systemctl/DBus。只读汇总命令不写文件，不必关停服务。数据目录 0700，日常从主机以有该目录读取权限的身份执行；以下 sudo 只让 systemd manager 启动临时 unit。报表进程使用与采样相同的 DynamicUser，没有 root、capabilities 或网络；不加 ACL、不把样本目录改成组/全员可读。manager 会准备/映射 StateDirectory；汇总程序本身不创建、改权限、截断或重写样本。空目录返回 0/1440，直接指定不存在的目录会显式报错，二者都不是 0 负载。不要把本机记录提交仓库。

## 安装读回与 24h 交接

在当前 shell 定义这个只读命令（交接后可重新定义）：

```sh
capacity_summary() {
  sudo systemd-run --quiet --wait --pipe --collect \
    -p DynamicUser=yes -p User=sck-host-capacity \
    -p StateDirectory=sck-host-capacity -p StateDirectoryMode=0700 \
    -p ReadOnlyPaths=/var/lib/sck-host-capacity -p NoNewPrivileges=yes \
    -p CapabilityBoundingSet= -p ProtectSystem=strict -p PrivateNetwork=yes \
    /usr/local/sbin/sck-host-capacity summary "$@"
}
```

等两个相邻分钟，再执行：

```sh
date -u +%FT%TZ
systemctl show sck-host-capacity.timer -p ActiveState -p LastTriggerUSec -p NextElapseUSecRealtime
systemctl show sck-host-capacity.service -p Result -p ExecMainStatus -p User -p DynamicUser
capacity_summary --last-24h |
 jq '{startUtc,endUtcExclusive,sampled,missing,corrupt,duplicates,rootDataFilesystem,qualityCounts,
      fields:(.metrics|with_entries(select(.key|test("^(cpu_busy_cores|cpu_iowait_pct|mem_available_bytes|data_used_pct|root_used_pct|(surrealdb|tikv|origin)_(rss_bytes|cpu_cores))$")))|map_values(.n))}'
```

期望 timer active / 每分钟；service success/0、DynamicUser=yes（oneshot 采完 inactive 正常）。在第三个完整分钟后，sampled≥2，首份 CPU delta 可缺一次，之后 3 个服务的 RSS 和 CPU 有数、两盘有数、corrupt/duplicates=0；rootDataFilesystem 说明 same 或 separate。当 root/data 同盘时不相加；若应为独立盘但呈 same，请停止并复核。若出现 unit_state_unknown、no_populated_unit、workload_unattributed、mount_mismatch 或大量缺样，不要把它们当零：核对当前生效的 unit、cgroup v2、DynamicUser 可见 /proc 和实际挂载，**不要**放宽保护或给容器 socket/凭据。库的蓝绿两色同时 active 时两者都应计入。系统刚启动、服务换色/重启、计数倒退或漏采时，缺失的 CPU 比率不会跨间隔摊平。

从第一条样本 UTC 时刻起满 24 小时（建议多等 2 分钟）：

```sh
capacity_summary --last-24h
# 自然日，替换成确实采满的 UTC 日期：
capacity_summary --date YYYY-MM-DD
```

交回第一条摘要命令的完整 JSON；如只交日历日，首次安装日可能不足 1440 点。区间左闭右开；last-24h 取当前分钟之前的完整 1440 个分钟槽。先核 expected=1440、sampled/missing、各指标 n、qualityCounts、corrupt/duplicates 及挂载状态。5 分钟峰只在**五个连续有效分钟**内找平均值，起止是第一/末次采样的 UTC 时刻；P95 是有效分钟最近秩分位，max 是分钟样本最大；可用内存、可用磁盘及 swap 可用量另外输出 P05/min，并用最低五分钟平均标出真正危险的窗口。不是瞬时 spike，也不把负载最高、内存最低和 I/O 等待最高的不同时间假设成同一个峰。记录滚动保留今天与过去 13 个 UTC 日期；本任务拥有的日志与小型计数检查点合计限制 64 MiB（含 128 KiB 预留）。碰限先删最旧整日日志，不抹今天；当天已满则失败，随后报告显示缺样。停机不补造历史。

## 口径和余量

- CPU 十个互斥状态占整机逻辑 CPU 的比例；guest/guest_nice 已从 user/nice 中扣除。busy 排除 idle、iowait、steal，busy_cores = busy% × 在线逻辑 CPU / 100。iowait 是 Linux 的主机记账估计，不是磁盘利用率；负向差值不报。load1/5/15 是内核数值，不等于 CPU 使用率。
- MemAvailable、swap total/free/used 为 bytes。盘的用量按 statvfs：used = blocks−bfree，available = bavail，used_pct = used/(used+available)，保留块不算应用可用空间。核对预期挂载，消失不退回 /。
- 三个服务的**工作进程**（蓝/绿 surreal/surrealdb、store 的 tikv-server、Origin 的 bun/node）用 /proc/<pid>/stat 的驻留页 × 页大小以及 utime+stime 之差；多进程 RSS 相加可能重复共享页，不是 PSS 或 cgroup memory.current；CPU 为逻辑核数，1.0 = 一整核。只计归属精确 unit cgroup 或其进程祖先的工作进程，排除 podman/conmon 包装器及 TiKV PD。unit 可见但无法确认全部活动单元的工作进程、PID 重用或子进程集合变化时明确缺测，不按全局进程名偷猜。无需看 cmdline、环境变量、journal 或运行容器控制命令。
- 给 4 核/24G 做结论时以实测 logical_cpus、MemTotal 对标：报告最忙连续五分钟及 P95 还剩的核数、MemAvailable 最低五分钟/P05、swap 占用变化、iowait/steal 和数据盘实际可用 bytes。读数不足标「缺」，24h 代表这一天的负载，不承诺未来用户上限，也不是客户端时延或磁盘 IOPS 证明。
- 参考：[Linux /proc 定义](https://docs.kernel.org/filesystems/proc.html)、[生产蓝绿 unit](../surrealdb-bg@.service)、[主机重建的 TiKV 路径](../host-rebuild/sck-host-rebuild.sh)。

## 停用/回退

```sh
sudo systemctl disable --now sck-host-capacity.timer
sudo systemctl stop sck-host-capacity.service
systemctl is-active sck-host-capacity.timer || true  # inactive
```

停用不删除已有样本，不需要重启数据库/Origin，也不修改业务部署、Secrets、数据库或定时备份。若要卸载，先保留已审摘要，再由维护者移除上面安装的三个文件及独立配置，daemon-reload；不自动删除状态目录。
