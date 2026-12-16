#!/bin/bash
# sck-backup-v3-install.sh — 备份 v3（纯数据库写静止屏障，方案 A）主机安装/测量/演练/回退
#
# 方案 A 一致性模型：唯一真理点是 ALTER SYSTEM QUIESCE WRITES。不改 Caddyfile、
# 不动 iptables、不停后端/owner、不断开连接——本脚本因此不含任何网络层核查。
#
# 子命令：
#   preflight  只读核查全部前提（凭证属主 ubuntu:ubuntu 600、目录现状只读报告、
#              数据库连通、canary 写探测确认无残留屏障），FAIL 存在即不可 install
#   install    原子安装五件套（保留 v1 入口备份），写后断言属主权限
#   measure    以 ubuntu 运行 offsite measure 子命令：真实导出一次，报告耗时/字节
#   dry-run    真实建立屏障再解除（arm→canary 探测→release），报告写暂停秒数，不导出
#   rollback   先确认屏障已解除（canary 写探测必须能落笔），再恢复 v1 入口备份
#
# 用法：把仓库五个文件与本脚本放同一目录后执行（root）：
#   sck_backup_quiesce.py / sck-surrealdb-daily-backup / surrealdb-offsite-backup.py
#   surrealdb-tikv-transfer.py / surrealdb-upgrade.py
# 五者 sha256 内嵌预期值全部强制核验——装错版本比不装更危险。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SBIN=/usr/local/sbin
OPT=/opt/surreal-ck-backup
CREDS=/etc/surreal-ck-backup/root-credentials.json
V1_BACKUP="$SBIN/sck-surrealdb-daily-backup.v1-backup"
ENDPOINT=http://127.0.0.1:8000

# ==== payload sha256 预期值（安装包生成时填入；fill 由 drill 实测后定稿）====
WANT_SHA_QUIESCE="57d58f57a9b8fff5e2c91765de108d97a51a395f0b576df275995665c3dae305"
WANT_SHA_ENTRY="63029fa4778cf0f448d176def2be35a5ba4a9fe051bca5fdbcc9d974c8f0ebab"
WANT_SHA_OFFSITE="42c2975b1516c5aa713dc38963fc538f17d68d481fac99005eac4951a25bcabd"
WANT_SHA_TRANSFER="e09ef628178b9d8f04aa91054e3a7b50fe64f14ef87a829285577c628376336a"
WANT_SHA_UPGRADE="3ce7fb9aa11e78577d18a13f50c12dc4e21ce24d049b37aac47ae72d0788fb68"

say() { printf '%s\n' "$*"; }
pass() { say "PASS  $*"; }
fail() { say "FAIL  $*"; FAILURES=$((FAILURES + 1)); }
info() { say "INFO  $*"; }
FAILURES=0

sha() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }

# 全部数据库探测走内嵌 python+urllib——凭证绝不进进程参数（本机其他用户 ps 不可见）。
db_probe() {
  # $1=SQL; stdout=响应体; rc=0 网络层成功
  python3 - "$CREDS" "$ENDPOINT" "$1" << 'PYEOF'
import json, sys, urllib.request, base64
creds_path, endpoint, sql = sys.argv[1], sys.argv[2], sys.argv[3]
with open(creds_path) as f:
    creds = json.load(f)
req = urllib.request.Request(endpoint.rstrip('/') + '/sql', data=sql.encode(), method='POST')
token = base64.b64encode((creds['user'] + ':' + creds['password']).encode()).decode()
req.add_header('Authorization', 'Basic ' + token)
req.add_header('Accept', 'application/json')
req.add_header('surreal-ns', 'main')
try:
    with urllib.request.urlopen(req, timeout=10) as r:
        print(r.read().decode())
except Exception as exc:
    print(str(exc), file=sys.stderr)
    sys.exit(1)
PYEOF
}

db_probe_db() {
  # $1=db $2=SQL
  python3 - "$CREDS" "$ENDPOINT" "$1" "$2" << 'PYEOF'
import json, sys, urllib.request, base64
creds_path, endpoint, db, sql = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
with open(creds_path) as f:
    creds = json.load(f)
req = urllib.request.Request(endpoint.rstrip('/') + '/sql', data=sql.encode(), method='POST')
token = base64.b64encode((creds['user'] + ':' + creds['password']).encode()).decode()
req.add_header('Authorization', 'Basic ' + token)
req.add_header('Accept', 'application/json')
req.add_header('surreal-ns', 'main')
req.add_header('surreal-db', db)
try:
    with urllib.request.urlopen(req, timeout=10) as r:
        print(r.read().decode())
except Exception as exc:
    print(str(exc), file=sys.stderr)
    sys.exit(1)
PYEOF
}

