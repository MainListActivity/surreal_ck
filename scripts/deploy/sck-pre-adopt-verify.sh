#!/bin/bash
# sck-pre-adopt-verify.sh —— adopt 前生产形态核对（只读）
# 把演练机假设的主机事实逐条在生产验证：单元属性、drop-in、env 键名、端口监听者、
# Caddyfile 条数、目录属主、镜像引用、timer 状态。输出 PASS/FAIL，不输出任何值。
# 输出分两段：「安装前必须通过」「安装后、adopt 前必须通过」——每段都可以独立要求全 PASS。
# 用法: sudo bash sck-pre-adopt-verify.sh [候选镜像引用]
#   候选镜像引用（可省略，省略时候选镜像检查记 FAIL 提示补参数）：
#     形如 ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:<digest>
set -u
CANDIDATE_IMAGE="${1:-${SCK_CANDIDATE_IMAGE:-}}"
PASSN=0; FAILN=0
rep() { # rep <编号> <名称> <0|1>
  if [ "$3" = "0" ]; then echo "PASS $1"; PASSN=$((PASSN+1)); else echo "FAIL $1"; FAILN=$((FAILN+1)); fi
}

# ---- 常量从主脚本读取（不各写一份） ----
MAIN_SCRIPT=""
for c in /usr/local/sbin/surrealdb-bg-update.sh "$(dirname "$0")/surrealdb-bg-update.sh"; do
  [ -f "$c" ] && MAIN_SCRIPT="$c" && break
done
main_const() { # main_const <变量名> <兜底> —— 从主脚本 VAR=${ENV:-default} 行提取 default
  local v=""
  [ -n "$MAIN_SCRIPT" ] && v=$(grep -oE "^$1=\\\$\{[A-Z0-9_]+:-[^}]+\}" "$MAIN_SCRIPT" 2>/dev/null | head -1 | sed -E 's/.*:-([^}]+)\}/\1/')
  echo "${v:-$2}"
}
DRAIN_NETRC=$(main_const DRAIN_NETRC /etc/surrealdb/drain.netrc)
MIN_AVAIL_GB=$(main_const MIN_AVAIL_GB 13)
STABLE_PORT=$(main_const STABLE_PORT 8000)

echo "# adopt 前生产形态核对 $(date -u '+%F %T')Z（只读，不输出任何值）"
echo "# 常量取自 $MAIN_SCRIPT：drain.netrc/内存门槛/稳定端口与主脚本同一份"

echo
echo "===== 第一段：安装前必须通过 ====="

# ---- 1. legacy 单元属性（drill 假设：Restart=always/RestartSec=5/StandardOutput=null） ----
p=0
systemctl cat surrealdb.service 2>/dev/null | grep -q '^Restart=always' || p=1
systemctl cat surrealdb.service 2>/dev/null | grep -q '^RestartSec=5' || p=1
systemctl cat surrealdb.service 2>/dev/null | grep -q '^StandardOutput=null' || p=1
rep "01 legacy 单元 Restart/RestartSec/StandardOutput 属性" x $p

# ---- 2. legacy active 且稳定端口由 legacy 直占（非 caddy） ----
p=0
systemctl is-active --quiet surrealdb.service || p=1
curl -fsS --max-time 3 "http://127.0.0.1:${STABLE_PORT}/health" >/dev/null 2>&1 || p=1
ss -ltnp 2>/dev/null | grep -E "127\.0\.0\.1:${STABLE_PORT}\b" | grep -qi caddy && p=1
rep "02 legacy active 且稳定端口由 legacy 直占（非 caddy）" x $p

# ---- 3. hono 单元依赖含 surrealdb.service（drill 假设：adopt 要改写的依赖关系存在） ----
p=0
systemctl cat surreal-ck-hono.service 2>/dev/null | grep -qE '^(Wants|After)=.*surrealdb\.service' || p=1
rep "03 hono 单元 Wants/After 含 surrealdb.service" x $p

# ---- 4. host-health env 文件：存在、root:root 400、含 HOST_HEALTH_UNITS 行 ----
p=0
f=/etc/surreal-ck-host-health/ops-alert.env
[ -f "$f" ] || p=1
[ "$(stat -c '%U:%G' "$f" 2>/dev/null)" = "root:root" ] || p=1
[ "$(stat -c '%a' "$f" 2>/dev/null)" = "400" ] || p=1
sudo grep -q '^HOST_HEALTH_UNITS=' "$f" 2>/dev/null || grep -q '^HOST_HEALTH_UNITS=' "$f" 2>/dev/null || p=1
rep "04 host-health env 文件形态与 HOST_HEALTH_UNITS 键" x $p

