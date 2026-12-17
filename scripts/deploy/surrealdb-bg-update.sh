#!/usr/bin/env bash
# sck-bg-update.sh — SurrealDB 蓝绿主机脚本 v3
# 子命令: preflight / prepare <色> / adopt <色> / revert-legacy / switch <色> / stop-old <色> / rollback <色> / verify
#
# 架构：127.0.0.1:8000 由 Caddy 环回反代接管，作为 origin/备份/巡检/健康检查的稳定入口；
# 数据库只绑 18000（蓝）/18001（绿）环回。备份为方案 C 逐库一致快照，直接读写数据库、
# 不触碰 Caddy 与 8000 端口围栏，与蓝绿切换互不阻塞（备份随接流色走稳定入口）。公网与环回入口都 import 同一上游片段
# /etc/caddy/db-upstream.caddy（reverse_proxy 块，含 stream_close_delay 180s > 排空上限 120s）。
# 环回片段 /etc/caddy/db-loopback.caddy 为整站点：`:8000 { bind 127.0.0.1 ... }`——不限 Host
# （server.env 有 localhost:8000 的用法），只绑环回网卡。
#
# 所有 caddy 配置写入统一走 write_caddy_secure：同目录临时文件、显式 root:caddy 0640
# （install 失败即中止，无降级）、原子 mv、写后断言属主权限。validate 一律以 caddy 用户执行
# （root 验证查不出 caddy 读不到文件）。先 validate 再 reload；失败还原并再确认。
#
# adopt 不留 drain legacy 环节：公网在 stage1 reload 已切走且旧 WS 被首次 reload 切断，
# 环回客户端在 8000 接管前无处可迁——drain 无 beneficiary，直接停 legacy（实测空窗 76ms）。
# adopt 未完成前的任何失败/中断自动还原：Caddyfile.backup + reload + 启动 legacy + 确认 8000 健康。
#
# 状态目录固定；adopt/revert-legacy/switch/stop-old/rollback 经 systemd-run 脱离 SSH 会话；
# 输出不含 ExecStart 参数与环境变量值。
set -eEuo pipefail

STATE=${SCK_BG_STATE_DIR:-/var/lib/surrealdb-blue-green}
BLUE_PORT=${SCK_BG_BLUE_PORT:-18000}
GREEN_PORT=${SCK_BG_GREEN_PORT:-18001}
STABLE_PORT=${SCK_BG_STABLE_PORT:-8000}
UNIT_PREFIX=surrealdb-bg
LEGACY_UNIT=surrealdb.service
HONO=surreal-ck-hono.service
SNIPPET=${SCK_BG_SNIPPET:-/etc/caddy/db-upstream.caddy}
LOOPBACK_SNIPPET=${SCK_BG_LOOPBACK_SNIPPET:-/etc/caddy/db-loopback.caddy}
CADDYFILE=${SCK_BG_CADDYFILE:-/etc/caddy/Caddyfile}
CADDYDIR=$(dirname "$CADDYFILE")
DRAIN_NETRC=${SCK_BG_DRAIN_NETRC:-/etc/surrealdb/drain.netrc}
DRAIN_BUDGET_SEC=${SCK_BG_DRAIN_BUDGET:-120}
STREAM_CLOSE_DELAY=${SCK_BG_STREAM_CLOSE_DELAY:-180}   # 秒；必须 > DRAIN_BUDGET_SEC
READY_BUDGET_SEC=${SCK_BG_READY_BUDGET:-90}
MIN_AVAIL_GB=${SCK_BG_MIN_AVAIL_GB:-13}
SETTLE_SEC=${SCK_BG_SETTLE_SEC:-8}   # stage1 reload 后公网稳态观察
SCRIPT_SELF=$(readlink -f "$0")
CONFIGURE_PY="$(dirname "$SCRIPT_SELF")/surrealdb-bg-configure.py"
BG_ENV_DIR=${SCK_BG_ENV_DIR:-/etc/surrealdb/blue-green}

fail() { printf 'ABORT: %s\n' "$*" >&2; exit 1; }
note() { printf '%s\n' "$*"; }
need_root() { [[ $(id -u) == 0 ]] || fail "需要 root 执行（sudo）"; }

color_port() { case $1 in blue) echo "$BLUE_PORT" ;; green) echo "$GREEN_PORT" ;; *) fail "颜色必须为 blue|green" ;; esac; }
other_color() { case $1 in blue) echo green ;; green) echo blue ;; *) fail "颜色必须为 blue|green" ;; esac; }

phase_mark() { date -u '+%F %T' > "$STATE/phase-$1"; }
phase_done() { [[ -f $STATE/phase-$1 ]]; }

