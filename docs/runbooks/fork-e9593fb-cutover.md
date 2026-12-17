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
2. SOLE 组合测试通过（true 期建库→切 false→两版本并发 DDL→同时重启，单轮完整序列）
3. 本操作单全程走查通过（演练机，含 revert-legacy，每段实际输出在案）
4. 本操作单第 0 段核对脚本两段全 PASS（prepare 之后、adopt 之前再跑一次）
5. 活跃会议房间为 0、无进行中发布（核对脚本含）
6. 冻结窗口外

xv 行丢失案件已结案：演练脚本 bug——orchestrate 写基础行与 phase36 计数未传 ns/db 落到默认库 main/ws，phase46 核对显式用 xver/t，两次计数不是同一个库；引擎无责，数据自始至终完整。教训已固化：行数核对必须带显式库名口径。

约定：所有命令在生产主机执行；`<色>` 为当前活跃色的对面。全程不要在任何情况下执行 `podman image prune`。

---

## 第 0 段：安装前核对（只读，全 PASS 才继续）

```bash
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/sck-pre-adopt-verify.sh \
  "ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:0668c92f87582e77dbc035ebd7352782f82e8e9a46d5e86f86fc803710952935"
```

预期：第一段「安装前必须通过」全 PASS；第二段此时 FAIL 11/14/16 属预期（文件未安装）。
判停：第一段任何 FAIL——停止，FAIL 行发维护者，不做任何安装。

## 第 1 段：镜像导入（已由维护者完成——核对即可，不要重做）

维护者已在生产用 `podman pull oci-archive:` 完成正式导入，实证事实：

- 镜像 ID：`e3e124a5a3fb…`（arm64 config）
- 标签：`ghcr.io/mainlistactivity/surrealdb-native-quota:keep-e9593fbb`
- 按 repo@index digest 与按标签运行均输出 `4.0.1-native-quota.5+sha.e9593fbbb423`，aarch64
- 回退镜像 `keep-d60e4e45`、`keep-34b789f5` 均在且能运行

核对命令（只读）：

```bash
# 1.1 候选镜像存在、版本与架构正确
podman run --rm --pull=never --network=none --cgroups=disabled \
  ghcr.io/mainlistactivity/surrealdb-native-quota:keep-e9593fbb version
# 预期: 4.0.1-native-quota.5+sha.e9593fbbb423 for linux/arm64（或 aarch64）
# 判停: 提交串不是 e9593fbbb423 或架构非 arm64/aarch64——停止，输出发维护者

# 1.2 候选与回退镜像均有 keep 标签
python3 - << 'EOF'
import subprocess, sys
out = subprocess.run(["podman", "images", "--format", "{{.Repository}} {{.Tag}}"],
                     capture_output=True, text=True).stdout
keeps = [l for l in out.splitlines() if "keep" in l]
print(f"keep 标签镜像 {len(keeps)} 个:", *keeps, sep="\n  ")
need = ["keep-e9593fbb", "keep-d60e4e45"]
missing = [n for n in need if not any(n in k for k in keeps)]
if missing:
    sys.exit(f"FAIL: 缺 {missing}")
print("keep 标签核对 ok")
EOF
```

预期：候选+两个回退 keep 标签齐全。判停：任一缺失——发维护者，不自行补。

## 第 2 段：peer key、drain.netrc、SOLE=false——旧单元一次重启完成

三样东西合并进**旧单元的唯一一次重启**，不要分开重启。

```bash
# 2.1 peer key：只写共享 surrealdb.env 一处（check_peer_key 与核对脚本第 26 项都读这里）。
# 已存在则复用，绝不生成第二把——两色与旧单元必须同一把。
envfile=/etc/surrealdb/surrealdb.env
if grep -q '^SURREAL_LIVE_PEER_KEY=' "$envfile"; then
  echo "peer key 已存在——复用"
else
  key=$(head -c32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  [ ${#key} = 64 ] && echo "SURREAL_LIVE_PEER_KEY=$key" | sudo tee -a "$envfile" > /dev/null
  unset key
  echo "peer key 已写入（值不回显）"
fi
# peer key 走共享 env-file 自动进旧单元与两色容器。FORWARD/ENDPOINT 是模板控制变量：
# 两色由模板按色注入，共享 env 里的同名行对两色无效（模板赢），所以 2.3 写法是安全的。

# 2.2 drain.netrc：从 surrealdb.env 读凭据直接写文件，全程不回显、密码不上命令行
sudo python3 - << 'EOF'
import os, stat
values = {}
for line in open("/etc/surrealdb/surrealdb.env"):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        k, _, v = line.partition("=")
        values[k.strip()] = v.strip().strip("'").strip('"')
user = values.get("SURREAL_USER") or values.get("SURREAL_ROOT_USER")
pw = values.get("SURREAL_PASS") or values.get("SURREAL_ROOT_PASS")
assert user and pw, "surrealdb.env 缺 root 凭据"
with open("/etc/surrealdb/drain.netrc", "w") as f:
    f.write(f"machine 127.0.0.1 login {user} password {pw}\n")
os.chmod("/etc/surrealdb/drain.netrc", 0o600)
print("drain.netrc 已写入 0600（值不回显）")
EOF
stat -c '%a %U' /etc/surrealdb/drain.netrc   # 预期: 600 root
```

