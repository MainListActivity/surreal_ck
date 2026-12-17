# e9593fb 切流终版操作单

候选：`MainListActivity/surrealdb` 提交 `e9593fbbb423c16b20f7ee12c5999ea56872bc51`，Release `candidate-e9593fbbb423c16b20f7ee12c5999ea56872bc51`。
镜像事实（复验已核对，导入后必须一致）：

- OCI tar sha256：`73072f1dc3a2da752cf419a0fb6a75169f87f6303a81ee8f9266e5f5795a28d6`
- index digest：`sha256:0668c92f87582e77dbc035ebd7352782f82e8e9a46d5e86f86fc803710952935`
- arm64 manifest digest：`sha256:2c79c670c981410bea5d5f94fe71e632b8b124a160d95cddc3da369aee845d56`
- 镜像 ID：`sha256:e3e124a5a3fb785178a19b09f14c021378c9410c8d414e2c78b923812c1d3fd5`
- receipt：storage_backend=tikv，feature 列表含 allocator

前置门禁（缺一不可）：

1. arm64 真机契约运行绿（fork-arm64-contract workflow，运行编号记录在案）
2. 本操作单第 0 段核对脚本两段全 PASS
3. 活跃会议房间为 0、无进行中发布（核对脚本含）
4. 冻结窗口外

约定：所有命令在生产主机执行；`<色>` 为当前活跃色的对面（脚本 `active_color` 自判，prep 命令输出会写明）。全程不要在任何情况下执行 `podman image prune`。

---

## 第 0 段：安装前核对（只读，全 PASS 才继续）

```bash
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/sck-pre-adopt-verify.sh
```

预期输出：第一段「安装前必须通过」全 PASS；第二段此时 FAIL 11/14/16 属预期（文件未安装）。
判停：第一段任何 FAIL——停止，把 FAIL 行发给维护者，不做任何安装。

## 第 1 段：镜像导入 + keep 标签（事故防线）

```bash
# 1.1 传输 OCI 包到主机（本地执行）
scp surreal-native-quota.e9593fb.oci.tar prod:/root/sck-db-images/

# 1.2 核对 sha256（生产）
cd /root/sck-db-images
echo "73072f1dc3a2da752cf419a0fb6a75169f87f6303a81ee8f9266e5f5795a28d6  surreal-native-quota.e9593fb.oci.tar" | sha256sum -c -
```

预期：`surreal-native-quota.e9593fb.oci.tar: OK`。判停：不一致——重传，不导入。

```bash
# 1.3 导入并核对镜像 ID
podman load -i surreal-native-quota.e9593fb.oci.tar
podman image inspect sha256:e3e124a5a3fb785178a19b09f14c021378c9410c8d414e2c78b923812c1d3fd5 --format '{{.Id}}' 
```

预期：输出 `e3e124a5a3fb…` 即镜像在。判停：inspect 失败——导入损坏，重传重来。

```bash
# 1.4 立即打 keep 标签（防 podman 悬空清理——回退镜像事故防线，不可省）
podman tag sha256:e3e124a5a3fb785178a19b09f14c021378c9410c8d414e2c78b923812c1d3fd5 localhost/surrealdb-keep:e9593fbbb423
# 回退镜像同样必须有 keep（核对，不补就停）
podman image exists localhost/surrealdb-keep:d60e4e45cd && echo keep-d60e4e45 ok
podman image exists localhost/surrealdb-keep:34b789f5 && echo keep-34b789f5 ok
```

预期：三行确认。判停：任一缺失——补上再继续；按 digest 引用的镜像无标签即悬空，主机每日 prune 类任务会删（生产已出过一次事故）。

## 第 2 段：peer key 与 drain.netrc 生成

```bash
# 2.1 peer key：64 位 hex，两色共用其一，写进蓝绿 env 目录两色文件
install -d -m 700 /etc/surrealdb
key=$(head -c32 /dev/urandom | od -An -tx1 | tr -d ' \n')
echo "生成（只显示长度）: ${#key}"   # 预期 64
# 写入两色 env（路径以 prepare 输出为准，示例）：
for c in blue green; do
  f=/etc/surrealdb/blue-green/$c.unit.env
  touch "$f" && chmod 600 "$f"
  grep -q '^SURREAL_LIVE_PEER_KEY=' "$f" || echo "SURREAL_LIVE_PEER_KEY=$key" >> "$f"
done
# 两色必须同一个 key；重复执行不得生成第二个 key——preflight 的 check_peer_key 会校验格式

# 2.2 drain.netrc：root 凭据供排空期 curl 校验，0600
umask 077
printf 'machine 127.0.0.1 login root password %s\n' '<root密码>' > /etc/surrealdb/drain.netrc
chmod 600 /etc/surrealdb/drain.netrc
stat -c '%a %U' /etc/surrealdb/drain.netrc
```

预期：`600 root`。判停：权限不对——修正再继续（preflight 会卡）。

## 第 3 段：旧库切 SOLE=false（adopt 前提，顺序不可颠倒）