# canary 写探测：唯一可靠的屏障残留检测（INFO 不暴露屏障态）。写目标是专用
# 探测库 sck_backup_canary 的 probe 表——语义安全（该库不承载业务数据）。
canary_write_probe() {
  db_probe_db sck_backup_canary 'CREATE probe SET at = time::now();' 2>/dev/null
}

preflight() {
  say "== preflight：备份 v3（纯屏障）前提核查（只读 + canary 写探测）"
  [ "$(id -u)" = 0 ] || fail "必须以 root 运行"

  for bin in /usr/bin/python3 /usr/bin/flock /bin/su /usr/bin/openssl; do
    if [ -x "$bin" ]; then pass "bin $bin"; else fail "缺可执行 $bin"; fi
  done
  command -v rclone >/dev/null 2>&1 || [ -x /usr/bin/rclone ] \
    && pass "bin rclone" || fail "缺 rclone（offsite 上传需要）"

  # 凭证：生产实情 ubuntu:ubuntu 600——备份进程以 ubuntu 运行，必须如此。
  # 注意 preflight 以 root 运行，可读性检查对 ubuntu 而非 root（su 语义）。
  if [ -f "$CREDS" ]; then
    local owner mode
    owner=$(stat -c '%U:%G' "$CREDS"); mode=$(stat -c '%a' "$CREDS")
    info "凭证现状 $owner $mode"
    [ "$owner" = "ubuntu:ubuntu" ] && [ "$mode" = "600" ] \
      && pass "凭证属主/权限 ubuntu:ubuntu 600（备份进程身份一致）" \
      || fail "凭证属主/权限非 ubuntu:ubuntu 600（$owner $mode）——备份进程以 ubuntu 运行，改成 root 属主即坏"
    if sudo -u ubuntu test -r "$CREDS" 2>/dev/null; then
      pass "ubuntu 用户可读凭证"
    else
      fail "ubuntu 用户读不了凭证"
    fi
    if sudo -u ubuntu python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d.get("user") and d.get("password")' "$CREDS" 2>/dev/null; then
      pass "凭证 JSON 含 user/password"
    else
      fail "凭证 JSON 缺 user/password"
    fi
  else
    fail "凭证文件不存在 $CREDS"
  fi

  # 数据库连通（只读）+ fork 版本（只读——屏障原语的真实证明在 dry-run 武装时完成）
  local out
  if out=$(db_probe 'INFO FOR ROOT;'); then
    if printf '%s' "$out" | grep -q '"OK"\|"result"'; then
      pass "root 凭证数据库连通（INFO FOR ROOT）"
    else
      fail "数据库应答异常：${out:0:80}"
    fi
  else
    fail "数据库不可达 $ENDPOINT"
  fi
  local caps
  caps=$(curl -fsS --max-time 8 "$ENDPOINT/capabilities" 2>/dev/null || true)
  if printf '%s' "$caps" | grep -q '"git_sha"'; then
    pass "capabilities 可读取 fork git_sha"
    info "fork sha $(printf '%s' "$caps" | python3 -c 'import sys,json; print(json.load(sys.stdin)["build"]["git_sha"][:12])' 2>/dev/null || echo '?')"
  else
    info "capabilities 不可读——入口运行时的实时 SHA 获取会失败"
  fi

  # 屏障残留探测：canary 写必须能落笔。落不了说明屏障残留或 fork 不支持——
  # 两种情况都必须先人工核查。
  if out=$(canary_write_probe); then
    if printf '%s' "$out" | grep -q '"OK"'; then
      pass "canary 写探测落笔——无屏障残留"
    elif printf '%s' "$out" | grep -qi quiesced; then
      fail "canary 写被屏障拒绝——存在残留屏障！先核查上次窗口（rollback 也只读报告，不代解除）"
    else
      info "canary 写探测应答：${out:0:80}（首次运行库未建属正常，install 后 dry-run 会验证）"
    fi
  else
    info "canary 库尚不存在（首次安装正常）"
  fi

  # systemd 单元
  for unit in surrealdb-offsite-backup.service surrealdb-offsite-backup.timer; do
    if systemctl cat "$unit" >/dev/null 2>&1; then pass "unit $unit 存在"; else fail "缺 unit $unit"; fi
  done
  if systemctl cat surrealdb-offsite-backup.service 2>/dev/null | grep -q 'sck-surrealdb-daily-backup'; then
    pass "service ExecStart 指向入口（v3 入口同路径，单元无需改动）"
  else
    fail "service ExecStart 未指向预期入口"
  fi

  # v1 现状（rollback 依赖）
  if [ -f "$SBIN/sck-surrealdb-daily-backup" ]; then
    info "现入口 sha256 $(sha "$SBIN/sck-surrealdb-daily-backup")"
  else
    info "现入口不存在（首次安装？）"
  fi

  # 目录现状只读报告——已存在的目录绝不改权限/属主（12-16 验收缺陷教训：
  # /etc/surreal-ck 是 root:ubuntu 755 后端要读、/var/lib/surreal-ck 下有其他用户子目录）
  for d in /etc/surreal-ck /var/lib/surreal-ck /var/lib/surreal-ck-backup/scratch \
           /var/lib/surrealdb-offsite-backup-receipts "$OPT"; do
    if [ -d "$d" ]; then
      info "目录现状 $d（$(stat -c '%U:%G %a' "$d")）——保持不动"
    else
      info "目录不存在 $d"
    fi
  done
  # 运行必需目录的可写性（ubuntu）
  if [ -d /var/lib/surreal-ck-backup/scratch ]; then
    sudo -u ubuntu test -w /var/lib/surreal-ck-backup/scratch 2>/dev/null \
      && pass "scratch ubuntu 可写" || fail "scratch ubuntu 不可写"
  else
    fail "缺 scratch 目录 /var/lib/surreal-ck-backup/scratch"
  fi

  # payload 核验（全部强制）
  say "== payload sha256 核验"
  local ok=1
  for pair in "sck_backup_quiesce.py:$WANT_SHA_QUIESCE" "sck-surrealdb-daily-backup:$WANT_SHA_ENTRY" \
              "surrealdb-offsite-backup.py:$WANT_SHA_OFFSITE" "surrealdb-tikv-transfer.py:$WANT_SHA_TRANSFER" \
              "surrealdb-upgrade.py:$WANT_SHA_UPGRADE"; do
    local f="${pair%%:*}" want="${pair##*:}" got
    if [ ! -f "$HERE/$f" ]; then fail "payload 缺失 $f"; ok=0; continue; fi
    got=$(sha "$HERE/$f")
    if [ "$got" = "$want" ]; then pass "$f sha256 一致"; else fail "$f sha256 不符：$got（预期 $want）"; ok=0; fi
  done

  say "== preflight 完成：FAIL=$FAILURES"
  [ "$FAILURES" = 0 ]
}

