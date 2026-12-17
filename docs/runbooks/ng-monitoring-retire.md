# 停用 tidb 遗产 ng-monitoring（保留 Prometheus）

## 背景

`tidb-deploy/prometheus-9090/log` 的 ng-*.log（每个 301MB，约 30 小时写满一个，共 4.0GB）来自
tiup 集群的 ng-monitoring 组件：它在反复连接早已不存在的 TiDB 并刷错误日志。
Prometheus 本体仍在用于查历史指标，**只停 ng-monitoring**。

## 查证（执行前先核对）

```bash
# 1. 确认 ng-monitoring 进程与端口（默认 12020）
ps aux | grep -i ng.monitoring | grep -v grep
ls /home/ubuntu/tidb-deploy/ | grep -i monitoring
# 2. 查它的 systemd 单元（tiup 为每个组件生成一个）
systemctl list-units --all | grep -i ng
cat /etc/systemd/system/ng-monitoring-*.service 2>/dev/null
```

tiup 部署的组件各有独立 systemd 单元（如 `ng-monitoring-12020.service`），
Prometheus 是另一个单元（`prometheus-9090.service`），**互不影响**。

## 停用步骤

```bash
# 1. 停并禁用 ng-monitoring 单元（单元名以第 1 步查证为准）
sudo systemctl stop ng-monitoring-12020.service
sudo systemctl disable ng-monitoring-12020.service

# 2. 验证：Prometheus 仍在、 ng-monitoring 不再起、无新日志增长
systemctl is-active prometheus-9090.service        # 应 active
systemctl is-active ng-monitoring-12020.service    # 应 inactive/failed
ls -la /home/ubuntu/tidb-deploy/prometheus-9090/log/ng-*.log | tail -2
sleep 120 && ls -la /home/ubuntu/tidb-deploy/prometheus-9090/log/ng-*.log | tail -2
# 最新 ng 日志的大小/mtime 不再增长即止血成功

# 3. 确认止血后删除既有日志（一次性，之后不会再长）
rm /home/ubuntu/tidb-deploy/prometheus-9090/log/ng-*.log
```

## 回退

```bash
sudo systemctl enable --now ng-monitoring-12020.service
# 单元文件从未删改，随时可原样起回；ng-*.log 删除不可恢复但只是报错日志，无数据价值
```

## 注意

- 不碰 `prometheus-9090` 的数据目录与配置，历史指标查询不受影响。
- 若查证发现 ng-monitoring 不是独立单元而是 prometheus 单元内嵌（tiup 不会这样部署，但以防万一），
  停下来报老板，不用本方案。
