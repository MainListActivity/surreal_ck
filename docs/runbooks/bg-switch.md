# blue↔green switch 操作单（含 SOLE true/false 正式流程）

适用：生产已完成 adopt、处于蓝绿形态后的每一次换色/升级切换。首次 adopt 见 fork-e9593fb-cutover.md。

## 机制事实（演练机实证）

- **SOLE 稳态=true**：生产实测 false 代价大——空闲 CPU 1.90 对 0.76 核、kv_scan 3949 对 823 次/秒、
  25 表计数 546 对 97ms。稳态接流色必须 true。
- **切换窗口两色必须都 false**：并发 DDL 只在双写 false 下安全（xv 案件教训链）。
- 实现：模板第二个 EnvironmentFile `<色>.sole.env` 覆盖 unit.env 兜底（systemd 实证后者覆盖前者）；
  `sole-writer` 子命令改写该文件并重启单元（约 2s 服务中断）。c5a6 的不重启入口落地后接进此处。
- `sole-writer <色> true` 只允许打在接流色上（双 true 是目录分叉风险，脚本硬拒绝）。
- switch 的 sole 门：任一色为 true 即中止（演练机实证输出）。
- stop-old 自动恢复：旧色停掉后接流色自动回 true（重启约 2s，演练机实证容器内 env 生效）。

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

## 第 1 段：切换前（只读核对）

```bash
sudo bash /usr/local/sbin/surrealdb-bg-update.sh preflight
# 输出含 sole-writer 配置: blue=X green=Y——稳态预期：接流色 true、另一色 false
sudo python3 /usr/local/sbin/sck-rowcount-snapshot.py snap /root/rows-pre-switch.json
# 快照必须 0 错误退出，否则先解决再切
```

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

## 第 6 段：切换后核对

```bash
sudo python3 /usr/local/sbin/sck-rowcount-snapshot.py snap /root/rows-post-switch.json
sudo python3 /usr/local/sbin/sck-rowcount-snapshot.py diff /root/rows-pre-switch.json /root/rows-post-switch.json
# 正常写入的表会有差值；其余表行数与主键指纹必须一致
```

## 判停与回退

| 时点 | 动作 |
| --- | --- |
| switch 中新色未就绪 | 流量未动，脚本自动停新色——查日志重来 |
| switch 后业务异常 | `rollback <旧色>`（旧色未停前） |
| stop-old 后异常 | 旧色镜像有 keep 标签仍在主机：prepare <旧色> + rollback |
| sole 翻转后端口不健康 | 脚本已硬中止——人工 journalctl 查新色单元 |