# 原子安装单文件：同目录临时文件 → 显式属主权限 → mv → 写后断言
install_file() {
  # $1=src $2=dst $3=owner $4=mode
  local src="$1" dst="$2" owner="$3" mode="$4"
  local tmp
  tmp="$(mktemp "${dst}.new.XXXXXX")"
  cat "$src" > "$tmp"
  chown "$owner" "$tmp" || { rm -f "$tmp"; fail "chown 失败 $dst"; return 1; }
  chmod "$mode" "$tmp" || { rm -f "$tmp"; fail "chmod 失败 $dst"; return 1; }
  mv "$tmp" "$dst"
  # 写后断言
  local got_owner got_mode
  got_owner=$(stat -c '%U:%G' "$dst"); got_mode=$(stat -c '%a' "$dst")
  if [ "$got_owner" = "$owner" ] && [ "$((8#$got_mode))" = "$((8#$mode))" ]; then
    pass "安装 $dst（$owner $mode）"
  else
    fail "安装后断言失败 $dst：$got_owner $got_mode（预期 $owner $mode）"
    return 1
  fi
}

install_v3() {
  say "== install：原子安装 v3 五件套"
  [ "$(id -u)" = 0 ] || { say "必须以 root 运行"; exit 1; }
  preflight || { say "preflight 未过，中止 install"; exit 1; }
  if pgrep -f 'sck_backup_quiesc[e]|sck_backup_windo[w]|sck-surrealdb-daily-backu[p]' >/dev/null 2>&1; then
    say "备份相关进程在运行，中止"; exit 1; fi
  # 屏障残留二次确认（preflight 已过，此处防御性复查）
  local out
  out=$(canary_write_probe 2>/dev/null || true)
  if printf '%s' "$out" | grep -qi quiesced; then
    say "屏障残留，中止 install"; exit 1; fi

  # v1 备份（保留回退）
  if [ -f "$SBIN/sck-surrealdb-daily-backup" ] && [ ! -f "$V1_BACKUP" ]; then
    cp -a "$SBIN/sck-surrealdb-daily-backup" "$V1_BACKUP"
    pass "v1 入口已备份到 $V1_BACKUP"
  fi
  for f in surrealdb-offsite-backup.py surrealdb-tikv-transfer.py surrealdb-upgrade.py; do
    if [ -f "$OPT/$f" ] && [ ! -f "$OPT/$f.v1-backup" ]; then
      cp -a "$OPT/$f" "$OPT/$f.v1-backup"
      pass "v1 $f 已备份"
    fi
  done

  install_file "$HERE/sck-surrealdb-daily-backup" "$SBIN/sck-surrealdb-daily-backup" root:root 0755 || exit 1
  install_file "$HERE/sck_backup_quiesce.py" "$SBIN/sck_backup_quiesce.py" root:root 0755 || exit 1
  for f in surrealdb-offsite-backup.py surrealdb-tikv-transfer.py surrealdb-upgrade.py; do
    install_file "$HERE/$f" "$OPT/$f" root:root 0755 || exit 1
  done
  say "== install 完成。下一步：先跑 measure 确认导出 <20s，再 dry-run，再手动备份一次。"
}