# ---- 5. host-health.timer active；sck-ops-alert 存在可执行 ----
p=0
systemctl is-active --quiet sck-host-health.timer || p=1
[ -x /usr/local/sbin/sck-ops-alert ] || p=1
rep "05 host-health.timer active + ops-alert 可执行" x $p

# ---- 6. podman-auto-update.timer 已停用（镜像保卫前提） ----
p=0
systemctl is-enabled --quiet podman-auto-update.timer 2>/dev/null && p=1
systemctl is-active --quiet podman-auto-update.timer 2>/dev/null && p=1
rep "06 podman-auto-update.timer 停用" x $p

# ---- 7. 镜像引用：legacy 单元引用的镜像 podman image exists ----
# 取实际生效的 ExecStart（systemctl show 是叠层后的最终值）——不能取 systemctl cat 的第一个匹配，
# 那是被 drop-in 覆盖前的旧配置（生产实证误报 FAIL）。
p=0
esline=$(systemctl show surrealdb.service -p ExecStart --value 2>/dev/null)
img=$(echo "$esline" | grep -oE 'ghcr\.io/[a-zA-Z0-9/_.:@-]+|127\.0\.0\.1:5000/[a-zA-Z0-9/_.:@-]+' | grep '@sha256:' | head -1)
[ -n "$img" ] || img=$(echo "$esline" | grep -oE 'ghcr\.io/[a-zA-Z0-9/_.:@-]+|127\.0\.0\.1:5000/[a-zA-Z0-9/_.:@-]+' | head -1)
[ -n "$img" ] || p=1
[ "$p" = 0 ] && { podman image exists "$img" 2>/dev/null || sudo podman image exists "$img" 2>/dev/null || p=1; }
rep "07 legacy（回退）镜像引用在主机上存在" x $p

# ---- 8. 回退镜像有 keep 标签（prune 保护） ----
p=0
if [ -n "$img" ]; then
  # legacy 引用对应的镜像必须带 localhost/surrealdb-keep: 前缀标签之一
  iid=$(sudo podman image inspect "$img" --format '{{.Id}}' 2>/dev/null | head -c 12)
  [ -n "$iid" ] || p=1
  [ "$p" = 0 ] && {
    sudo podman images --format '{{.Id}} {{.Repository}}:{{.Tag}}' 2>/dev/null \
      | grep "$iid" | grep -q 'keep' || p=1
  }
else
  p=1
fi
rep "08 回退镜像带 keep 标签" x $p

# ---- 9. TiKV 单元 active ----
p=0
systemctl is-active --quiet sck-tikv-pd.service || p=1
systemctl is-active --quiet sck-tikv-store.service || p=1
rep "09 TiKV pd/store 单元 active" x $p

# ---- 10. caddy 运行 + Caddyfile 属主权限 + 稳定端口反代条数恰好 1 + caddy 用户可读 ----
p=0
systemctl is-active --quiet caddy.service 2>/dev/null || pgrep -x caddy >/dev/null 2>&1 || p=1
cf=$(ls /etc/caddy/Caddyfile 2>/dev/null || echo missing)
[ "$cf" != missing ] || p=1
if [ "$p" = 0 ]; then
  [ "$(stat -c '%U:%G' "$cf" 2>/dev/null)" = "root:caddy" ] || p=1
  [ "$(stat -c '%a' "$cf" 2>/dev/null)" = "640" ] || p=1
  sudo -u caddy test -r "$cf" 2>/dev/null || p=1
  # adopt 的改造断言就是恰好 1 条——多一条会在 adopt 中途才失败，必须在这里挡住
  n=$(grep -cE "reverse_proxy[[:space:]]+127\.0\.0\.1:${STABLE_PORT}([[:space:]]|$)" "$cf" 2>/dev/null || echo 0)
  [ "${n:-0}" -eq 1 ] || p=1
fi
rep "10 caddy 运行 + Caddyfile root:caddy 640 + 稳定端口反代恰好 1 条" x $p

