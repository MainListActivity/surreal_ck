# 主机手装文件清单与核对

主机上有一部分脚本、systemd 单元和 drop-in 由运维手工安装，不随后端发布更新。这里登记它们，并每天核对主机是否落后于主线。工具只报告，不安装。

- `catalog.json`：人工维护的登记表，写明来源、主机路径、权限和分组。
- `manifest.json`：由 `generate.py` 生成，含当前 SHA-256、依赖和主线历史版本。不要手改。核对工具每次从主线读取，不需要装到主机。
- `sck-host-files-check.py`：在主机运行的核对工具。

## 修改手装文件时

改动已登记的文件后运行 `python3 scripts/deploy/host-files/generate.py`，把 `manifest.json` 一起提交。新增脚本或单元时先在 `catalog.json` 登记：需要手装的写进 `groups`，不需要的写进 `not_compared` 并说明原因。提交前运行 `generate.py --check`，它会拒绝清单过期、漏登记，以及安装脚本内置的校验值过期。这项检查尚未接入自动门禁，需要手动运行。

清单和文件都在公开仓库。不写主机地址、密钥位置或主机专有参数；带主机参数的模板只登记，不比对内容。

## 状态和告警

| 状态 | 含义 | 告警 |
| --- | --- | --- |
| 一致 | 内容、权限和属主都相符 | 无 |
| 落后 | 内容是主线的旧版本，附提交、日期和落后版本数 | 满 24 小时 |
| 内容未知 | 内容不在主线历史中，或不是普通文件 | 当次巡检 |
| 缺失 | 应安装但不存在；可选分组只装了一部分也算 | 满 24 小时 |
| 权限不符 | 内容一致，权限或属主不对 | 满 24 小时 |
| 未启用 | 可选分组整组没有安装，附原因 | 无 |
| 已说明 | 主机说明文件写明了原因，且内容与说明相符 | 无 |

核对并入每日 03:50 UTC 的 `surreal-ck-host-config-drift.service`，24 小时从首次发现算起。因此主线更新后最迟约 48 小时告警。清单连续一天取不到也会告警。告警只发公司系统 `company/main`；相同内容 7 天内不重复，投递失败时下轮重试，处理完发一条恢复通知。

巡检从主线读取公开的 `manifest.json`，因为只改主机脚本不会触发后端发布。读到的内容只用于比较，不会执行。

## 安装（root）

先装脚本，再装单元。先手工核对一次，确认没有需要解释的项目后再安装单元。

```sh
install -o root -g root -m 0755 scripts/deploy/host-files/sck-host-files-check.py /opt/surreal-ck-backup/sck-host-files-check.py
/usr/bin/python3 -I /opt/surreal-ck-backup/sck-host-files-check.py
install -o root -g root -m 0644 scripts/deploy/host-rebuild/surreal-ck-host-config-drift.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now surreal-ck-host-config-drift.timer
```

手工运行不写状态、不告警。退出码 0 表示没有待处理项，3 表示有，2 表示无法核对。

## 有意不装或停在旧版

整组不启用的，在 `catalog.json` 的分组写 `optional` 原因。只针对主机上某个文件的，写进 root 所有、0600 的 `/etc/surreal-ck-host-files/exceptions.json`：

```json
[{"path": "/usr/local/sbin/sck-cf-usage-alert", "sha256": "主机现有文件的 SHA-256，未安装写 missing", "reason": "等待下次维护窗口", "until": "2027-01-31"}]
```

说明只对写明的内容有效。文件再次变化或过了截止日期，恢复正常核对。

## Bun 优化编译开关

`scripts/deploy/bun-jit/90-bun-jit.conf` 给用 Bun 的单元关闭优化编译，同一份内容装到 `catalog.json` 列出的各个 `.service.d/`。

- 不能写进 `server.env` 或 `ORIGIN_ENV_*`：Bun 在读取环境文件之前就已处理 `BUN_JSC_*`，写在那里不生效。
- 发布脚本在 SSH 会话里直接运行的迁移和预检不经过 systemd，另在 `/etc/environment` 写同一个变量。该文件只进主机配置备份，不做内容核对。
- 选项名写错或新版 Bun 不认识时，进程会直接退出。换 Bun 版本前先用新版本带着这个变量运行一次。
