# 主机安装、验收与撤除（运维执行）

本补丁不部署 ma-auth、不改变 D1，也不改变现有 SurrealDB 或会议备份的时刻。日常作业只访问 Cloudflare 的 D1 Read 查询端点、自己的密文远端、现有公司告警。先跑一次，再登记第 3 路巡检，最后启用定时器。

## 1. 准备

- 确认 `ubuntu` 是本机现有备份与巡检服务的运行身份，`/usr/bin/python3`、`/usr/bin/age` 和 `rclone` 可用；若 age 在别处，只配置已验证的绝对路径。校验补丁 SHA-256、`git apply --check`；不要把运行文件、备份或凭据放进工作区。
- Cloudflare 令牌只授 **D1 Read**，限定到生产 D1 所属账号；可用时限主机出口 IP、设置到期轮换。普通 D1 Read 权限并非按库限制，脚本另固定账号、库 UUID。不要授 D1 Edit，不用 `wrangler d1 export`；不要用通用 Cloudflare token 代替。直接在主机受限编辑器或凭据通道写文件，不回显，不经命令行参数、shell 历史、聊天或 CI。
- 准备一个私有异地远端，专用路径末段固定为 `idp-d1`。R2 长期 S3 凭据的隔离是桶级，不是前缀级：为避免能写旧备份，优先用同一异地体系中的专用桶；若复用物理桶，必须用真正受限的凭据（例如独立签发、父凭据不在本机的短期路径凭据），不得把两个远端别名当权限隔离。上传身份须能创建并完整读回自己的对象；巡检身份只读。先核实际保留规则覆盖该路径，且恢复人能在 Cloudflare 账号失陷情况下取得所需密文，不能证明则只声称 D1 故障隔离，不声称账号级隔离。
- 在离线保管环境生成 age 密钥；**只带回公钥**，先在那里对一份合成密文验证能解。恢复私钥不进生产主机。公司的 `ops-alert.env` 沿用现有受限投递方式，确保只向公司，不能填老板端配置。

## 2. 安装（在已应用补丁的仓库根目录）

```sh
sudo install -d -m 0700 -o root -g root /etc/sck-idp-d1-backup
sudo install -d -m 0700 -o root -g root /root/idp-d1-preinstall
# 首次执行前确认这个回退目录是新建的；已有同名文件时保留原备份，改用新目录。
sudo cp -an /usr/local/sbin/sck-backup-monitor /usr/local/sbin/sck-ops-alert \
  /etc/surreal-ck-backup-monitor/monitor.env /root/idp-d1-preinstall/
sudo install -m 0755 -o root -g root scripts/deploy/idp-d1-backup/host.py /usr/local/sbin/sck-idp-d1-backup
sudo install -m 0755 -o root -g root scripts/deploy/idp-d1-backup/backup.py /usr/local/sbin/sck-idp-d1-snapshot
sudo install -m 0755 -o root -g root scripts/deploy/backup-monitor.py /usr/local/sbin/sck-backup-monitor
sudo install -m 0755 -o root -g root scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
for u in sck-idp-d1-backup.service sck-idp-d1-backup.timer sck-idp-d1-backup-alert.service; do
  sudo install -m 0644 -o root -g root "scripts/deploy/idp-d1-backup/$u" "/etc/systemd/system/$u"
done
# 仅首次创建；不要覆盖已写好的文件。
for f in backup.env rclone.conf d1.token ops-alert.env; do
  sudo test -e "/etc/sck-idp-d1-backup/$f" || \
    sudo install -m 0600 -o root -g root /dev/null "/etc/sck-idp-d1-backup/$f"
done
sudo stat -c '%a %U:%G %n' /etc/sck-idp-d1-backup /etc/sck-idp-d1-backup/{backup.env,rclone.conf,d1.token,ops-alert.env}
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/sck-idp-d1-backup.{service,timer} /etc/systemd/system/sck-idp-d1-backup-alert.service
```

`backup.env` 只填以下非密文本，值由运维从 Cloudflare D1 和私有异地远端读回后填入。专用写入别名在同目录 `rclone.conf` 内定义。不要在 `backup.env` 定义 token、私钥或 AWS/rclone 密钥。

```dotenv
CF_ACCOUNT_ID=<Cloudflare 账号 ID>
D1_UUID=<生产 IdP D1 UUID>
IDP_D1_REMOTE=<专用写入别名>:<私有备份桶>/idp-d1
OFFSITE_AGE_RECIPIENT=<age1 公钥>
AGE_BIN=/usr/bin/age
```

## 3. 首轮、巡检与定时

1. 确认不在已有备份窗口。启动一次，保留 journal 中固定字段回执，不复制环境、token、D1 行或 SQL：

   ```sh
   sudo systemctl start sck-idp-d1-backup.service
   sudo systemctl show sck-idp-d1-backup.service -p Result -p ExecMainStatus -p ExecMainStartTimestamp -p ExecMainExitTimestamp
   sudo journalctl -u sck-idp-d1-backup.service -n 20 --no-pager
   ```

   只在 `Result=success`、`ExecMainStatus=0`、有新 `.sql.age` 对象且远端完整回读 SHA-256 与字节数一致、同名本机独立回执已写时记通过。把可信回执另保管一份（与 R2 独立，不能只放同一桶）；恢复人先用回执核对来源和预期时点，再验密文。age 可验证密文未损坏，但持公开公钥者可生成另一份合法密文，不能用 age 或和密文同放一桶的摘要代替来源认证。不改现有作业的定时、不向真实 D1 写入；异常先看固定阶段错误，别打开请求体调试。

