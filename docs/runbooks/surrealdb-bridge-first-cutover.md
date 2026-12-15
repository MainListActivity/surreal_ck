# 一次性停机执行稿：SurrealDB .5 → bridge

只供 tomas 在明确批准的窗口执行。提前通知会话，避开会议房间、其他 agent 实测、origin 发布和备份窗口。首切只更换计算节点镜像，保留原有 `127.0.0.1:8000`、PD、TiKV 和 Caddy 后端地址；不启用 LIVE peer，不在同一 TiKV 上重叠启动 .5 和 bridge。已建立的 WS 会断开，旧 LIVE 不补发。稳定入口改造及后续切流见[蓝绿 Runbook](surrealdb-blue-green.md)。

**预留 10 分钟，计划用户可见中断约 2–5 分钟**（不是生产测量值）：最多 45 秒停旧服务，最多 90 秒等待 bridge 的两个探针，约 30–90 秒核对身份、Origin 和恢复代理。若需要在同一窗口重新备份、等待 TiKV 恢复或做快照恢复，另行估算并重排；不要把备份耗时纳入这个估计。超过 90 秒未就绪即终止首切并判定回退路径，不延长试错。

## 窗口前：核验和预置（不改在用服务）

1. dbe 从 [GitHub Release](https://github.com/MainListActivity/surrealdb/releases/tag/candidate-d60e4e45e7b505b182e42e0c2c8a1063e6092cb5) 独立下载，复算 SHA256SUMS，核对 OCI manifest/config 的 `linux/arm64`、镜像内 ELF、receipt 源提交与 `storage_backend=tikv`；在独立机器跑真实 TiKV 双节点用例并回传完整日志。候选没有 keyless 签名或 SLSA provenance，不是常规签名晋升回执。未拿到 dbe 证据，不开窗。
2. 按[异地备份与隔离恢复](surrealdb-offsite-backup.md)同时核对 `/var/lib/surreal-ck-backup/receipts/latest.json` 与 `/var/lib/surrealdb-offsite-backup-receipts/` 内对应回执，在受控终端确认 TiKV、源 SHA、时间和异地密文哈希；准备已验证的回读/恢复点及其 RPO。若需要切换点备份，则另排围栏窗口并在切换前完成，禁止在生产 TiKV 上试恢复。
3. 保存主机当前生效的单元和镜像。只在找到一个经人工复核、含当前不可变引用的实际生效 drop-in 后执行以下命令。若有覆盖、二进制 bind mount 或运行参数与预期不符，停止并修订执行稿，不生成一个覆盖所有参数的新单元。

   ```bash
   set -euo pipefail
   sudo systemctl show surrealdb.service -p FragmentPath -p DropInPaths -p TimeoutStopUSec
   sudo systemctl is-active sck-tikv-pd.service sck-tikv-store.service surrealdb.service surreal-ck-hono.service
   sudo podman exec surrealdb /surreal version # 必须为 4.0.1-native-quota.5+sha.34b789f56a49
   old_image=$(sudo podman inspect --format '{{.ImageName}}' surrealdb)
   repo=ghcr.io/mainlistactivity/surrealdb-native-quota
   [[ "$old_image" == "$repo"@sha256:* ]]
   sudo podman image exists "$old_image"
   read -r -p '实际生效的 drop-in 绝对路径: ' dropin
   sudo test -f "$dropin"
   state=$(sudo mktemp -d /var/lib/surrealdb-bridge-cutover.XXXXXXXX)
   sudo cp -a -- "$dropin" "$state/original.conf"
   sudo cp -a -- /etc/surrealdb/surrealdb.env "$state/surrealdb.env"
   sudo systemctl cat surrealdb.service | sudo tee "$state/effective-unit.txt" >/dev/null
   curl -fsS --max-time 5 http://127.0.0.1:8000/capabilities |
     python3 -c '
   import json, sys
   data = json.load(sys.stdin)
   storage = data["storage"]
   if storage["backend"] != "tikv" or storage["ready"] is not True:
       sys.exit("TiKV 未就绪")
   print(json.dumps(data))
   ' |
     sudo tee "$state/capabilities-before.json" >/dev/null
   printf '回退目录：%s\n' "$state"
   ```

4. 在资产目录核对哈希后，以 root Podman 存储预置镜像并检查不可变引用。若本机存储不能保留摘要，停止；由运维在受控 registry 导入同一 OCI manifest 后按 digest 拉取并复核，禁止用可变 tag 启动。

   ```bash
   sha256sum -c SHA256SUMS
   receipt=native-quota-release-candidate.json
   bridge_sha=$(python3 -c 'import json, sys; print(json.load(sys.stdin)["source"]["git_sha"])' < "$receipt")
   [[ "$bridge_sha" == d60e4e45e7b505b182e42e0c2c8a1063e6092cb5 ]]
   digest=$(python3 -c '
   import json, sys
   receipt = json.load(sys.stdin)
   if receipt["capability"]["storage_backend"] != "tikv":
       sys.exit("receipt storage_backend 不是 tikv")
   print(receipt["image"]["platform_digests"]["arm64"])
   ' < "$receipt")
   [[ "$digest" == sha256:eb597f21d8fcd08546cccfa69ad4e137e94a4d1704744890c8ef532822a58660 ]]
   bridge_image="$repo@$digest"
   sudo skopeo copy oci-archive:native-quota-image.oci.tar \
     "containers-storage:$repo:bridge-${bridge_sha:0:12}-tikv"
   sudo podman image exists "$bridge_image"
   test "$(sudo podman image inspect --format '{{.Os}}/{{.Architecture}} {{.Digest}}' "$bridge_image")" = "linux/arm64 $digest"
   sudo podman run --rm --pull=never --network=none "$bridge_image" version
   ```

5. 生成候选 drop-in：只换镜像引用。确认镜像预检与启动都指向新摘要；启动权限、资源限制、TLS、PD 地址、日志路径、超时和写栅栏排空均不变。下列命令只写回退目录；不要把 diff 粘进公开日志。

   ```bash
   sudo python3 - "$state" "$old_image" "$bridge_image" <<'PY'
   from pathlib import Path
   import sys
   state, old, new = sys.argv[1:]
   root = Path(state)
   original = (root / "original.conf").read_text()
   if original.count(old) not in (1, 2) or "ExecStart=" not in original:
       raise SystemExit("当前 drop-in 不符合单镜像替换假设")
   (root / "candidate.conf").write_text(original.replace(old, new))
   PY
   sudo diff -u -- "$state/original.conf" "$state/candidate.conf" || test "$?" -eq 1
   ```

## 窗口内：按顺序执行

1. 从测试方拿到停流确认；按照经现场验证的 Caddy 维护配置阻断公网数据库 HTTP / WSS（503 + Retry-After），确认没有接流；暂停所有绕过 Origin 的定时写入。停止 Origin，避免其在数据库不可用或探测期间自动启动迁移。不要直接复用备份围栏的 Caddy 改写或旗标跨重启。用 `changed_at=$(date -u '+%F %T')` 记录用户可见中断开始的 UTC 时间。
2. 在保持维护模式的前提下执行：

   ```bash
   sudo systemctl stop surreal-ck-hono.service
   sudo systemctl stop surrealdb.service
   if sudo podman container exists surrealdb; then
     echo '旧容器未停止，保持维护并中止' >&2
     exit 1
   fi
   sudo install -o root -g root -m 0600 -- "$state/candidate.conf" "$dropin.pending"
   sudo mv -T -- "$dropin.pending" "$dropin"
   sudo systemctl daemon-reload
   sudo systemctl start surrealdb.service
   timeout 90 bash -c 'until curl -fsS --max-time 2 http://127.0.0.1:8000/ready >/dev/null &&
     curl -fsS --max-time 2 http://127.0.0.1:8000/health >/dev/null; do sleep 1; done'
   sudo systemctl is-active sck-tikv-pd.service sck-tikv-store.service surrealdb.service
   test "$(sudo podman inspect --format '{{.ImageName}}' surrealdb)" = "$bridge_image"
   sudo podman exec surrealdb /surreal version
   curl -fsS http://127.0.0.1:8000/capabilities | python3 -c '
   import json, sys
   data = json.load(sys.stdin)
   storage = data["storage"]
   if storage["backend"] != "tikv" or storage["ready"] is not True or data["build"]["git_sha"] != sys.argv[1]:
       sys.exit("bridge capability 读回不匹配")
   print(json.dumps({key: data[key] for key in ("storage", "build", "fork")}))
   ' "$bridge_sha"
   sudo podman inspect --format '{{range .Config.Env}}{{println .}}{{end}}' surrealdb |
     grep -Fx 'SURREAL_QUOTA_WRITE_FENCE_DRAIN=true'
   ```

   核对 capability 的存储认证状态与切换前读回相同；检查数据库本次启动日志没有迁移、存储格式、鉴权、节点注册或配额错误。用既有只读备份/运维探针确认仍经 `:8000` 访问 TiKV，不启动备份任务。
3. 仅在数据库读回通过、且无 Origin 围栏旗标时启动 Origin。等待 `http://127.0.0.1:8080/health` 返回 `status=ok, surrealdb=up`，以 `journalctl --utc -u surreal-ck-hono.service --since "$changed_at UTC"` 核对本次启动无迁移租约错误。**仍在维护状态时**若检查失败，进入回退，不开放流量。
4. 按现场 Caddy 配置解除维护，记录结束 UTC；少量使用专用试用账号验证登录及 WSS 重连、新登记 LIVE、写入后另一标签页收到通知。对照测试工作区原生配额读回和记录数增量，删除测试记录后复核恢复基线；不运行全库 `REBUILD QUOTA`。核对公网及 Origin 健康后恢复定时写入。登记镜像摘要、前后版本、起止时间、探针结果及任何异常；Cloudflare 请求单次不超过 2,000、全天不超过 10,000。

## 回退

保持维护（已经开放则重新关闭），停止 Origin 和 bridge。先判断现场是否满足**原 TiKV 数据直接回退**的门槛：同一对镜像已在独立 TiKV 验证正反向；没有不兼容格式迁移、feature level/DDL/配额变更；bridge 上没有无法确认兼容的新写入。无法证明这些条件就**不要启动旧镜像读原 TiKV**。保留现场，按[原生配额 Runbook 的回退与恢复](native-quota-release-cutover.md#暂停恢复forward-fix-与回退)由 tomas 选择继续修复或恢复已核验的备份到隔离 TiKV、核对数据差异及批准 RPO 后再切回；无默认授权丢弃写入。

满足门槛时原子恢复旧 drop-in：

```bash
sudo systemctl stop surreal-ck-hono.service surrealdb.service
sudo podman image exists "$old_image"
sudo cp -a -- "$state/original.conf" "$dropin.rollback"
sudo mv -T -- "$dropin.rollback" "$dropin"
sudo systemctl daemon-reload
sudo systemctl start surrealdb.service
timeout 90 bash -c 'until curl -fsS --max-time 2 http://127.0.0.1:8000/ready >/dev/null &&
  curl -fsS --max-time 2 http://127.0.0.1:8000/health >/dev/null; do sleep 1; done'
test "$(sudo podman inspect --format '{{.ImageName}}' surrealdb)" = "$old_image"
sudo podman exec surrealdb /surreal version
sudo systemctl start surreal-ck-hono.service
```

复核 .5 capability（TiKV、原 SHA、写栅栏 drain）、Origin 健康和启动日志。都通过才恢复 Caddy 流量并做一次有界试用工作区验收，登记实际中断时间。任何一步失败都保留维护，不能以重启循环或删旧备份替代恢复。