active_color() {
  [[ -f $SNIPPET ]] || { printf 'none'; return 1; }
  local p
  p=$(grep -oE "127\.0\.0\.1:($BLUE_PORT|$GREEN_PORT)" "$SNIPPET" | head -1 | grep -oE '[0-9]+$' || true)
  case $p in
    "$BLUE_PORT") printf 'blue' ;;
    "$GREEN_PORT") printf 'green' ;;
    *) printf 'unknown'; return 1 ;;
  esac
}

# ---------- caddy 配置写入（唯一入口） ----------
write_caddy_secure() {
  # $1=源文件 $2=目标。同目录临时、显式 root:caddy 0640（无降级——install 失败即中止）、
  # 原子 mv、写后断言属主与权限。Caddyfile 权限事故防线。
  local src=$1 dst=$2 staged
  staged="$dst.staged.$$"
  install -o root -g caddy -m 0640 -- "$src" "$staged" \
    || { rm -f "$staged"; fail "install root:caddy 0640 失败——中止（无降级分支）"; }
  mv -T -- "$staged" "$dst" || { rm -f "$staged"; fail "mv $dst 失败"; }
  local owner mode
  owner=$(stat -c '%U:%G' "$dst"); mode=$(stat -c '%a' "$dst")
  [[ $owner == "root:caddy" && $mode == "640" ]] \
    || fail "$dst 写后断言失败（$owner $mode ≠ root:caddy 640）"
}

# ---------- caddy 操作 ----------
caddy_validate() {
  # 以 caddy 用户验证——root 验证查不出 caddy 读不到文件的事故。$1=配置路径（默认主 Caddyfile）
  sudo -u caddy caddy validate --config "${1:-$CADDYFILE}" --adapter caddyfile >/dev/null 2>&1
}
caddy_reload() {
  if systemctl is-active --quiet caddy.service 2>/dev/null; then
    systemctl reload caddy.service
  else
    caddy reload --config "$CADDYFILE" --adapter caddyfile >/dev/null
  fi
}

write_snippet_content() {
  # $1=port $2=输出路径（普通临时文件，由调用方走 write_caddy_secure 落位）
  printf 'reverse_proxy 127.0.0.1:%s {\n\tstream_close_delay %ss\n}\n' "$1" "$STREAM_CLOSE_DELAY" > "$2"
}

write_loopback_content() {
  # 整站点：裸 :PORT 不限 Host（localhost/127.0.0.1 都匹配），bind 只绑环回网卡
  printf ':%s {\n\tbind 127.0.0.1\n\timport %s\n}\n' "$STABLE_PORT" "$SNIPPET" > "$1"
}

install_snippets() {
  # $1=color port。两个片段经 secure writer 落位
  local tmp1 tmp2
  tmp1=$(mktemp); tmp2=$(mktemp)
  write_snippet_content "$1" "$tmp1"
  write_loopback_content "$tmp2"
  write_caddy_secure "$tmp1" "$SNIPPET"
  write_caddy_secure "$tmp2" "$LOOPBACK_SNIPPET"
  rm -f "$tmp1" "$tmp2"
}

caddy_switch_to() {
  # 切流：写片段→caddy 用户 validate→reload；reload 失败还原旧片段并再 reload 确认
  local port=$1 backup
  backup=$(mktemp)
  cp -a -- "$SNIPPET" "$backup" 2>/dev/null || true
  local tmp; tmp=$(mktemp)
  write_snippet_content "$port" "$tmp"
  write_caddy_secure "$tmp" "$SNIPPET"
  rm -f "$tmp"
  if ! caddy_validate; then
    [[ -s $backup ]] && write_caddy_secure "$backup" "$SNIPPET"
    rm -f "$backup"
    fail "caddy validate 失败——片段已还原，未 reload"
  fi
  if ! caddy_reload; then
    note "警告: reload 失败——还原片段并再次 reload"
    [[ -s $backup ]] && write_caddy_secure "$backup" "$SNIPPET"
    if caddy_validate && caddy_reload; then
      note "片段已还原并恢复——流量未动"
    else
      note "!! 还原后 reload 仍失败——人工检查 caddy"
    fi
    rm -f "$backup"
    fail "caddy reload 失败——已尝试还原"
  fi
  rm -f "$backup"
}

# ---------- peer 配置核验 ----------
check_peer_key() {
  # 单元模板硬编码 SURREAL_LIVE_PEER_FORWARD=true——env 文件缺 KEY 或格式错，容器必起不来。
  # 只校验存在性与格式（64 位 hex），绝不输出值。$1=unit.env 路径
  local unitenv=$1 envfile key
  envfile=$(grep '^SURREAL_BG_ENV_FILE=' "$unitenv" 2>/dev/null | cut -d= -f2-)
  [[ -n $envfile && -f $envfile ]] || fail "unit.env 的 SURREAL_BG_ENV_FILE 缺失或文件不存在"
  key=$(grep '^SURREAL_LIVE_PEER_KEY=' "$envfile" | cut -d= -f2- | tr -d '[:space:]')
  [[ -n $key ]] || fail "$envfile 缺少 SURREAL_LIVE_PEER_KEY——adopt 前必须写入（32 字节随机值 64 位 hex，两色共用其一）"
  [[ $key =~ ^[0-9a-fA-F]{64}$ ]] || fail "SURREAL_LIVE_PEER_KEY 格式不符（须 64 位 hex）"
  note "peer key: 存在且格式合规（值不外显）"
  if grep -q '^SURREAL_LIVE_PEER_ENDPOINT=' "$envfile"; then
    note "警告: $envfile 含 SURREAL_LIVE_PEER_ENDPOINT——单元按色注入会覆盖它，建议从共享 env 移除避免歧义"
  fi
}