2. 首份回执成功后，在巡检的受限 `/etc/surreal-ck-backup-monitor/rclone.conf` 中配置能读本任务对象的只读别名。别覆盖旧别名；继续以原来的 root:root 0600 保存。运维本机计算来源标识，账号和库值与 `backup.env` 完全一致：

   ```sh
   printf '%s:%s' "$CF_ACCOUNT_ID" "$D1_UUID" | sha256sum
   ```

   在 `/etc/surreal-ck-backup-monitor/monitor.env` 一次改入下面两个字段（不要在 job 运行时改旧配置）：
   ```dotenv
   IDP_D1_MONITOR_REMOTE=<巡检只读别名>:<同一个桶>/idp-d1
   IDP_D1_SOURCE_SHA256=<上一步 SHA-256 的 64 位小写十六进制值>
   ```

   ```sh
   sudo systemctl start sck-backup-monitor@freshness.service
   sudo systemctl start sck-backup-monitor@integrity.service
   for mode in freshness integrity; do
     sudo systemctl show "sck-backup-monitor@$mode.service" -p Result -p ExecMainStatus
     sudo journalctl -u "sck-backup-monitor@$mode.service" -n 12 --no-pager
   done
   ```

   两种模式应各有 `kind=idp-d1 … status=ok`，且旧两路结果照常报告；freshness 读可信回执并核对象大小、integrity 还校验完整密文摘要。两项变量未配置只表示 D1 未登记，不算通过；只配一项、回执缺失或过期、损坏或来源不匹配应报失败。用隔离夹具测试这些负例，不移动/破坏生产对象或故意污染真实 incident。

3. `sudo systemctl enable --now sck-idp-d1-backup.timer`，然后 `systemctl list-timers sck-idp-d1-backup.timer --all`，读回下一次是 **05:15 UTC**。如错过计划时间，Persistent timer 可能立即补跑；若当前有其他备份跑，不要启动 timer 到它结束为止。首个定时回执与人工首轮分开记录。每次检查仅回传 UTC、工具版本、阶段、计数、字节数、摘要比对布尔值、两种巡检结果和必要的公司 incident ID。

## 4. 只读恢复验收和回退

- 下载到离线受限目录。恢复操作者从独立保管方选取预期时点的可信回执，设置 `TRUSTED_RECEIPT`（本地回执）、`DOWNLOADED_CIPHERTEXT`（保持原文件名）、`EXPECTED_OBJECT`（选定的对象名）和 `EXPECTED_SOURCE_SHA256`（与巡检相同，由可信源配置独立算出）。四项一致才解密：

  ```sh
  python3 - "$TRUSTED_RECEIPT" "$DOWNLOADED_CIPHERTEXT" "$EXPECTED_OBJECT" "$EXPECTED_SOURCE_SHA256" <<'PYTHON'
  import hashlib, json, re, sys
  from pathlib import Path
  receipt_file, ciphertext, object_name, source = sys.argv[1:]
  r = json.loads(Path(receipt_file).read_text(encoding="utf-8"))
  p = Path(ciphertext)
  if not (r.get("version") == 1 and r.get("stage") == "verified_remote"
          and re.fullmatch(r"idp-d1-[0-9]{8}T[0-9]{6}Z\.sql\.age", object_name)
          and r.get("object") == p.name == object_name
          and re.fullmatch(r"[0-9a-f]{64}", source)
          and r.get("source_sha256") == source
          and type(r.get("bytes")) is int and r["bytes"] > 0
          and p.stat().st_size == r["bytes"]):
      sys.exit("receipt_or_size_mismatch")
  with p.open("rb") as f:
      digest = hashlib.sha256()
      for chunk in iter(lambda: f.read(1024 * 1024), b""):
          digest.update(chunk)
  if digest.hexdigest() != r.get("sha256"):
      sys.exit("ciphertext_digest_mismatch")
  print("trusted_receipt_match=true")
  PYTHON
  ```

  上述检查不替代回执来源核验。随后用 README 的校验器核全表、行数、序列、DDL/约束、完整性、外键。真实数据不导入联网 Worker；登录冒烟只用清洁隔离环境中的合成库。见 [身份材料恢复](identity-material-recovery.md) 对原有 TOTP、原公开签名身份连续性的额外验收。
- 止损先 `sudo systemctl disable --now sck-idp-d1-backup.timer`。如当轮仍在运行，确认状态后 `sudo systemctl stop sck-idp-d1-backup.service`；保留已回读对象、可信回执和失败元数据，不删除其他备份。撤除两个新巡检变量，再决定是否恢复原脚本；若恢复，用 `/root/idp-d1-preinstall/` 里的原 `sck-backup-monitor`、`sck-ops-alert` 和 `monitor.env`，保留生产后续合法改动，不能盲覆盖。禁用 timer 后可拆除新单元、`daemon-reload`，撤销本任务 D1/R2 专用凭据。回退不还原 D1，也不动旧两路 timer。