**2.3 旧单元的 LIVE peer 能力（重叠期互通分析）**：

- 旧单元读同一个共享 env-file，`SURREAL_LIVE_PEER_KEY` 与下面的 `SURREAL_LIVE_PEER_FORWARD=true` 随之生效。
- 影响方向：**只写 key 不写 ENDPOINT 时**，旧单元能发不能收——新色写入产生的事件可以转发给旧单元上的订阅（旧单元能验证 key），但旧节点不发布自己的地址，新色解析不到它，**旧单元上的订阅收不到新色写入的事件**。时长：只在 adopt 自动窗口内（旧单元随后即停），结束后无影响。
- 是否补 endpoint：**补**。代价为零——共享 env 写 `SURREAL_LIVE_PEER_ENDPOINT=http://127.0.0.1:8000`：对两色无效（模板按色注入覆盖，configure 不携带模板控制变量），对旧单元恰好是正确值。adopt 完成后该行失效无意义，stop-old 后删除即可。

```bash
# 2.3 写入转发开关与旧单元 endpoint（共享 env，两色不受影响，理由如上）
grep -q '^SURREAL_LIVE_PEER_FORWARD=' "$envfile" || echo "SURREAL_LIVE_PEER_FORWARD=true" | sudo tee -a "$envfile" > /dev/null
grep -q '^SURREAL_LIVE_PEER_ENDPOINT=' "$envfile" || echo "SURREAL_LIVE_PEER_ENDPOINT=http://127.0.0.1:8000" | sudo tee -a "$envfile" > /dev/null

# 2.4 SOLE=false 与上述 env 合并进同一次旧单元重启
grep '^SURREAL_TIKV_SOLE_CATALOG_WRITER' "$envfile"   # 必须是 false；若是 true 先改 false
sudo systemctl restart surrealdb.service
curl -fsS --max-time 4 http://127.0.0.1:8000/health && echo legacy-ok
```

判停：旧库在 true 下不得 adopt（sole=true 期目录与集群分叉会导致行按旧 ID 孤儿化——演练已实证）；重启后 8000 不健康——还原 env 改动发维护者。

## 第 3 段：prepare + adopt 前核对

```bash
# 3.1 preflight
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh preflight
# 预期各项 ok 含 drain.netrc 0600、镜像 exists+keep、podman-auto-update.timer 停用、内存≥13G、反代恰好 1 条
# 判停：任何 ABORT——按提示修，不要跳过

# 3.2 prepare 新色
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh prepare <色> \
  --image ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:0668c92f87582e77dbc035ebd7352782f82e8e9a46d5e86f86fc803710952935 \
  --expect-commit e9593fbbb423c16b20f7ee12c5999ea56872bc51
# --image 不可省：首次 adopt 无既有色配置，configure 会沿用旧单元镜像引用（旧版）
# 预期：版本门输出「版本门 ok: 提交 e9593fbbb423…、架构 arm64」+「keep 标签核验 ok」
# 版本门是硬中止：用写进单元的同一个引用实跑 version，提交/架构不符即拒绝——
# 引用解析到错误二进制或错误架构在这一步现形
# 判停：版本门 ABORT——停止，输出发维护者；keep 核验失败——回第 1 段核对

<<<<<<< Updated upstream
# 3.3 adopt 前最后一次完整核对（此时第二段必须也全 PASS：
# 02 旧单元在运行——成立；22 18000 空闲——成立，adopt 后这两个条件不再同时成立）
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/sck-pre-adopt-verify.sh
||||||| Stash base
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
=======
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
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/sck-pre-adopt-verify.sh \
  "ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:0668c92f87582e77dbc035ebd7352782f82e8e9a46d5e86f86fc803710952935"
>>>>>>> Stashed changes
```

预期：两段全 PASS。判停：任何 FAIL——修好再 adopt，不要带病进。

## 第 4 段：adopt（窗口内自动发生的事）

```bash
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh adopt <色>
# 脚本内部已 systemd-run 脱离 SSH（unit 名 sck-bg-adopt-<时间戳>），命令立即返回
journalctl -u 'sck-bg-adopt-*' -f
```

