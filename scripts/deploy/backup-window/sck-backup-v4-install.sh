#!/bin/bash
# 方案 C（v4）备份安装脚本。用法：
#   preflight  只读核查主机前提（不修改任何东西）
#   install    原子安装 v4 入口与 payload，更新 systemd 单元为 User=ubuntu，保留 v1 回退包
#   measure    以 ubuntu 真实导出一次：报告导出耗时/字节/资源影响（不上传，临时文件即删）
#   measure 后即手动备份一次验证
#   rollback   回退到 v1 入口
#
# 方案 C 无屏障、无网络手术、无 root 编排：备份全程以 ubuntu 运行。
# 与 v3（方案 A）差异：不再安装 sck_backup_quiesce.py；不再需要 notify 目录；
# 不再校验写暂停上限——measure 报告的是导出总耗时与并发读影响参考。
set -euo pipefail

SBIN=/usr/local/sbin
OPT=/opt/surreal-ck-backup
CREDS=/etc/surreal-ck-backup/root-credentials.json
ENDPOINT=http://127.0.0.1:8000
BACKUP_HOME=/var/lib/surreal-ck-backup
HERE="$(cd "$(dirname "$0")" && pwd)"

say() { printf '%s\n' "$*"; }
pass() { say "PASS  $*"; }
fail() { say "FAIL  $*"; FAILED=$((FAILED+1)); }
FAILED=0

sha() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }

# payload sha256 在打包时填入（install 强制核验）
WANT_SHA_ENTRY="51f6f9018875b3551cef108a770cc23b08f0d37f0bce27ae4efa0254e516e080"
WANT_SHA_OFFSITE="f423c18c88e021a0d1db2675347e2ca2aa41f118245849fc88f8ac7b734f4c51"
WANT_SHA_TRANSFER="da6f08981f512a27f23174fbd22bc82cb090ae28455fc93b122d21a9338c8ae4"
WANT_SHA_UPGRADE="3ce7fb9aa11e78577d18a13f50c12dc4e21ce24d049b37aac47ae72d0788fb68"

db_probe() {
  /usr/bin/python3 - "$1" << 'PYEOF'
import sys, json, base64, urllib.request
q = sys.argv[1]
creds = json.load(open("/etc/surreal-ck-backup/root-credentials.json"))
req = urllib.request.Request("http://127.0.0.1:8000/sql", data=q.encode(), headers={
    "Authorization": "Basic " + base64.b64encode((creds["user"]+":"+creds["password"]).encode()).decode(),
    "surreal-ns": "main", "surreal-db": "scale001", "Accept": "application/json"})
try:
    r = json.loads(urllib.request.urlopen(req, timeout=8).read())
    print("ok" if r[0].get("status") == "OK" else "err")
except Exception:
    print("err")
PYEOF
}