# ---------- db 探测 ----------
wait_ready_port() {
  local port=$1 budget=${2:-$READY_BUDGET_SEC}
  timeout "$budget" bash -c "until curl -fsS --max-time 2 http://127.0.0.1:$port/ready >/dev/null 2>&1 && curl -fsS --max-time 2 http://127.0.0.1:$port/health >/dev/null 2>&1; do sleep 1; done"
}

drain_api() {
  curl --disable --noproxy '*' -fsS --max-time 4 --netrc-file "$DRAIN_NETRC" \
    --request "$2" "http://127.0.0.1:$1/_internal/drain" 2>/dev/null
}

drained_zero() {
  python3 -c '
import json, sys
try: s = json.load(sys.stdin)
except ValueError: sys.exit(1)
ok = (isinstance(s, dict) and s.get("draining") is True and
      all(type(s.get(k)) is int and s[k] == 0 for k in ("websockets", "pending_live")))
sys.exit(0 if ok else 1)'
}

wait_drained() {
  local port=$1 deadline=$((SECONDS + DRAIN_BUDGET_SEC)) idle_since=-1
  while (( SECONDS < deadline )); do
    if drain_api "$port" GET | drained_zero; then
      (( idle_since >= 0 )) || idle_since=$SECONDS
      (( SECONDS - idle_since >= 8 )) && return 0
    else
      idle_since=-1
    fi
    sleep 1
  done
  return 1
}

journal_errors_this_boot() {
  local unit=$1 inv
  inv=$(systemctl show "$unit" -p InvocationID --value 2>/dev/null) || { echo 0; return; }
  [[ -n $inv && $inv != "n/a" ]] || { echo 0; return; }
  journalctl -u "$unit" _SYSTEMD_INVOCATION_ID="$inv" 2>/dev/null | grep -ciE 'panic|fatal|data format error|incompatible' || true
}

stable_healthy() { curl -fsS --max-time 3 "http://127.0.0.1:$STABLE_PORT/health" >/dev/null 2>&1; }

# ---------- preflight ----------
cmd_preflight() {
  need_root
  note "== preflight（只读） =="
  systemctl is-active --quiet sck-tikv-pd.service || fail "sck-tikv-pd 非 active"
  systemctl is-active --quiet sck-tikv-store.service || fail "sck-tikv-store 非 active"
  systemctl is-active --quiet "$HONO" || fail "$HONO 非 active"
  note "tikv/origin: active"

  if systemctl is-active --quiet caddy.service 2>/dev/null; then
    note "caddy: systemd active"
  elif pgrep -x caddy >/dev/null 2>&1 || pgrep -f 'caddy.*run' >/dev/null 2>&1; then
    note "caddy: 进程运行中（非 caddy.service，reload 走 CLI 路径）"
  else
    fail "caddy 未运行"
  fi
  note "caddy version: $(caddy version 2>/dev/null | awk '{print $1}')"
  id caddy >/dev/null 2>&1 || fail "无 caddy 用户——validate 需要以 caddy 用户执行"

  local owner mode
  owner=$(stat -c '%U:%G' "$CADDYFILE" 2>/dev/null || echo missing)
  mode=$(stat -c '%a' "$CADDYFILE" 2>/dev/null || echo missing)
  [[ $owner == "root:caddy" && $mode == "640" ]] || note "警告: Caddyfile 属主权限 $owner $mode ≠ root:caddy 640——adopt 会修正"
  sudo -u caddy test -r "$CADDYFILE" || fail "caddy 用户读不到 Caddyfile"

  if systemctl is-active --quiet "$LEGACY_UNIT"; then
    note "形态: legacy（$LEGACY_UNIT active，占 $STABLE_PORT）——首次过渡需 adopt"
    curl -fsS --max-time 4 "http://127.0.0.1:$STABLE_PORT/health" >/dev/null || fail "db $STABLE_PORT 非 200"
  else
    note "形态: blue-green（当前接流: $(active_color)）"
  fi

  [[ -f $DRAIN_NETRC && $(stat -c '%a' "$DRAIN_NETRC") == 600 ]] || fail "$DRAIN_NETRC 缺失或非 0600"
  note "drain.netrc: 0600 ok"

  local avail
  avail=$(free -g | awk '/^Mem:/ {print $7}')
  (( avail >= MIN_AVAIL_GB )) || fail "内存可用 ${avail}G < ${MIN_AVAIL_GB}G（两色重叠预算）"
  note "memory avail: ${avail}G >= ${MIN_AVAIL_GB}G"

  python3 - <<'PY' || fail "备份回执缺失/非 ok/超过 24h"
import json, os, re, time, calendar
p = "/var/lib/surreal-ck-backup/receipts/latest.json"
if not os.path.exists(p): raise SystemExit("无回执文件")
d = json.load(open(p))
if d.get("status") != "ok": raise SystemExit("status 非 ok")
m = re.search(r"surrealdb-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\d*Z\.cms", d.get("object",""))
if not m: raise SystemExit("object 名格式不符")
if time.time() - calendar.timegm(tuple(int(x) for x in m.groups())) > 24*3600: raise SystemExit("超过 24h")
print("backup receipt: ok")
PY

  (( STREAM_CLOSE_DELAY > DRAIN_BUDGET_SEC )) || fail "stream_close_delay 必须大于排空上限"
  note "stream_close_delay: ${STREAM_CLOSE_DELAY}s > drain 上限 ${DRAIN_BUDGET_SEC}s"

  if [[ -f $CADDYFILE ]]; then
    local hits imp
    hits=$(grep -cE "reverse_proxy[[:space:]]+127\.0\.0\.1:$STABLE_PORT([[:space:]]|$)" "$CADDYFILE" || true)
    grep -qF "$SNIPPET" "$CADDYFILE" && imp=yes || imp=no
    note "Caddyfile: reverse_proxy 127.0.0.1:$STABLE_PORT 计 $hits 处；snippet import: $imp"
  else
    note "警告: $CADDYFILE 不存在"
  fi
  note "preflight: PASS（会议房间为 0、备份窗口外等窗口条件需人工确认）"
}