adopt 窗口内脚本**自动**依次完成（无需人工干预，了解即可）：stage1 改写 Caddy 并 reload 切走公网 → 稳态观察 SETTLE_SEC → stage2 预检 → **停旧单元**、环回代理接管 8000 → drain 排空 → 新色接管。adopt 完成时只剩新色在跑——**不存在 adopt 后的人工双节点重叠期**，双节点并行只发生在窗口内几分钟。失败自动还原（Caddyfile.backup + reload + 拉起 legacy）。

预期关键行：stage1 reload 完成、stable-port takeover 空窗毫秒数、8000 健康、adopted marker 落盘。
中断时长预期（drill 实测，演练机数字，仅趋势，需生产复核）：秒级。
判停：日志 ABORT——脚本已自动还原，确认 `curl http://127.0.0.1:8000/health` 后排查，原因不明不重试。

## 第 5 段：adopt 后人工核对清单（与 adopt 前核对不同的另一套）

```bash
# 5.1 形态核对
systemctl is-active surrealdb-bg@<色>.service     # 预期 active
systemctl is-active surrealdb.service            # 预期 inactive/dead（已被停，且 legacy guard 挡住重启）
curl -fsS http://127.0.0.1:8000/health && echo 8000-ok
curl -fsS http://127.0.0.1:8080/health && echo origin-ok   # origin 健康口 127.0.0.1:8080

# 5.2 行数核对（只读脚本，adopt 前快照 vs adopt 后快照——见 5.3）
# 5.3 监控跟随：HOST_HEALTH_UNITS 已写进 ops-alert.env 含新色不含 surrealdb.service
grep '^HOST_HEALTH_UNITS' /etc/surreal-ck-host-health/ops-alert.env
# 验证：systemctl stop 旧单元不产生 critical（它已停）；真正接流色异常才告警

# 5.4 LIVE 自验：订阅后等 2s 写入，确认事件到达（冷启动实测亚秒级，窗口可忽略）
```

**行数核对流程**（第 3.3 段 adopt 前核对通过后立即做第一次）：

```bash
sudo python3 /home/ubuntu/surreal_ck/scripts/deploy/sck-rowcount-snapshot.py snap /root/rows-before.json
# …adopt 完成后：
sudo python3 /home/ubuntu/surreal_ck/scripts/deploy/sck-rowcount-snapshot.py snap /root/rows-after.json
sudo python3 /home/ubuntu/surreal_ck/scripts/deploy/sck-rowcount-snapshot.py diff /root/rows-before.json /root/rows-after.json
```

怎样区分正常写入与异常：重叠窗口内有写入负载的表出现小差值正常；业务静止表差值必须为 0；「表消失」一行也不该出现——出现即发维护者，不要继续。

**以后 blue↔green switch 时的重叠核对**（不在本次 adopt 范围）：switch 才有真正的双色并行期，那时才做两侧并行写入/LIVE 互通/行数三读法核对，清单届时另附。

## 第 6 段：stop-old 与可选重启验证

```bash
# 6.1（可选，维护者另行安排，不作为 stop-old 前提——演练机已验过）
# reboot 后确认：新色自动起（active）、surrealdb.service 被 legacy guard 挡住（inactive/failed）

# 6.2 stop-old
sudo bash /home/ubuntu/surreal_ck/scripts/deploy/surrealdb-bg-update.sh stop-old <旧色>
# stop-old 后旧色镜像必须还在（drill 用真实 podman prune -f 实证 keep 保护）：
python3 -c "
import subprocess
out = subprocess.run(['podman','images','--format','{{.Id}} {{.Repository}} {{.Tag}}'],capture_output=True,text=True).stdout
keeps=[l for l in out.splitlines() if 'keep' in l]
print(f'keep 标签镜像 {len(keeps)} 个'); assert keeps, 'FAIL: 无 keep 镜像'
"
# 6.3 清理：共享 env 里的 SURREAL_LIVE_PEER_ENDPOINT 行已失效，删除（key 与 FORWARD 保留，switch 要用）
sudo sed -i '/^SURREAL_LIVE_PEER_ENDPOINT=/d' /etc/surrealdb/surrealdb.env
```

## 回退总入口

| 阶段 | 回退命令 |
| --- | --- |
| adopt 中途失败 | 自动还原（Caddyfile.backup+reload+拉起 legacy）；人工确认 8000 健康 |
| adopt 完成后短时间内 | `revert-legacy` + 立即跑 rows diff，逐表核对（孤儿行教训：count 一致≠同一批行，**必须抽表 SELECT id 核对主键样本**） |
| stop-old 后 | `rollback <色>`（镜像有 keep 标签仍在主机） |

revert 后行数核对加码：除 diff 外，对核心业务表 `SELECT id FROM <表> LIMIT 50` 抽样比对前后主键集合——drill 实证过目录 ID 分歧会让 count 看起来合理但行根本不是同一批。

判停通讯：任何 ABORT、行数差异、「表消失」、主键样本不一致——停止操作，原文输出发维护者，不自行变通。