preflight() {
  say "== preflight（只读，不修改任何东西）"
  [ "$(id -u)" = 0 ] || { fail "必须以 root 运行 preflight（只读取证）"; return; }
  # 凭证文件：必须 ubuntu:ubuntu 600——备份全程以 ubuntu 运行
  if [ -f "$CREDS" ]; then
    owner="$(stat -c '%U:%G' "$CREDS")"; mode="$(stat -c '%a' "$CREDS")"
    if [ "$owner" = "ubuntu:ubuntu" ] && [ "$mode" = "600" ]; then
      pass "凭证 $CREDS ubuntu:ubuntu 600"
    else fail "凭证属主/权限须为 ubuntu:ubuntu 600，实际 $owner $mode"; fi
    grep -q '"user"' "$CREDS" && grep -q '"password"' "$CREDS" && pass "凭证 JSON 结构完整" || fail "凭证 JSON 缺 user/password"
  else fail "缺凭证 $CREDS"; fi
  # 数据库连通探针（INFO 是只读的）
  [ "$(db_probe 'INFO FOR ROOT;')" = "ok" ] && pass "数据库连通探针通" || fail "数据库连通探针失败——检查 8000 服务与凭证"
  # 目录现状（只读报告，绝不修改已有目录）
  for d in /etc/surreal-ck /var/lib/surreal-ck "$BACKUP_HOME" "$BACKUP_HOME/scratch" /var/lib/surrealdb-offsite-backup-receipts; do
    if [ -d "$d" ]; then pass "目录 $d 存在（$(stat -c '%U:%G %a' "$d")，安装不改动其权限）"; else say "INFO  目录 $d 不存在（install 将创建）"; fi
  done
  # systemd 单元
  for unit in surrealdb-offsite-backup.service surrealdb-offsite-backup.timer; do
    if systemctl cat "$unit" >/dev/null 2>&1; then pass "unit $unit 存在"; else fail "缺 unit $unit"; fi
  done
  # 关键依赖
  for dep in rclone python3 curl flock; do
    command -v "$dep" >/dev/null 2>&1 && pass "依赖 $dep" || fail "缺依赖 $dep"
  done
  # payload 文件与 sha256 强制核验
  for pair in "sck-surrealdb-daily-backup:$WANT_SHA_ENTRY" "surrealdb-offsite-backup.py:$WANT_SHA_OFFSITE" \
              "surrealdb-tikv-transfer.py:$WANT_SHA_TRANSFER" "surrealdb-upgrade.py:$WANT_SHA_UPGRADE"; do
    f="${pair%%:*}"; want="${pair##*:}"
    if [ ! -f "$HERE/$f" ]; then fail "payload 缺 $f（与安装脚本同目录放置）"; continue; fi
    got="$(sha "$HERE/$f")"
    [ "$got" = "$want" ] && pass "payload $f sha256 一致" || fail "payload $f sha256 不符（got ${got:0:12}… want ${want:0:12}…）——不得安装"
  done
  # v1 回退包现状
  [ -f "$BACKUP_HOME/v1-backup-entry" ] && pass "v1 回退包已存在" || say "INFO  无 v1 回退包（install 将备份当前入口）"
  # 无备份在跑——用备份自身的排他 flock 判定（pgrep 会误中操作员命令行里的文件名）
  LOCKFILE="$BACKUP_HOME/scratch/.surrealdb-backup.lock"
  if [ ! -d "$BACKUP_HOME/scratch" ]; then
    pass "无备份进程在跑（scratch 不存在——备份从未运行；备份运行必用 scratch）"
  elif flock -n "$LOCKFILE" -c 'true' 2>/dev/null; then
    pass "无备份进程在跑（备份锁可获取）"
  else
    fail "备份锁被持有——备份正在运行，不得安装"
  fi
  say "== preflight 完成：FAIL=$FAILED"
  [ "$FAILED" = 0 ]
}

install_file() {
  src="$1"; dst="$2"; owner="$3"; mode="$4"
  tmp="$(mktemp "$dst.XXXXXX")" || return 1
  cp "$src" "$tmp" && chown "$owner" "$tmp" && chmod "$mode" "$tmp" && mv "$tmp" "$dst" || { rm -f "$tmp"; fail "安装 $dst 失败"; return 1; }
  got_owner="$(stat -c '%U:%G' "$dst")"; got_mode="$(stat -c '%a' "$dst")"
  if [ "$got_owner" = "$owner" ] && [ "$((8#$got_mode))" = "$((8#$mode))" ]; then
    pass "安装 $dst（$owner $mode）"
  else fail "安装 $dst 后属主/权限断言失败：$got_owner $got_mode"; return 1; fi
}