# ---------- prepare ----------
cmd_prepare() {
  need_root
  local color=${1:-}
  [[ $color == blue || $color == green ]] || fail "用法: $0 prepare <blue|green>"
  note "== prepare $color（不改在用服务） =="
  mkdir -p "$STATE"; chmod 700 "$STATE"
  [[ -f $CONFIGURE_PY ]] || fail "缺 surrealdb-bg-configure.py（与脚本同目录）"
  python3 "$CONFIGURE_PY" "$color" || fail "配置生成失败"
  check_peer_key "$BG_ENV_DIR/$color.unit.env"
  local img=""
  [[ -f $BG_ENV_DIR/$color.unit.env ]] && img=$(grep '^SURREAL_BG_IMAGE=' "$BG_ENV_DIR/$color.unit.env" | cut -d= -f2- || true)
  [[ -n $img ]] || fail "unit.env 无镜像引用"
  podman image exists "$img" || fail "镜像 digest 引用不存在——先导入镜像"
  local ver
  ver=$(podman run --rm --pull=never --network=none --cgroups=disabled "$img" version 2>/dev/null | awk '{print $1}') || fail "镜像无法试运行"
  note "image version: $ver"
  grep -q 'tikv://' "$BG_ENV_DIR/$color.unit.env" || note "警告: storage 非 tikv——人工核对"
  phase_mark "prepare-$color"
  note "prepare: PASS"
}

# ---------- 内层公共 ----------
bg_trap_bootstrap() {
  exec >> "${SCK_OP_LOG}" 2>&1
  trap 'on_bg_trap ERR' ERR
  trap 'on_bg_trap HUP' HUP
  trap 'on_bg_trap INT' INT
  trap 'on_bg_trap TERM' TERM
  trap 'on_bg_trap EXIT' EXIT
}

# adopt 安全还原：任何阶段失败/中断都回到 legacy 形态。
# 幂等、best-effort；每一步独立容错，目标是「legacy 在 8000 上服务 + caddy 配置还原」。
adopt_restore() {
  note "退回: 开始 adopt 自动还原"
  systemctl enable "$LEGACY_UNIT" 2>/dev/null || true
  systemctl start "$LEGACY_UNIT" 2>/dev/null || true
  if wait_ready_port "$STABLE_PORT" 60; then
    note "退回: legacy 已在 $STABLE_PORT 就绪"
  else
    note "!! 退回: legacy 60s 未就绪——人工紧急介入"
  fi
  if [[ -f $STATE/Caddyfile.backup ]]; then
    write_caddy_secure "$STATE/Caddyfile.backup" "$CADDYFILE" \
      && note "退回: Caddyfile 已还原（root:caddy 640 已断言）" \
      || note "!! 退回: Caddyfile 还原失败——人工处理"
    if caddy_validate; then
      caddy_reload && note "退回: caddy 已 reload 回 legacy 形态" || note "!! 退回: reload 失败——人工处理"
    else
      note "!! 退回: 还原后 validate 失败——人工处理"
    fi
  fi
  if stable_healthy; then
    note "退回: $STABLE_PORT 健康——还原完成"
  else
    note "!! 退回: $STABLE_PORT 仍不健康——人工紧急介入"
  fi
}