# ---- 11. 备份回执新鲜（<24h，status ok） ----
p=0
python3 - << 'PY' 2>/dev/null || p=1
import json, re, time, calendar
p = "/var/lib/surreal-ck-backup/receipts/latest.json"
d = json.load(open(p))
assert d.get("status") == "ok"
m = re.search(r"surrealdb-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\d*Z\.cms", d.get("object",""))
assert m
assert time.time() - calendar.timegm(tuple(int(x) for x in m.groups())) < 24*3600
PY
rep "11 备份回执 <24h 且 status ok" x $p

# ---- 12. 候选镜像存在且有 keep 标签（参数给定时核对） ----
p=0
if [ -z "$CANDIDATE_IMAGE" ]; then
  p=1
else
  podman image exists "$CANDIDATE_IMAGE" 2>/dev/null || sudo podman image exists "$CANDIDATE_IMAGE" 2>/dev/null || p=1
  if [ "$p" = 0 ]; then
    cid=$(sudo podman image inspect "$CANDIDATE_IMAGE" --format '{{.Id}}' 2>/dev/null | head -c 12)
    [ -n "$cid" ] || p=1
    [ "$p" = 0 ] && {
      sudo podman images --format '{{.Id}} {{.Repository}}:{{.Tag}}' 2>/dev/null \
        | grep "$cid" | grep -q 'keep' || p=1
    }
  fi
fi
rep "12 候选镜像存在且有 keep 标签（无参数时记 FAIL）" x $p

# ---- 13. 内存余量 >= 主脚本 preflight 门槛 ----
p=0
avail=$(free -g | awk '/^Mem:/ {print $7}')
[ "${avail:-0}" -ge "$MIN_AVAIL_GB" ] || p=1
rep "13 内存余量 >= ${MIN_AVAIL_GB}G（与主脚本 preflight 同一门槛）" x $p

# ---- 14. 活跃会议房间为 0（SFU 与直连 P2P 均须为 0，任一未知按 FAIL） ----
p=0
sfu_disp="未知"
p2p_disp="未知"
gate=""
for c in /usr/local/sbin/meeting-deploy-gate.sh "$(dirname "$0")/meeting-deploy-gate.sh"; do
  [ -x "$c" ] && gate="$c" && break
done
if [ -z "$gate" ]; then
  p=1
else
  out=$(bash "$gate" 2>/dev/null || printf 'sfu_state=unknown\np2p_state=unknown\ngate_state=unknown\n')
  if ! grep -q '^sfu_state=unknown$' <<<"$out" && [ "$(grep -cE '^active_rooms=[0-9]+$' <<<"$out" || true)" = "1" ]; then
    sfu_disp=$(grep -oE '^active_rooms=[0-9]+$' <<<"$out" | cut -d= -f2)
  fi
  if ! grep -q '^p2p_state=unknown$' <<<"$out" && [ "$(grep -cE '^active_p2p_rooms=[0-9]+$' <<<"$out" || true)" = "1" ]; then
    p2p_disp=$(grep -oE '^active_p2p_rooms=[0-9]+$' <<<"$out" | cut -d= -f2)
  fi
  if grep -q '^gate_state=unknown$' <<<"$out" || [ "$sfu_disp" != "0" ] || [ "$p2p_disp" != "0" ]; then
    p=1
  fi
fi
rep "14 活跃会议房间为 0（SFU=${sfu_disp}，直连 P2P=${p2p_disp}）" x $p

# ---- 15. 没有正在进行的发布（无发布进程、无 origin 发布锁） ----
p=0
pgrep -f 'origin-release' >/dev/null 2>&1 && p=1
for sd in /var/lib/surreal-ck-deploy /var/lib/surreal-ck-origin; do
  [ -d "$sd/lock" ] && p=1
done
rep "15 没有正在进行的发布" x $p

echo
echo "===== 第二段：安装后、adopt 前必须通过 ====="

# ---- 21. drain.netrc 在主脚本同一路径且 0600 ----
p=0
[ -f "$DRAIN_NETRC" ] && [ "$(stat -c '%a' "$DRAIN_NETRC" 2>/dev/null)" = "600" ] || p=1
rep "21 drain.netrc 存在且 0600（路径取主脚本常量）" x $p