measure() {
  say "== measure：真实导出测量（不建屏障、不上传、临时文件即删）"
  [ "$(id -u)" = 0 ] || { say "必须以 root 运行"; exit 1; }
  sudo -u ubuntu /usr/bin/python3 -I "$OPT/surrealdb-offsite-backup.py" measure \
    --endpoint "$ENDPOINT" \
    --credentials "$CREDS" \
    --scratch /var/lib/surreal-ck-backup/scratch ${WORKERS:+--database-workers "$WORKERS"}
}

dry_run() {
  say "== dry-run：真实建屏障再解除，测量写暂停（不导出）"
  [ "$(id -u)" = 0 ] || { say "必须以 root 运行"; exit 1; }
  local run_dir=/run/surreal-ck-backup
  install -d -m 0700 -o ubuntu -g ubuntu "$run_dir"
  rm -f "$run_dir/export-complete" "$run_dir/export-complete.approved"
  # 备份替身：立即写导出完成标记，等放行——测量最小屏障周期
  local fake="$run_dir/dry-run-backup.sh"
  cat > "$fake" << 'EOF'
#!/bin/bash
touch "$NOTIFY"
for i in $(seq 1 30); do [ -f "$NOTIFY.approved" ] && exit 0; sleep 0.2; done
exit 3
EOF
  chmod 755 "$fake"
  NOTIFY="$run_dir/export-complete" \
  /usr/bin/python3 -I "$SBIN/sck_backup_quiesce.py" run \
    --notify "$run_dir/export-complete" \
    --quiesce-credentials "$CREDS" \
    --endpoint "$ENDPOINT" --quiesce-timeout 30 --quiesce-lease 300 --hard-cap 20 -- \
    /bin/bash "$fake"
  local rc=$?
  rm -f "$fake"
  say "== dry-run 编排器退出码 $rc（0=全过；看 fence_seconds 即写暂停秒数）"
  return $rc
}

rollback() {
  say "== rollback：回退 v1（先确认屏障已解除）"
  [ "$(id -u)" = 0 ] || { say "必须以 root 运行"; exit 1; }
  # 硬性前置：canary 写必须能落笔——落不了说明屏障仍激活，回退禁止。
  local out
  out=$(canary_write_probe 2>/dev/null || true)
  if printf '%s' "$out" | grep -qi quiesced; then
    say "屏障仍激活——禁止回退！先等 lease 到期（最长 300s）或人工 ALTER SYSTEM UNQUIESCE"
    exit 1
  fi
  if printf '%s' "$out" | grep -q '"OK"'; then
    pass "屏障已解除（canary 写落笔）"
  else
    info "canary 应答：${out:0:60}——非屏障拒绝，继续回退"
  fi
  if [ -f "$V1_BACKUP" ]; then
    install_file "$V1_BACKUP" "$SBIN/sck-surrealdb-daily-backup" root:root 0755 || exit 1
    pass "v1 入口已恢复"
  else
    fail "v1 备份不存在 $V1_BACKUP"; exit 1
  fi
  for f in surrealdb-offsite-backup.py surrealdb-tikv-transfer.py surrealdb-upgrade.py; do
    if [ -f "$OPT/$f.v1-backup" ]; then
      install_file "$OPT/$f.v1-backup" "$OPT/$f" root:root 0755 || exit 1
      pass "v1 $f 已恢复"
    fi
  done
  say "== rollback 完成（v1 恢复；v3 编排器文件保留在 $SBIN 不影响 v1 运行）"
}

case "${1:-}" in
  preflight) preflight ;;
  install) install_v3 ;;
  measure) measure ;;
  dry-run) dry_run ;;
  rollback) rollback ;;
  *) say "用法: $0 preflight|install|measure|dry-run|rollback"; exit 2 ;;
esac