on_bg_trap() {
  trap - ERR HUP INT TERM EXIT
  local sig=$1
  # EXIT 在成功路径也会触发——以 in-progress 标记判是否需要退回
  if [[ ! -f $STATE/adopt-in-progress && ! -f $STATE/op-in-progress ]]; then return 0; fi
  echo "$sig" > "$STATE/interrupt-reason" 2>/dev/null || true
  note "!! 中断（$sig）——执行安全退回"
  if [[ -f $STATE/adopt-in-progress ]] && ! phase_done adopt 2>/dev/null; then
    adopt_restore
  else
    # switch/rollback 中断：caddy 切流原子，流量在某一色上——确保接流色活着
    local ac; ac=$(active_color 2>/dev/null)
    if [[ $ac == blue || $ac == green ]]; then
      systemctl start "$UNIT_PREFIX@$ac.service" 2>/dev/null || true
      note "退回: 接流色 $ac 已确保运行——人工跑 verify 核对"
    else
      systemctl start "$LEGACY_UNIT" 2>/dev/null || true
      note "退回: 已尝试确保 legacy 运行"
    fi
  fi
  exit 1
}

# ---------- adopt ----------
cmd_adopt_inner() {
  need_root
  bg_trap_bootstrap
  local color=${1:-blue}
  local port; port=$(color_port "$color")
  phase_done "prepare-$color" || fail "prepare $color 未完成"
  systemctl is-active --quiet "$LEGACY_UNIT" || fail "$LEGACY_UNIT 非 active——adopt 只适用于 legacy 形态（已 adopt 过请用 switch）"
  [[ -f $CADDYFILE ]] || fail "无 Caddyfile"
  ! grep -qF "$SNIPPET" "$CADDYFILE" || fail "Caddyfile 已含 snippet import——adopt 已完成过"
  cp -a -- "$CADDYFILE" "$STATE/Caddyfile.backup"
  echo in-progress > "$STATE/adopt-in-progress"
  note "== adopt $color 开始 $(date -u '+%F %T') =="

  # 1. 起新色（此时不动任何流量）
  systemctl start "$UNIT_PREFIX@$color.service"
  if ! wait_ready_port "$port"; then
    systemctl stop "$UNIT_PREFIX@$color.service" 2>/dev/null || true
    fail "新色 ${READY_BUDGET_SEC}s 未就绪——未动任何流量"
  fi
  note "$color ready on $port"

  # 2. 写两个片段文件 + 改造 Caddyfile stage1（严格计数断言）
  install_snippets "$port"
  local tmpc; tmpc=$(mktemp)
  if ! python3 - "$CADDYFILE" "$SNIPPET" "$LOOPBACK_SNIPPET" "$STABLE_PORT" "$tmpc" <<'PYEOF'
import re, sys
path, snippet, loopback, stable, out = sys.argv[1:6]
src = open(path).read()
pattern = re.compile(r"^([ \t]*)reverse_proxy[ \t]+127\.0\.0\.1:" + re.escape(stable) + r"[ \t]*$", re.M)
hits = pattern.findall(src)
if len(hits) != 1:
    raise SystemExit("reverse_proxy 127.0.0.1:%s 出现 %d 处（预期恰 1）" % (stable, len(hits)))
indent = hits[0]
src = pattern.sub(indent + "import " + snippet, src, count=1)
marker = "# adopt-stage2-pending import " + loopback
lines = src.splitlines(keepends=True)
pos = 0
first_idx = next((i for i, l in enumerate(lines) if l.strip() and not l.strip().startswith("#")), None)
if first_idx is not None and lines[first_idx].strip() == "{":
    depth = 0
    for i in range(first_idx, len(lines)):
        depth += lines[i].count("{") - lines[i].count("}")
        if depth == 0:
            pos = i + 1
            break
lines.insert(pos, marker + "\n")
open(out, "w").write("".join(lines))
print("caddyfile transformed（stage1）")
PYEOF
  then
    rm -f "$tmpc"; fail "Caddyfile 改造断言失败——未写入，流量未动"
  fi
  write_caddy_secure "$tmpc" "$CADDYFILE"
  rm -f "$tmpc"

  # 3. caddy 用户 validate → stage1 reload（唯一一次断现有 WS 的 reload，代价已申报）
  caddy_validate || fail "stage1 validate 失败——Caddyfile 未生效前中止（还原见自动退回）"
  note "stage1 validate ok（caddy 用户）——首次 reload（断现有 WS 一次，客户端约 10s 重连）"
  caddy_reload || fail "stage1 reload 失败——自动退回 legacy 形态"
  note "stage1 reload done: 公网已切 $color:$port；后续 reload 不再断已有 WS"

  # 4. 公网稳态观察
  sleep "$SETTLE_SEC"
  note "稳态观察 ${SETTLE_SEC}s 完成——准备接管 $STABLE_PORT"

  # 5. stage2 写入 /etc/caddy 内临时文件（caddy 可读），先 validate 再停 legacy
  local stage2tmp="$CADDYDIR/.Caddyfile.stage2.$$"
  python3 - "$CADDYFILE" "$LOOPBACK_SNIPPET" "$stage2tmp.src" <<'PYEOF'
import sys
path, loopback, out = sys.argv[1], sys.argv[2], sys.argv[3]
src = open(path).read()
if "# adopt-stage2-pending import " + loopback not in src:
    raise SystemExit("stage2 标记缺失——中止")
src = src.replace("# adopt-stage2-pending import " + loopback, "import " + loopback, 1)
open(out, "w").write(src)
PYEOF
  install -o root -g caddy -m 0640 -- "$stage2tmp.src" "$stage2tmp" \
    || { rm -f "$stage2tmp.src" "$stage2tmp"; fail "stage2 临时文件 install 失败——未停 legacy"; }
  rm -f "$stage2tmp.src"
  if ! caddy_validate "$stage2tmp"; then
    rm -f "$stage2tmp"
    fail "stage2 预检失败（caddy 用户）——legacy 未停、流量无损"
  fi
  note "stage2 预检通过——停 legacy 并接管 $STABLE_PORT"

  # 6. 停 legacy → 原子 mv 接管 → reload → 测空窗。此窗口内任何失败由 trap/adopt_restore 兜底
  systemctl stop "$LEGACY_UNIT"
  systemctl disable "$LEGACY_UNIT" 2>/dev/null || true
  local t0 t1
  t0=$(date +%s%N)
  mv -T -- "$stage2tmp" "$CADDYFILE" || fail "stage2 落位失败——自动退回"
  local owner mode
  owner=$(stat -c '%U:%G' "$CADDYFILE"); mode=$(stat -c '%a' "$CADDYFILE")
  [[ $owner == "root:caddy" && $mode == "640" ]] || fail "Caddyfile 落位后属主权限异常（$owner $mode）——自动退回"
  caddy_validate || fail "stage2 validate 失败——自动退回（还原+重启 legacy）"
  caddy_reload || fail "stage2 reload 失败——自动退回（还原+重启 legacy）"
  timeout 30 bash -c "until curl -fsS --max-time 2 http://127.0.0.1:$STABLE_PORT/health >/dev/null 2>&1; do sleep 0.2; done" 2>/dev/null \
    || note "警告: $STABLE_PORT 接管 30s 未恢复"
  t1=$(date +%s%N)
  note "stable-port takeover: 空窗 $(( (t1 - t0) / 1000000 ))ms（stop legacy 后→环回代理 200）"

  # 7. enable 只留接流色
  systemctl enable "$UNIT_PREFIX@$color.service" 2>/dev/null || true
  echo "$color" > "$STATE/active-color"
  rm -f "$STATE/adopt-in-progress"
  phase_mark adopt
  trap - ERR HUP INT TERM EXIT
  note "== adopt 完成 $(date -u '+%F %T')——origin/备份/巡检仍连 $STABLE_PORT，现已由 caddy 反代到 $color =="
}

