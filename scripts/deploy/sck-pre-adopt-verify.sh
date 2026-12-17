#!/bin/bash
# sck-pre-adopt-verify.sh —— adopt 前生产形态核对（只读）
# 把演练机假设的主机事实逐条在生产验证：单元属性、drop-in、env 键名、端口监听者、
# Caddyfile 条数、目录属主、镜像引用、timer 状态。输出 PASS/FAIL，不输出任何值。
# 用法: sudo bash sck-pre-adopt-verify.sh    （sudo 仅为 stat 到 root 文件，不读内容）
set -u
PASSN=0; FAILN=0
rep() { # rep <编号> <名称> <0|1>
  if [ "$2" = "x" ]; then :; fi
  if [ "$3" = "0" ]; then echo "PASS $1"; PASSN=$((PASSN+1)); else echo "FAIL $1"; FAILN=$((FAILN+1)); fi
}
t() { [ "$1" = 0 ] && echo 0 || echo 1; }

echo "# adopt 前生产形态核对 $(date -u '+%F %T')Z（只读，不输出任何值）"

# ---- 1. legacy 单元属性（drill 假设：Restart=always/RestartSec=5/StandardOutput=null） ----
p=0
systemctl cat surrealdb.service 2>/dev/null | grep -q '^Restart=always' || p=1
systemctl cat surrealdb.service 2>/dev/null | grep -q '^RestartSec=5' || p=1
systemctl cat surrealdb.service 2>/dev/null | grep -q '^StandardOutput=null' || p=1
rep "01 legacy 单元 Restart/RestartSec/StandardOutput 属性" x $p

# ---- 2. legacy active 且监听 8000；监听者不是 caddy ----
p=0
systemctl is-active --quiet surrealdb.service || p=1
curl -fsS --max-time 3 http://127.0.0.1:8000/health >/dev/null 2>&1 || p=1
ss -ltnp 2>/dev/null | grep -E '127\.0\.0\.1:8000\b' | grep -qi caddy && p=1
rep "02 legacy active 且 8000 由 legacy 直占（非 caddy）" x $p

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

# ---- 7. 镜像引用：legacy 单元引用的镜像 podman image exists；keep 标签存在 ----
p=0
img=$(systemctl cat surrealdb.service 2>/dev/null | grep -oE 'ghcr\.io/[^ "]+|127\.0\.0\.1:5000/[^ "]+' | head -1)
[ -n "$img" ] || p=1
[ "$p" = 0 ] && { podman image exists "$img" 2>/dev/null || sudo podman image exists "$img" 2>/dev/null || p=1; }
rep "07 legacy 镜像引用在主机上存在" x $p
p=0
sudo podman images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -qE 'keep' || podman images 2>/dev/null | grep -q keep || p=1
rep "08 keep 标签镜像存在（回退镜像保护）" x $p

# ---- 9. TiKV 单元 active ----
p=0
systemctl is-active --quiet sck-tikv-pd.service || p=1
systemctl is-active --quiet sck-tikv-store.service || p=1
rep "09 TiKV pd/store 单元 active" x $p

# ---- 10. caddy 运行 + Caddyfile 属主权限 + 8000 反代条数 + caddy 用户可读 ----
p=0
systemctl is-active --quiet caddy.service 2>/dev/null || pgrep -x caddy >/dev/null 2>&1 || p=1
cf=$(ls /etc/caddy/Caddyfile 2>/dev/null || echo missing)
[ "$cf" != missing ] || p=1
if [ "$p" = 0 ]; then
  [ "$(stat -c '%U:%G' "$cf" 2>/dev/null)" = "root:caddy" ] || p=1
  [ "$(stat -c '%a' "$cf" 2>/dev/null)" = "640" ] || p=1
  sudo -u caddy test -r "$cf" 2>/dev/null || p=1
  n=$(grep -cE 'reverse_proxy[[:space:]]+127\.0\.0\.1:8000([[:space:]]|$)' "$cf" 2>/dev/null || echo 0)
  [ "${n:-0}" -ge 1 ] || p=1
fi
rep "10 caddy 运行 + Caddyfile root:caddy 640 + 8000 反代存在" x $p

# ---- 11. drain.netrc 0600 ----
p=0
dn=/var/lib/surrealdb-blue-green/drain.netrc
[ -f "$dn" ] && [ "$(stat -c '%a' "$dn" 2>/dev/null)" = "600" ] || p=1
rep "11 drain.netrc 存在且 0600" x $p

# ---- 12. 18000/18001 空闲（adopt 前无 bg 实例占用） ----
p=0
ss -ltn 2>/dev/null | grep -qE '127\.0\.0\.1:18000\b' && p=1
ss -ltn 2>/dev/null | grep -qE '127\.0\.0\.1:18001\b' && p=1
rep "12 18000/18001 端口空闲" x $p

# ---- 13. 备份回执新鲜（<24h，status ok） ----
p=0
python3 - << 'PY' 2>/dev/null || p=1
import json, os, re, time, calendar
p = "/var/lib/surreal-ck-backup/receipts/latest.json"
d = json.load(open(p))
assert d.get("status") == "ok"
m = re.search(r"surrealdb-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\d*Z\.cms", d.get("object",""))
assert m
assert time.time() - calendar.timegm(tuple(int(x) for x in m.groups())) < 24*3600
PY
rep "13 备份回执 <24h 且 status ok" x $p

# ---- 14. 目录属主：/var/lib/surrealdb-blue-green 不存在或 root 700；configure 脚本在位 ----
p=0
sd=/var/lib/surrealdb-blue-green
if [ -d "$sd" ]; then
  [ "$(stat -c '%a' "$sd" 2>/dev/null)" = "700" ] || p=1
fi
[ -f /usr/local/sbin/surrealdb-bg-update.sh ] || [ -f "$(dirname "$0")/surrealdb-bg-update.sh" ] || p=1
rep "14 bg 状态目录形态 + 脚本在位" x $p

# ---- 15. 内存余量 >= 4G（两色重叠预算） ----
p=0
avail=$(free -g | awk '/^Mem:/ {print $7}')
[ "${avail:-0}" -ge 4 ] || p=1
rep "15 内存余量 >= 4G" x $p

# ---- 16. bg 模板单元已安装且含 [Install]/Restart=always/StandardOutput=null ----
p=0
tp=/etc/systemd/system/surrealdb-bg@.service
[ -f "$tp" ] || p=1
[ "$p" = 0 ] && {
  grep -q '^Restart=always' "$tp" || p=1
  grep -q '^RestartSec=5' "$tp" || p=1
  grep -q '^StandardOutput=null' "$tp" || p=1
  grep -q 'WantedBy=multi-user.target' "$tp" || p=1
}
rep "16 bg 模板单元 Restart/StandardOutput/[Install] 完整" x $p

echo
echo "# 汇总: PASS $PASSN / FAIL $FAILN"
[ "$FAILN" -gt 0 ] && { echo "# 有 FAIL 项——adopt 前逐条找维护者核对，不要强行继续"; exit 1; }
echo "# 全部 PASS——形态与演练假设一致"
exit 0
