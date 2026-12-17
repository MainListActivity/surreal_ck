# 停用 tidb 遗产 ng-monitoring（保留 Prometheus）

## 生产事实（老板核实）

- ng-monitoring **没有独立 systemd 单元**：它由 prometheus-9090 的 `run_prometheus.sh`
  启动——脚本先生成 `scripts/ng-wrapper.sh`，再放到后台无限循环；进程在
  prometheus-9090.service 的 cgroup 里。`systemctl stop ng-monitoring-12020` 在生产不存在。
- 即使 ng-monitoring 二进制不存在，已生成的 ng-wrapper.sh 仍会每 15 秒空转一次——
  **只杀二进制没用，必须连 wrapper 循环一起处理**。
- ng-*.log 写在 `tidb-deploy/prometheus-9090/log/`，每个 301MB、约 30 小时写满一个。

## 第一步：只读查证（先取证再动手，不推测）

```bash
# 1. 找到 run_prometheus.sh 实际路径与 ng 段的原文
systemctl cat prometheus-9090.service | grep -E 'ExecStart|WorkingDirectory'
ls /home/ubuntu/tidb-deploy/prometheus-9090/scripts/
grep -n 'ng' /home/ubuntu/tidb-deploy/prometheus-9090/scripts/run_prometheus.sh

# 2. 看 wrapper 与二进制进程现状（取证：谁还活着、归哪个 cgroup）
ps -eo pid,ppid,cmd | grep -E 'ng-wrapper|ng-monitoring' | grep -v grep
cat /proc/<pid>/cgroup 2>/dev/null   # 应显示 prometheus-9090.service

# 3. 确认 prometheus 本体进程独立（杀 wrapper 不会带走它）
ps -eo pid,ppid,cmd | grep -E 'prometheus' | grep -v grep | head -3
```

若第 1 步发现 ng 段与本文描述不符（比如根本没有 ng 段），**停下来报老板**，不按本方案走。

## 第二步：改文件 + 杀现存循环（Prometheus 不需要重启）

```bash
# 1. 备份原文件（回退凭证）
cp /home/ubuntu/tidb-deploy/prometheus-9090/scripts/run_prometheus.sh \
   /home/ubuntu/tidb-deploy/prometheus-9090/scripts/run_prometheus.sh.bak-pre-ngretire

# 2. 把 run_prometheus.sh 里生成并启动 ng-wrapper.sh 的段落整体注释掉
#    （通常是写 scripts/ng-wrapper.sh 的 heredoc + 末尾 `bash .../ng-wrapper.sh &` 一行）
sed -i 's|^\(.*ng-wrapper\)|# ngretire: \1|' \
   /home/ubuntu/tidb-deploy/prometheus-9090/scripts/run_prometheus.sh
# 核对：grep 结果每行都应以 # 开头
grep -n 'ng-wrapper' /home/ubuntu/tidb-deploy/prometheus-9090/scripts/run_prometheus.sh

# 3. 杀掉现存的 wrapper 循环与 ng-monitoring 进程——
#    wrapper 是 bash 死循环，杀掉即止；Prometheus 是独立进程，不受影响，无需重启
pkill -f 'ng-wrapper.sh' && echo "wrapper 循环已杀"
pkill -f 'ng-monitoring' 2>/dev/null; echo "ng 进程清理完毕"
```

## 第三步：验证（止血实证）

```bash
# 1. 进程不再存在且不会重生（观察 2 分钟，覆盖 15s 空转周期）
ps -eo pid,cmd | grep -E 'ng-wrapper|ng-monitoring' | grep -v grep; echo "rc=$?（1=无进程）"
sleep 120
ps -eo pid,cmd | grep -E 'ng-wrapper|ng-monitoring' | grep -v grep; echo "rc=$?（1=无重生）"

# 2. 最新 ng 日志不再增长
ls -la /home/ubuntu/tidb-deploy/prometheus-9090/log/ng-*.log | tail -1
sleep 60 && ls -la /home/ubuntu/tidb-deploy/prometheus-9090/log/ng-*.log | tail -1
# 两次大小/mtime 一致即止血

# 3. Prometheus 本体一直在（同一进程 PID 未变、9090 端口仍应答应）
curl -fsS --max-time 3 http://127.0.0.1:9090/-/healthy && echo "prometheus 健康"

# 4. 止血确认后一次性删除既有日志（之后不会再长）
rm /home/ubuntu/tidb-deploy/prometheus-9090/log/ng-*.log
```

## 回退

```bash
cp /home/ubuntu/tidb-deploy/prometheus-9090/scripts/run_prometheus.sh.bak-pre-ngretire \
   /home/ubuntu/tidb-deploy/prometheus-9090/scripts/run_prometheus.sh
# wrapper 不会自动复活（它由 prometheus 重启时拉起）；如需立即恢复：
systemctl restart prometheus-9090.service   # 可接受 prometheus 短暂中断时执行
# ng-*.log 删除不可恢复，但只是报错日志，无数据价值
```

## 风险边界

- 本方案**不重启 Prometheus**：第二步杀的是 wrapper 循环与 ng 进程，prometheus 本体是
  同一 cgroup 里的另一个进程，互不影响。改文件只是保证「下次 prometheus 重启后不再长出 ng」。
- `sed` 按行注释只作用于含 ng-wrapper 的行；若 heredoc 跨行生成，需人工核对注释完整——
  这也是第一步先 grep 取证的原因。