# ---------- revert-legacy ----------
cmd_revert_legacy_inner() {
  need_root
  bg_trap_bootstrap
  phase_done adopt || fail "adopt 未完成过——无 legacy 可回"
  [[ -f $STATE/Caddyfile.backup ]] || fail "无 Caddyfile.backup——无法还原 legacy 形态"
  note "== revert-legacy 开始 $(date -u '+%F %T') =="
  echo in-progress > "$STATE/adopt-in-progress"   # 复用 adopt 还原语义：中断即回 legacy
  rm -f "$STATE/phase-adopt"                        # 让 adopt_restore 判定成立
  adopt_restore
  # caddy 已还原直反代 legacy——此时 drain 接流色，客户端经公网/环回重连即落到 legacy，可干净排空
  local ac="" acport=""
  ac=$(active_color 2>/dev/null || true)
  if [[ $ac == blue || $ac == green ]]; then
    acport=$(color_port "$ac")
    drain_api "$acport" POST >/dev/null 2>&1 || true
    if wait_drained "$acport"; then
      note "退回: $ac 已排空"
    else
      note "退回: $ac ${DRAIN_BUDGET_SEC}s 未排尽——残留连接随停止硬切（revert 为应急路径）"
    fi
  fi
  # 停掉两色、恢复 enable 状态
  systemctl stop "$UNIT_PREFIX@blue.service" 2>/dev/null || true
  systemctl stop "$UNIT_PREFIX@green.service" 2>/dev/null || true
  systemctl disable "$UNIT_PREFIX@blue.service" 2>/dev/null || true
  systemctl disable "$UNIT_PREFIX@green.service" 2>/dev/null || true
  rm -f "$STATE/adopt-in-progress" "$STATE/active-color"
  rm -f "$STATE/phase-switch-done"
  trap - ERR HUP INT TERM EXIT
  if stable_healthy; then
    note "== revert-legacy 完成 $(date -u '+%F %T')——legacy 直占 $STABLE_PORT，公网已还原直反代 =="
  else
    note "!! revert-legacy 结束但 $STABLE_PORT 不健康——人工核对"
    exit 1
  fi
}