install() {
  say "== install v4（方案 C）"
  preflight || { say "== preflight 未过，中止安装"; exit 1; }
  # 备份当前入口为回退包（若尚无）
  if [ ! -f "$BACKUP_HOME/v1-backup-entry" ] && [ -f "$SBIN/sck-surrealdb-daily-backup" ]; then
    cp -a "$SBIN/sck-surrealdb-daily-backup" "$BACKUP_HOME/v1-backup-entry"
    pass "当前入口已备份为 v1 回退包"
  fi
  if [ ! -f "$BACKUP_HOME/v1-backup-unit" ] && [ -f /etc/systemd/system/surrealdb-offsite-backup.service ]; then
    cp -a /etc/systemd/system/surrealdb-offsite-backup.service "$BACKUP_HOME/v1-backup-unit"
    pass "当前 systemd 单元已备份为 v1 回退包"
  fi
  # payload 三件套也必须进回退包：v1 入口传 --confirm-fenced-source 等已删除参数，
  # 只回退入口不回退 payload 必然报错（生产装机实证 2026-12-17）。
  if [ ! -d "$BACKUP_HOME/v1-payloads" ] && [ -d "$OPT" ]; then
    mkdir -p "$BACKUP_HOME/v1-payloads"
    for f in surrealdb-offsite-backup.py surrealdb-tikv-transfer.py surrealdb-upgrade.py; do
      [ -f "$OPT/$f" ] && cp -a "$OPT/$f" "$BACKUP_HOME/v1-payloads/$f"
    done
    pass "当前 payload 三件套已备份为 v1 回退包"
  fi
  # receipts 也在内：v1 以 root 运行时它是 root 属主——User=ubuntu 后写不进，
  # 会出现「归档已上传但无回执、监控误报过期」的事故形态（drill 实证 2026-12-17）。
  mkdir -p "$BACKUP_HOME/scratch" "$BACKUP_HOME/receipts" /var/lib/surrealdb-offsite-backup-receipts
  # chown 不吞错：root 下失败意味着更深层问题，静默会继续装出一个必坏的备份。
  chown ubuntu:ubuntu "$BACKUP_HOME/scratch" "$BACKUP_HOME/receipts" /var/lib/surrealdb-offsite-backup-receipts
  install_file "$HERE/sck-surrealdb-daily-backup" "$SBIN/sck-surrealdb-daily-backup" root:root 0755 || exit 1
  install_file "$HERE/surrealdb-offsite-backup.py" "$OPT/surrealdb-offsite-backup.py" root:root 0755 || exit 1
  install_file "$HERE/surrealdb-tikv-transfer.py" "$OPT/surrealdb-tikv-transfer.py" root:root 0755 || exit 1
  install_file "$HERE/surrealdb-upgrade.py" "$OPT/surrealdb-upgrade.py" root:root 0755 || exit 1
  # v3 遗物清理：quiesce 编排器不再需要（存在即删，留说明）
  if [ -f "$SBIN/sck_backup_quiesce.py" ]; then
    rm -f "$SBIN/sck_backup_quiesce.py" && pass "已移除 v3 编排器 sck_backup_quiesce.py（方案 C 不需要）"
  fi
  # systemd 单元写为 User=ubuntu
  cat > /etc/systemd/system/surrealdb-offsite-backup.service << 'UNITEOF'
[Unit]
Description=offsite backup (plan C, no-quiesce)
Wants=network-online.target
After=network-online.target
# timer Persistent=true 开机补跑可能早于数据库就绪—— ordering 依赖 + 入口 /ready 等待双保险
After=surrealdb.service

[Service]
Type=oneshot
User=ubuntu
Group=ubuntu
# /run/surreal-ck-backup 由 systemd 以 ubuntu 属主创建——入口写 stdout 回执中转。
# 没有它 ubuntu 无法在 root 属主的 /run 下建目录（生产事故形态：归档已上传但
# tee 失败、无回执、监控误报过期）。
RuntimeDirectory=surreal-ck-backup
RuntimeDirectoryMode=0700
# 超时按方案 C 实测重定：生产 measure 813MB/98 库/并发 4 导出 195s，
# 加密+上传+回读核验叠加后给约 3 倍余量。
TimeoutStartSec=1800
StandardOutput=journal
StandardError=journal
ExecStart=/usr/local/sbin/sck-surrealdb-daily-backup
UNITEOF
  systemctl daemon-reload
  pass "systemd 单元更新为 User=ubuntu"
  say "== install 完成。下一步：measure 观察导出耗时与在线影响，再 dry-run，再手动备份一次。"
}

measure() {
  say "== measure：真实导出测量（不上传、临时文件即删）"
  sudo -u ubuntu /usr/bin/python3 -I "$OPT/surrealdb-offsite-backup.py" measure \
    --endpoint "$ENDPOINT" --credentials "$CREDS" --scratch "$BACKUP_HOME/scratch"
}

rollback() {
  say "== rollback：回退到 v1"
  [ -f "$BACKUP_HOME/v1-backup-entry" ] || { fail "无 v1 回退包"; exit 1; }
  cp -a "$BACKUP_HOME/v1-backup-entry" "$SBIN/sck-surrealdb-daily-backup"
  pass "入口已回退 v1"
  if [ -d "$BACKUP_HOME/v1-payloads" ]; then
    for f in surrealdb-offsite-backup.py surrealdb-tikv-transfer.py surrealdb-upgrade.py; do
      [ -f "$BACKUP_HOME/v1-payloads/$f" ] && cp -a "$BACKUP_HOME/v1-payloads/$f" "$OPT/$f"
    done
    pass "payload 三件套已回退 v1（v1 入口的 --confirm-fenced-source 等参数只有旧脚本认识）"
  else
    fail "无 v1 payload 回退包——入口回了 v1 但脚本还是方案 C 版，v1 必坏，须手工核对"
  fi
  if [ -f "$BACKUP_HOME/v1-backup-unit" ]; then
    cp -a "$BACKUP_HOME/v1-backup-unit" /etc/systemd/system/surrealdb-offsite-backup.service
    systemctl daemon-reload
    pass "systemd 单元已回退 v1（v1 需 root 停起服务，User=ubuntu 下必坏——必须一并回退）"
  else
    fail "无 v1 单元回退包——systemd 单元仍是 User=ubuntu，v1 无法工作，须手工核对单元"
  fi
}

case "${1:-}" in
  preflight) preflight ;;
  install) install ;;
  measure) measure ;;
  rollback) rollback ;;
  *) say "用法: $0 preflight|install|measure|rollback"; exit 2 ;;
esac