# ---- 22. 18000/18001 空闲（adopt 前无 bg 实例占用） ----
p=0
ss -ltn 2>/dev/null | grep -qE '127\.0\.0\.1:18000\b' && p=1
ss -ltn 2>/dev/null | grep -qE '127\.0\.0\.1:18001\b' && p=1
rep "22 18000/18001 端口空闲" x $p

# ---- 23. bg 状态目录形态 + configure 脚本在位 ----
p=0
sd=/var/lib/surrealdb-blue-green
if [ -d "$sd" ]; then
  [ "$(stat -c '%a' "$sd" 2>/dev/null)" = "700" ] || p=1
fi
[ -f /usr/local/sbin/surrealdb-bg-update.sh ] || [ -f "$(dirname "$0")/surrealdb-bg-update.sh" ] || p=1
[ -f /usr/local/sbin/surrealdb-bg-configure.py ] || [ -f "$(dirname "$0")/surrealdb-bg-configure.py" ] || p=1
rep "23 bg 状态目录形态 + configure 脚本在位" x $p

# ---- 24. bg 模板单元已安装且含 [Install]/Restart=always/StandardOutput=null ----
p=0
tp=/etc/systemd/system/surrealdb-bg@.service
[ -f "$tp" ] || p=1
[ "$p" = 0 ] && {
  grep -q '^Restart=always' "$tp" || p=1
  grep -q '^RestartSec=5' "$tp" || p=1
  grep -q '^StandardOutput=null' "$tp" || p=1
  grep -q 'WantedBy=multi-user.target' "$tp" || p=1
}
rep "24 bg 模板单元 Restart/StandardOutput/[Install] 完整" x $p

# ---- 25. surrealdb.env 的 SURREAL_TIKV_SOLE_CATALOG_WRITER 在 adopt 前已是 false ----
p=0
envf=/etc/surrealdb/surrealdb.env
[ -f "$envf" ] || p=1
[ "$p" = 0 ] && {
  sudo grep -q '^SURREAL_TIKV_SOLE_CATALOG_WRITER=false' "$envf" 2>/dev/null \
    || grep -q '^SURREAL_TIKV_SOLE_CATALOG_WRITER=false' "$envf" 2>/dev/null || p=1
}
rep "25 surrealdb.env SOLE_CATALOG_WRITER=false" x $p

# ---- 26. SURREAL_LIVE_PEER_KEY 存在且为 64 位 hex（值不外显） ----
p=0
[ -f "$envf" ] || p=1
[ "$p" = 0 ] && {
  key=$(sudo grep '^SURREAL_LIVE_PEER_KEY=' "$envf" 2>/dev/null | cut -d= -f2- | tr -d '[:space:]')
  [ ${#key} -eq 64 ] || p=1
  [ "$p" = 0 ] && { echo "$key" | grep -qE '^[0-9a-fA-F]{64}$' || p=1; }
}
rep "26 SURREAL_LIVE_PEER_KEY 存在且 64 位 hex" x $p

# ---- 27. legacy drop-in 的全部显式 --env 可由 configure 携带（字符集安全） ----
p=0
lastdropin=""
for d in /etc/systemd/system/surrealdb.service.d/*.conf; do
  [ -f "$d" ] && lastdropin="$d"
done
if [ -n "$lastdropin" ]; then
  # 复刻 configure 的正则：--env=NAME=value 或 --env NAME=value；值须匹配安全字符集
  bad=$(grep -oE '\--env(=|[[:space:]]+)[A-Z_][A-Z0-9_]*(=[^[:space:]]+)?' "$lastdropin" 2>/dev/null \
    | sed -E 's/^--env(=|[[:space:]]+)//' \
    | awk -F= 'NF>1 {v=$0; sub(/^[^=]*=/,"",v); if (v !~ /^[A-Za-z0-9\/_.:@%+,=-]*$/) print "bad"}' | head -1)
  [ -n "$bad" ] && p=1
else
  # 无 drop-in——configure 无从读取，adopt 必失败
  p=1
fi
rep "27 drop-in 显式 --env 均可由 configure 携带" x $p

echo
echo "# 汇总: PASS $PASSN / FAIL $FAILN"
[ "$FAILN" -gt 0 ] && { echo "# 有 FAIL 项——adopt 前逐条找维护者核对，不要强行继续"; exit 1; }
echo "# 全部 PASS——形态与演练假设一致"
exit 0