# ---------- switch ----------
cmd_switch_inner() {
  need_root
  bg_trap_bootstrap
  echo in-progress > "$STATE/op-in-progress"
  local color=${1:?need color}
  local port; port=$(color_port "$color")
  local old; old=$(other_color "$color")
  local oldport; oldport=$(color_port "$old")
  phase_done adopt || fail "adopt 未完成"
  phase_done "prepare-$color" || fail "prepare $color 未完成"
  local ac; ac=$(active_color)
  [[ $ac == "$old" ]] || fail "当前接流色 $ac 不是预期的 $old——中止"
  note "== switch $old→$color 开始 $(date -u '+%F %T') =="

  systemctl start "$UNIT_PREFIX@$color.service"
  if ! wait_ready_port "$port"; then
    systemctl stop "$UNIT_PREFIX@$color.service" 2>/dev/null || true
    note "新色未就绪——流量未动，已停止新色退出"
    exit 1
  fi
  note "$color ready on $port"
  local errs; errs=$(journal_errors_this_boot "$UNIT_PREFIX@$color.service")
  (( errs == 0 )) || note "警告: 新色启动日志有 $errs 条错误关键词——人工核对"

  caddy_switch_to "$port"
  note "caddy 已切 $color（两入口同一 upstream；已有 WS 因 stream_close_delay 不受 reload 影响，由 drain 有序迁移）"

  drain_api "$oldport" POST >/dev/null || note "警告: 旧色 drain POST 失败"
  if wait_drained "$oldport"; then
    note "$old drained——可执行 stop-old $old"
  else
    note "警告: $old ${DRAIN_BUDGET_SEC}s 未排空——新色已接流，旧色保留运行；人工判断继续等或 rollback $old"
  fi
  echo "$color" > "$STATE/active-color"
  phase_mark "switch-done"
  rm -f "$STATE/op-in-progress"
  trap - ERR HUP INT TERM EXIT
  note "== switch 完成 $(date -u '+%F %T') =="
}

# ---------- stop-old ----------
cmd_stop_old_inner() {
  need_root
  bg_trap_bootstrap
  echo in-progress > "$STATE/op-in-progress"
  local color=${1:?need color-of-old}
  local port; port=$(color_port "$color")
  local ac; ac=$(active_color)
  [[ $ac != "$color" ]] || fail "拒绝停止仍接流的 $color"
  wait_drained "$port" || fail "$color 未排空——不强制停"
  systemctl stop "$UNIT_PREFIX@$color.service"
  systemctl disable "$UNIT_PREFIX@$color.service" 2>/dev/null || true
  systemctl enable "$UNIT_PREFIX@$ac.service" 2>/dev/null || true
  note "$color 已排空停止；enable 已切到 $ac（重启后只有接流色自启）"
  rm -f "$STATE/op-in-progress"
  trap - ERR HUP INT TERM EXIT
}

# ---------- rollback ----------
cmd_rollback_inner() {
  need_root
  bg_trap_bootstrap
  echo in-progress > "$STATE/op-in-progress"
  local color=${1:?need color-to-roll-back-to}
  local port; port=$(color_port "$color")
  note "== rollback 回 $color 开始 $(date -u '+%F %T') =="
  systemctl start "$UNIT_PREFIX@$color.service" 2>/dev/null || true
  drain_api "$port" DELETE >/dev/null 2>&1 || true
  wait_ready_port "$port" || fail "回退色未就绪——人工介入"
  caddy_switch_to "$port"
  echo "$color" > "$STATE/active-color"
  note "rollback: 已切回 $color——另一色排空后 stop-old"
  rm -f "$STATE/op-in-progress"
  trap - ERR HUP INT TERM EXIT
}