```bash
# 编辑 surrealdb env（路径按生产实际，例 /etc/surrealdb/surrealdb.env）
grep '^SURREAL_TIKV_SOLE_CATALOG_WRITER' /etc/surrealdb/surrealdb.env
# 必须是 false；若是 true：改为 false 并 systemctl restart surrealdb.service，等健康后继续
curl -fsS --max-time 4 http://127.0.0.1:8000/health && echo legacy-ok
```

判停：旧库在 true 下——不得 adopt（目录定义在双写期互相不可见，重叠期行为未验证）。

## 第 4 段：prepare + adopt

```bash
# 4.1 preflight
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh preflight
# 预期：各项 ok 含 drain.netrc 0600、双镜像 exists+keep、podman-auto-update.timer 停用、内存≥13G、反代恰好 1 条
# 判停：任何 ABORT——按提示修，不要跳过

# 4.2 prepare 新色（导入镜像引用、写 unit/env、装 Caddy snippet）
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh prepare <色>
# 预期：结尾显示新色 unit 名与端口；prepare 自动打 `localhost/surrealdb-keep:<commitish>` 标签并输出「keep 标签: …」，打不上会拒绝继续；新色未接流
# 判停：镜像引用不存在/keep 打不上——查第 1 段

# 4.3 adopt（自动含失败还原：Caddyfile.backup + reload + 拉起 legacy）
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh adopt <色>
# 脚本内部已用 systemd-run 脱离 SSH 会话（unit 名 sck-bg-adopt-<时间戳>），命令立即返回
journalctl -u 'sck-bg-adopt-*' -f   # 观察；或 journalctl -u 后按实际 unit 名
```

预期输出关键行：stage1 reload 完成、8000 健康、phase 标记落盘、`adopted` marker 存在。
中断时长预期（drill 实测，qemu 演练机数字，仅趋势，需生产复核）：秒级——公网在 stage1 reload 已切走。
判停：日志出现 ABORT——脚本已自动还原，确认 8000 健康 `curl http://127.0.0.1:8000/health` 后排查，不要重试直到原因查明。

```bash
# 4.4 adopt 后核对脚本第二段
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/sck-pre-adopt-verify.sh
```

预期：两段全 PASS。判停：FAIL——逐项核对，必要时 `revert-legacy`。

## 第 5 段：重叠期验证（新旧并行，持续 DDL/写入/LIVE）

```bash
# 5.1 两侧写入核对（drain.netrc 认证）
curl -fsS --netrc-file /etc/surrealdb/drain.netrc -X POST http://127.0.0.1:8000/sql \
  -H 'Accept: application/json' -d 'USE NS _system DB _system; SELECT count() FROM <逐表> GROUP ALL;'
# 5.2 LIVE 验证：订阅建立后等 ≥10s 再写（传播窗口），两侧互查跨色事件
# 5.3 监控跟随：ops-alert.env 的 HOST_HEALTH_UNITS 已含新色单元不含 surrealdb.service
grep '^HOST_HEALTH_UNITS' /etc/surreal-ck-host-health/ops-alert.env
# 预期含 surrealdb-bg@<色>.service；systemctl stop 旧单元不产生 critical，停新色才产生
```

已知行为（写入报告确认）：重叠期双写 TiKV 事务冲突概率约 0.1% 单次，应用无写级重试，用户极小概率见一次可重发的失败——可接受窗口代价。LIVE 跨色转发双向可用，前提是 endpoint=各自己端口（模板已对，不要改）；新订阅数秒内写入漏通知属传播窗口，客户端快照读补偿。

判停（进 5.4 回退）：幻影写/丢失（成功数≠实际行数）、LIVE 完全不通且配置核对无误、目录定义跨色不可见、任何数据面 critical 告警。

```bash
# 5.4 重叠期回退命令
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh revert-legacy
# 同样内部 systemd-run；journalctl 观察 sck-bg-revert-legacy-*
# 还原后必须逐表核对行数（xv 异常未复现但 OPEN，核对是底线）：
# 对每业务表比较新旧两侧 count，差异表发维护者
```

## 第 6 段：整机重启验证后 stop-old

```bash
# 6.1 重启验证（维护者择窗口）：reboot 后确认新色自动起、旧色被 legacy guard 挡住
systemctl is-active surrealdb-bg@<色>.service   # 预期 active
systemctl is-active surrealdb.service          # 预期 inactive/failed（ConditionPathExists 挡住）
# 6.2 stop-old
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh stop-old <旧色>
# 判停：stop-old 后旧色镜像必须还在——drill 已用真实 podman prune -f 实证 keep 标签保护
podman image exists localhost/surrealdb-keep:d60e4e45cd && echo 回退镜像仍在
```

## 回退总入口

| 阶段 | 回退命令 |
| --- | --- |
| adopt 中途失败 | 自动还原（Caddyfile.backup+reload+拉起 legacy）；人工确认 8000 健康 |
| 重叠期 | `revert-legacy` + 逐表行数核对 |
| stop-old 后 | `rollback <色>`（镜像有 keep 标签仍在主机） |

判停通讯：任何 ABORT、幻影/丢失、行数差异——停止操作，把原文输出发维护者，不自行变通。