# ---------- verify ----------
cmd_verify() {
  need_root
  note "== verify（只读） =="
  local ac; ac=$(active_color)
  [[ $ac == blue || $ac == green ]] || fail "接流色未知（snippet 异常或缺失）"
  note "active color: $ac"
  local port; port=$(color_port "$ac")

  if curl -fsS --max-time 3 "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
    note "L1 direct $port: db 本身健康"
  else
    note "L1 direct $port: 异常——数据库层问题"
  fi
  if curl -fsS --max-time 3 "http://127.0.0.1:$STABLE_PORT/health" >/dev/null 2>&1; then
    note "L2 loopback $STABLE_PORT: 代理路径健康"
  else
    note "L2 loopback $STABLE_PORT: 异常——若 L1 正常则是 caddy 层问题"
  fi
  systemctl is-active --quiet caddy.service 2>/dev/null && note "L3 caddy.service: active" || note "L3 caddy.service: 非 active 或未装"
  curl -fsS --max-time 3 "http://127.0.0.1:2019/config/" >/dev/null 2>&1 && note "L3 caddy admin: responsive" || note "L3 caddy admin: 无响应"

  local owner mode
  owner=$(stat -c '%U:%G' "$CADDYFILE"); mode=$(stat -c '%a' "$CADDYFILE")
  note "Caddyfile: $owner $mode"
  [[ $owner == "root:caddy" && $mode == "640" ]] || note "警告: Caddyfile 属主权限异常"

  local be=no ge=no le=no
  systemctl is-enabled "$UNIT_PREFIX@blue.service" >/dev/null 2>&1 && be=yes
  systemctl is-enabled "$UNIT_PREFIX@green.service" >/dev/null 2>&1 && ge=yes
  systemctl is-enabled "$LEGACY_UNIT" >/dev/null 2>&1 && le=yes
  note "enabled: blue=$be green=$ge legacy=$le"
  [[ $le == no ]] || note "警告: legacy 仍 enabled——重启会双起冲突"
  case "$ac" in
    blue) [[ $be == yes && $ge == no ]] || note "警告: enable 状态与接流色不符" ;;
    green) [[ $ge == yes && $be == no ]] || note "警告: enable 状态与接流色不符" ;;
  esac

  systemctl is-active --quiet "$UNIT_PREFIX@$ac.service" && note "$UNIT_PREFIX@$ac.service: active" || fail "接流色单元非 active"
  note "verify 完成——业务验收按验收单（两入口写入/LIVE）执行"
}

# ---------- 启动器 ----------
launch_detached() {
  local op=$1; shift
  need_root
  mkdir -p "$STATE"
  local ts log
  ts=$(date +%s)
  log="$STATE/$op-$ts.log"
  systemd-run --collect --unit="sck-bg-$op-$ts" /usr/bin/env \
    SCK_DETACHED=1 "SCK_OP_LOG=$log" \
    "SCK_BG_STATE_DIR=$STATE" "SCK_BG_CADDYFILE=$CADDYFILE" \
    "SCK_BG_SNIPPET=$SNIPPET" "SCK_BG_LOOPBACK_SNIPPET=$LOOPBACK_SNIPPET" \
    "SCK_BG_BLUE_PORT=$BLUE_PORT" "SCK_BG_GREEN_PORT=$GREEN_PORT" "SCK_BG_STABLE_PORT=$STABLE_PORT" \
    "SCK_BG_DRAIN_NETRC=$DRAIN_NETRC" "SCK_BG_ENV_DIR=$BG_ENV_DIR" \
    "SCK_BG_DRAIN_BUDGET=$DRAIN_BUDGET_SEC" "SCK_BG_STREAM_CLOSE_DELAY=$STREAM_CLOSE_DELAY" \
    "SCK_BG_SETTLE_SEC=$SETTLE_SEC" \
    bash "$SCRIPT_SELF" "_${op}_inner" "$@" >/dev/null 2>&1 \
    || fail "systemd-run 启动失败"
  note "$op 已在临时单元脱离会话运行；日志: $log"
  note "跟踪: tail -f $log；完成后跑 verify"
}

case "${1:-}" in
  preflight) cmd_preflight ;;
  prepare) shift; cmd_prepare "$@" ;;
  adopt) shift; launch_detached adopt "$@" ;;
  revert-legacy) shift; launch_detached revert_legacy "$@" ;;
  switch) shift; launch_detached switch "$@" ;;
  stop-old) shift; launch_detached stop_old "$@" ;;
  rollback) shift; launch_detached rollback "$@" ;;
  verify) cmd_verify ;;
  _adopt_inner) shift; cmd_adopt_inner "$@" ;;
  _revert_legacy_inner) shift; cmd_revert_legacy_inner "$@" ;;
  _switch_inner) shift; cmd_switch_inner "$@" ;;
  _stop_old_inner) shift; cmd_stop_old_inner "$@" ;;
  _rollback_inner) shift; cmd_rollback_inner "$@" ;;
  *) echo "用法: $0 preflight|prepare <色>|adopt <色>|revert-legacy|switch <色>|stop-old <色>|rollback <色>|verify" >&2; exit 2 ;;
esac
