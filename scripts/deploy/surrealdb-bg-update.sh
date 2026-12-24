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
BG_TARGET=surrealdb-blue-green.target
HONO_DROPIN_DIR=/etc/systemd/system/surreal-ck-hono.service.d
HONO_BG_DROPIN=$HONO_DROPIN_DIR/20-blue-green.conf
LEGACY_DROPIN_DIR=/etc/systemd/system/surrealdb.service.d
LEGACY_GUARD_DROPIN=$LEGACY_DROPIN_DIR/50-blue-green-guard.conf
ADOPTED_MARKER_NAME=adopted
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

# ---------- SOLE_CATALOG_WRITER 正式机制 ----------
# 生产实测（维护者测量）：SOLE=false 在有业务连接时代价很大——空闲 CPU 1.90 对 0.76 核、
# kv_scan 3949 对 823 次/秒、25 表计数 546 对 97ms。稳态接流色必须为 true；
# 但 true 模式跨事务复用目录缓存、另一节点的目录变更不可见——并行期 DDL 会分叉，
# 所以切换窗口内两色都必须 false。
# 机制：<色>.sole.env 是模板里第二个 EnvironmentFile（列在 unit.env 后，同键覆盖——systemd 实证）；
# 翻转即改写该文件并重启单元（约 2s 服务中断，c5a6 的不重启入口落地后接进这里）。
# ---- catalog-mode 运行时接口（c5a6 起）。与 drain 同一认证（root owner netrc）。
# 只在 404 时判定「旧镜像无此接口」退回重启路径；401/403 说明认证错配，必须人工处理。
catalog_mode_api() { # $1=port $2=GET|POST [$3=json-body]；stdout 出 body，且 http code 写入 stderr 不行——用 -w 合并
  local port=$1 method=$2 body=${3:-}
  if [[ -n $body ]]; then
    curl --disable --noproxy '*' -sS --max-time 130 --netrc-file "$DRAIN_NETRC" \
      -H 'Content-Type: application/json' --request "$method" --data "$body" \
      -w '\n%{http_code}' "http://127.0.0.1:$port/_internal/catalog-mode" 2>/dev/null
  else
    curl --disable --noproxy '*' -sS --max-time 8 --netrc-file "$DRAIN_NETRC" \
      --request "$method" \
      -w '\n%{http_code}' "http://127.0.0.1:$port/_internal/catalog-mode" 2>/dev/null
  fi
}

catalog_mode_has() { # $1=port：有接口返回 0，确定没有返回 1，不确定（认证问题等）也按没有处理但打警告。
  # REQUIRE_RUNTIME=1 时语义收紧：只要不是 200（含 404、鉴权异常、超时 000）一律硬中止——
  # 要求免重启的场景下，探测结果不明确就退回重启违背操作者意图，宁停勿猜。
  local port=$1 probe
  probe=$(catalog_mode_api "$port" GET | tail -1)
  case $probe in
    200) return 0 ;;
    *)
      if [[ ${REQUIRE_RUNTIME:-0} == 1 ]]; then
        fail "$port catalog-mode 探测 HTTP $probe（非 200）——--require-runtime 开启：探测不明确/无接口即中止，不退回重启"
      fi
      [[ $probe == 404 ]] || note "警告: $port catalog-mode 探测 HTTP $probe（非 200/404）——按无接口退回重启路径，人工核对认证"
      return 1 ;;
  esac
}

catalog_field() { # stdin=json body（去掉末行 http code）$1=字段名
  python3 -c '
import json, sys
try:
    s = json.load(sys.stdin)
    v = s.get(sys.argv[1])
    print("null" if v is None else (str(v).lower() if isinstance(v, bool) else v))
except Exception:
    print("null")
' "$1"
}

# 运行时切换 sole，成功（HTTP 200 且 effective 与目标一致）返回 0；409/超时/不一致非零。
# 转 false 时另校验 drained——端点在预算耗尽后也会返回 200 快照，drained=false 不算成功。
sole_runtime_apply() { # $1=color $2=true|false [$3=wait_ms 默认 120000]
  local color=$1 val=$2 wait_ms=${3:-120000} port out code body eff drained
  port=$(color_port "$color")
  out=$(catalog_mode_api "$port" POST "{\"sole\": $val, \"wait_ms\": $wait_ms}")
  code=$(printf '%s' "$out" | tail -1)
  body=$(printf '%s' "$out" | sed '$d')
  if [[ $code == 409 ]]; then
    local ra; ra=$(printf '%s' "$body" | catalog_field retry_after_seconds)
    note "catalog-mode $color 转 $val 被拒（409）——retry_after_seconds=$ra"
    return 1
  fi
  [[ $code == 200 ]] || { note "catalog-mode $color 转 $val HTTP $code——非明确成功"; return 1; }
  eff=$(printf '%s' "$body" | catalog_field effective)
  [[ $eff == "$val" ]] || { note "catalog-mode $color 转 $val 后 effective=$eff——非明确成功"; return 1; }
  if [[ $val == false ]]; then
    drained=$(printf '%s' "$body" | catalog_field drained)
    [[ $drained == true ]] || { note "catalog-mode $color 转 false 后 drained=$drained——旧目录事务未排空"; return 1; }
  fi
  return 0
}

# 对齐启动参数（只写文件不重启）——运行值已由接口翻转，重启回落启动参数，文件必须同步
sole_env_write() { # $1=color $2=true|false
  local color=$1 val=$2 f tmp
  f=$(sole_env_file "$color")
  mkdir -p "$BG_ENV_DIR"
  tmp=$(mktemp "$BG_ENV_DIR/.sole.XXXXXX")
  chmod 600 "$tmp"
  printf '# 由 surrealdb-bg-update.sh sole-writer 写入，不要手改——翻转用同一子命令。\nSURREAL_BG_SOLE_WRITER=%s\n' "$val" > "$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$f"
}

# 统一入口：有接口走运行时翻转+文件对齐（不重启），没有退回写文件+重启
sole_writer_apply_smart() { # $1=color $2=true|false
  local color=$1 val=$2 port
  port=$(color_port "$color")
  if systemctl is-active --quiet "$UNIT_PREFIX@$color.service" && catalog_mode_has "$port"; then
    if sole_runtime_apply "$color" "$val"; then
      sole_env_write "$color" "$val"
      note "catalog-mode $color=$val 运行时生效且启动参数已对齐（未重启）"
      return 0
    fi
    note "catalog-mode $color 运行时转 $val 未获明确成功——中止，不碰另一色"
    return 1
  fi
  # 接口不可用（旧镜像/单元未激活）——退回写文件+重启路径
  sole_writer_apply "$color" "$val" || fail "sole-writer $color $val 未获明确成功——人工核对"
}


sole_env_file() { echo "$BG_ENV_DIR/$1.sole.env"; }

sole_state() { # 按配置输出 true|false；文件缺失/无 true 行即 false（unit.env 兜底默认）
  local f; f=$(sole_env_file "$1")
  if [[ -f $f ]] && grep -q '^SURREAL_BG_SOLE_WRITER=true' "$f" 2>/dev/null; then echo true; else echo false; fi
}

sole_runtime() { # 运行值 true|false|unknown——有 catalog-mode 接口读 effective（运行时翻转的权威值），
  # 旧镜像退回 podman inspect 容器启动环境
  local color=$1
  systemctl is-active --quiet "$UNIT_PREFIX@$color.service" || { echo unknown; return; }
  local port out code body eff
  port=$(color_port "$color")
  out=$(catalog_mode_api "$port" GET 2>/dev/null)
  code=$(printf '%s' "$out" | tail -1)
  if [[ $code == 200 ]]; then
    body=$(printf '%s' "$out" | sed '$d')
    eff=$(printf '%s' "$body" | catalog_field effective)
    case $eff in true|false) echo "$eff"; return ;; esac
  fi
  local v
  v=$(podman inspect "surrealdb-$color" 2>/dev/null | python3 -c "
import json, sys
try:
    d = json.load(sys.stdin)
    env = d[0]['Config']['Env'] or []
    hit = [e.split('=', 1)[1] for e in env if e.startswith('SURREAL_TIKV_SOLE_CATALOG_WRITER=')]
    print(hit[-1] if hit else 'unknown')
except Exception:
    print('unknown')
")
  case $v in true|false) echo "$v" ;; *) echo unknown ;; esac
}

sole_dropin_override() { # service.d 下有覆盖 ExecStart 的 drop-in 即返回 0（危险：机制外配置）
  local d="/etc/systemd/system/$UNIT_PREFIX@$1.service.d"
  [[ -d $d ]] || return 1
  grep -q '^ExecStart=' "$d"/*.conf 2>/dev/null
}

# 一致性门：配置值与运行值不符、或存在机制外 drop-in——一律中止（维护者要求：
# 生产曾用覆盖整条 ExecStart 的 drop-in 打 true，脚本只读 sole.env 会误判放行）。
sole_consistency_check() { # $1=color；通过则返回 0
  local color=$1 cfg run
  if sole_dropin_override "$color"; then
    fail "$color 的 $UNIT_PREFIX@$color.service.d 下存在覆盖 ExecStart 的 drop-in——机制外配置使 sole.env 失真，先按操作单迁移段收敛到 sole.env 机制"
  fi
  cfg=$(sole_state "$color"); run=$(sole_runtime "$color")
  if [[ $run != unknown && $run != "$cfg" ]]; then
    fail "$color SOLE 配置值($cfg)与运行值($run)不一致——先 sole-writer $color $cfg 重启对齐，或人工核对后改配置"
  fi
}

# 有效值：运行中看运行值，未运行看配置值（调用前先 sole_consistency_check）
sole_effective() {
  local run; run=$(sole_runtime "$1")
  [[ $run != unknown ]] && echo "$run" || sole_state "$1"
}


# Ties the only planned same-color restart path to a precise before/after
# process identity. Marker failures do not block or change the restart action.
host_health_db_start_values() {
  local unit=$1 values stamp='' count='' key value
  values=$(timeout 2s systemctl show --no-pager --property=ExecMainStartTimestampMonotonic --property=NRestarts "$unit") || return 1
  while IFS='=' read -r key value; do
    case $key in
      ExecMainStartTimestampMonotonic) stamp=$value ;;
      NRestarts) count=$value ;;
    esac
  done <<< "$values"
  [[ $stamp =~ ^[1-9][0-9]{0,18}$ && $count =~ ^[0-9]{1,10}$ ]] || return 1
  printf '%s %s\n' "$stamp" "$count"
}

host_health_db_plan_marker() {
  local unit=$1 plan=$2 phase=$3 stamp=$4 count=$5
  timeout 2s logger --journald <<EOF
MESSAGE_ID=f3c94c1d49cf46d9b979c4265e964e56
MESSAGE=Host health planned database restart
UNIT=$unit
SCK_DB_PLAN_ID=$plan
SCK_DB_PLAN_PHASE=$phase
SCK_DB_PLAN_START=$stamp
SCK_DB_PLAN_RESTARTS=$count
EOF
}

host_health_restart_db_unit() {
  local unit=$1 plan='' before after old_start old_count new_start new_count rc
  if before=$(host_health_db_start_values "$unit") && read -r plan </proc/sys/kernel/random/uuid; then
    read -r old_start old_count <<< "$before"
    if ! host_health_db_plan_marker "$unit" "$plan" before "$old_start" "$old_count"; then
      note "警告: host-health 无法记录计划重启标记"
      plan=''
    fi
  fi
  if systemctl restart "$unit"; then
    if [[ -n $plan ]]; then
      if after=$(host_health_db_start_values "$unit") \
          && read -r new_start new_count <<< "$after" && [[ $new_count == 0 && $new_start != "$old_start" ]]; then
        host_health_db_plan_marker "$unit" "$plan" after "$new_start" "$new_count" \
          || note "警告: host-health 无法确认计划重启标记"
      else
        # An automatic replacement after the manual restart is not planned.
        host_health_db_plan_marker "$unit" "$plan" aborted "$old_start" "$old_count" \
          || note "警告: host-health 无法关闭计划重启标记"
      fi
    fi
  else
    rc=$?
    if [[ -n $plan ]]; then
      host_health_db_plan_marker "$unit" "$plan" aborted "$old_start" "$old_count" \
        || note "警告: host-health 无法关闭失败重启标记"
    fi
    return "$rc"
  fi
}

sole_writer_apply() { # 写文件+重启+健康确认；$1=color $2=true|false
  local color=$1 val=$2 port f
  port=$(color_port "$color")
  f=$(sole_env_file "$color")
  mkdir -p "$BG_ENV_DIR"
  # 先以 0600 创建再写内容（netrc 同款教训：密钥/配置都不先明文落盘再改权限）
  local tmp; tmp=$(mktemp "$BG_ENV_DIR/.sole.XXXXXX")
  chmod 600 "$tmp"
  printf '# 由 surrealdb-bg-update.sh sole-writer 写入，不要手改——翻转用同一子命令。\nSURREAL_BG_SOLE_WRITER=%s\n' "$val" > "$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$f"
  if systemctl is-active --quiet "$UNIT_PREFIX@$color.service"; then
    host_health_restart_db_unit "$UNIT_PREFIX@$color.service"
    if wait_ready_port "$port"; then
      note "sole-writer $color=$val 已生效（重启后 $port 健康）"
    else
      fail "sole-writer $color=$val 重启后 $port 未就绪——人工介入"
    fi
  else
    note "sole-writer $color=$val 已写入（单元未运行，下次启动生效）"
  fi
}

cmd_sole_writer() {
  need_root
  local color=${1:-} val=${2:-}
  [[ $color == blue || $color == green ]] || fail "用法: $0 sole-writer <blue|green> <true|false>"
  [[ $val == true || $val == false ]] || fail "值必须为 true|false"
  # true 只允许打在接流色上——双 sole writer 是目录分叉风险，必须挡住
  if [[ $val == true ]]; then
    local ac; ac=$(active_color)
    [[ $ac == "$color" ]] || fail "拒绝: $color 不是当前接流色（$ac）——SOLE=true 只允许接流色，双写 true 有目录分叉风险"
    local other; other=$(other_color "$color")
    sole_consistency_check "$other"
    if systemctl is-active --quiet "$UNIT_PREFIX@$other.service"; then
      [[ $(sole_effective "$other") == false ]] || fail "拒绝: $other 运行值为 true——先 sole-writer $other false"
    fi
  fi
  # 手工翻转与 switch/stop-old 同路：接口在就运行时生效免重启，接口缺失才退回重启。
  # 生产实证（v3 上线夜）：装 #1053 之前脚本的主机两段都走了重启，origin 断连约 3 秒——
  # 不是二进制缺接口，是脚本不知道接口存在。
  sole_writer_apply_smart "$color" "$val"
}

# ---------- origin 依赖与 legacy 启动守卫 ----------
# 阻断分析：hono 主单元与 10-db-dependency.conf 的 Wants=surrealdb.service 不看 enabled——
# adopt 后任何 origin 重启都会拉起旧单元（Restart=always 一直抢 8000）；整机重启时旧库可能
# 先于 caddy 占住 8000 致 caddy 启动失败。处理：drop-in 给 hono 追加指向中性 target 的依赖
#（systemd 249 实证空赋值不能清空 list——Wants=surrealdb.service 依然存在并会触发启动 JOB，
# 真正挡住旧库的是 ConditionPathExists 守卫）；target 为中性锚点不拉任何单元——
# 接流色由 enable 独立自启、caddy 独立自启；
# legacy 加 ConditionPathExists 守卫：adopted 标记存在时拒绝启动。生产禁止 mask，不用。
install_bg_target() {
  # 中性锚点 target——无依赖，只为依赖改写提供稳定目标。幂等。
  if [[ ! -f /etc/systemd/system/$BG_TARGET ]]; then
    printf '[Unit]\nDescription=SurrealDB blue-green anchor (no dependencies)\n\n[Target]\n' \
      > /etc/systemd/system/$BG_TARGET || fail "写 $BG_TARGET 失败"
    note "已安装中性锚点 $BG_TARGET"
  fi
}

hono_deps_to_bg() {
  install_bg_target
  mkdir -p "$HONO_DROPIN_DIR"
  # systemd 249 实证：drop-in 的 Wants=/After= 空赋值不能清空已有列表，只能追加——
  # Wants=surrealdb.service 在 adopt 后依然存在于 hono 的依赖里。真正挡住 legacy 启动的是
  # ConditionPathExists 守卫（见 legacy_guard_on）；此处追加中性 target 的意义是 hono 启动时
  # 拉起蓝绿锚点（配合接流色 enable 自启），而非移除旧依赖。
  printf '[Unit]\nWants=%s\nAfter=%s\n' "$BG_TARGET" "$BG_TARGET" \
    > "$HONO_BG_DROPIN" || fail "写 hono 依赖 drop-in 失败"
  chmod 0644 "$HONO_BG_DROPIN"
  note "hono 依赖已改写指向 $BG_TARGET（$HONO_BG_DROPIN）"
}

hono_deps_restore() {
  rm -f "$HONO_BG_DROPIN"
  note "hono 依赖 drop-in 已移除——恢复 legacy 原始依赖"
}

legacy_guard_on() {
  mkdir -p "$LEGACY_DROPIN_DIR"
  # adopted 标记存在则 legacy 拒绝启动——origin Wants 残留、误 systemctl start、开机自启全挡住
  printf '[Unit]\nConditionPathExists=!%s/%s\n' "$STATE" "$ADOPTED_MARKER_NAME" \
    > "$LEGACY_GUARD_DROPIN" || fail "写 legacy 守卫 drop-in 失败"
  chmod 0644 "$LEGACY_GUARD_DROPIN"
  systemctl daemon-reload
  note "legacy 启动守卫已启用（$ADOPTED_MARKER_NAME 标记存在即拒启）"
}

legacy_guard_off() {
  rm -f "$LEGACY_GUARD_DROPIN"
  systemctl daemon-reload
  note "legacy 启动守卫已解除"
}

# host-health 监控清单改写：DEFAULT_UNITS 写死 surrealdb.service，adopt 后误报 critical。
# 生产事实（2026-12-17）：host-health 从 --ops-env-file 文件读取 HOST_HEALTH_UNITS，
# 不看进程环境变量——systemd drop-in 的 Environment= 无效。必须改文件里的这一行。
# 原子写入（tmp+rename），属主 root:root、权限 400，其余行原样保留；revert 时按备份还原。
HOST_HEALTH_ENV_FILE=/etc/surreal-ck-host-health/ops-alert.env

host_health_units_line() {
  printf 'HOST_HEALTH_UNITS=sck-tikv-pd.service,sck-tikv-store.service,surrealdb-bg@%s.service,caddy.service,surreal-ck-hono.service' "$1"
}

host_health_write_env() {
  # $1=内容源文件。原子替换并断言属主权限；失败返回非零。
  local srcf=$1 tmp
  tmp=$(mktemp /etc/surreal-ck-host-health/.ops-alert.env.XXXXXX) || return 1
  cat "$srcf" > "$tmp" && chmod 0400 "$tmp" && chown root:root "$tmp" \
    && mv -f "$tmp" "$HOST_HEALTH_ENV_FILE"
}

host_health_cutover_us() {
  python3 -c 'import time; print(time.monotonic_ns() // 1000)'
}

host_health_track() {
  # $1=接流色 $2=切前的 start / NRestarts $3=Caddy 确认切流时的 monotonic 微秒。
  # 原子保存清单和交接基线；首轮巡检可复核确认接流后的真实重启。
  # env 文件不存在则跳过（drill/未装机环境）
  [[ -f $HOST_HEALTH_ENV_FILE ]] || return 0
  # 首次改写前备份原文件（revert 还原凭证）；已有备份不覆盖——否则二次切换会丢原始行
  if [[ ! -f $STATE/ops-alert-env.backup ]]; then
    cp -p "$HOST_HEALTH_ENV_FILE" "$STATE/ops-alert-env.backup" \
      || { note "警告: host-health env 备份失败——拒绝改写，人工核对"; return 0; }
  fi
  local work newline old_start='' old_count='' boot='' cutover=${3:-}
  work=$(mktemp) || return 0
  newline=$(host_health_units_line "$1")
  # 清单和交接基线同时替换；其余内容原样。巡检改写失败不能打断已切流的后续处理。
  if grep -q '^HOST_HEALTH_UNITS=' "$HOST_HEALTH_ENV_FILE"; then
    if ! sed -e "s|^HOST_HEALTH_UNITS=.*|$newline|" -e '/^HOST_HEALTH_DB_HANDOFF=/d' "$HOST_HEALTH_ENV_FILE" > "$work"; then
      note "警告: host-health 监控清单准备失败——人工核对"
      rm -f "$work" || true
      return 0
    fi
  elif ! { sed '/^HOST_HEALTH_DB_HANDOFF=/d' "$HOST_HEALTH_ENV_FILE" > "$work" &&
           printf '\n%s\n' "$newline" >> "$work"; }; then
    note "警告: host-health 监控清单准备失败——人工核对"
    rm -f "$work" || true
    return 0
  fi
  if read -r old_start old_count <<< "$2" && read -r boot </proc/sys/kernel/random/boot_id \
      && [[ $old_start =~ ^[1-9][0-9]{0,18}$ && $old_count =~ ^[0-9]{1,10}$ && $cutover =~ ^[1-9][0-9]{0,18}$ ]]; then
    if ! printf '\nHOST_HEALTH_DB_HANDOFF=%s@%s.service|%s|%s|%s|%s\n' \
        "$UNIT_PREFIX" "$1" "${boot//-/}" "$old_start" "$old_count" "$cutover" >> "$work"; then
      note "警告: host-health 交接基线准备失败——人工核对"
      rm -f "$work" || true
      return 0
    fi
  else
    note "警告: host-health 无法记录切流交接基线"
  fi
  if host_health_write_env "$work"; then
    note "host-health 监控清单已跟踪接流色 $1（ops-alert.env 原子改写，root:root 0400）"
  else
    note "警告: host-health env 写入失败——人工核对监控清单"
  fi
  rm -f "$work" || true
}

host_health_restore() {
  [[ -f $STATE/ops-alert-env.backup && -f $HOST_HEALTH_ENV_FILE ]] || return 0
  if host_health_write_env "$STATE/ops-alert-env.backup"; then
    rm -f "$STATE/ops-alert-env.backup"
    note "host-health 监控清单已还原（ops-alert.env 备份恢复）"
  else
    note "警告: host-health env 还原失败——人工核对"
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
def unambiguous(pairs):
    result = dict(pairs)
    if len(result) != len(pairs): raise ValueError("duplicate field")
    return result
try: status = json.load(sys.stdin, object_pairs_hook=unambiguous)
except (ValueError, RecursionError): sys.exit(1)
required = ("websockets", "pending_live", "http_in_flight", "write_transactions_open",
            "write_transactions_committing", "maintenance_tasks_in_flight")
ok = (isinstance(status, dict) and status.get("draining") is True and
      all(type(status.get(k)) is int and status[k] == 0 for k in required))
sys.exit(0 if ok else 1)'
}

# stdin=排空状态 → 一行说明。只输出已知字段名与数值；null 是「结果未知」，不等于 0。
drain_report() {
  python3 -c '
import json, sys
required = ("websockets", "pending_live", "http_in_flight", "write_transactions_open",
            "write_transactions_committing", "maintenance_tasks_in_flight")
try: status = json.load(sys.stdin)
except (ValueError, RecursionError): status = None
if not isinstance(status, dict):
    print("排空接口没有返回可用状态"); sys.exit()
parts = [] if status.get("draining") is True else ["未处于排空"]
for key in required:
    if key not in status: parts.append(key + "=未返回")
    elif status[key] is None: parts.append(key + "=未知")
    elif type(status[key]) is not int: parts.append(key + "=无效")
    elif status[key] != 0: parts.append(f"{key}={status[key]}")
if any(key not in status for key in required):
    parts.append("该版本不能自动确认排空，须按首次切换清单人工确认")
print("，".join(parts) or "各项为 0，但未能连续 8 秒确认")'
}

# 到上限仍未确认即返回 1 并写明卡在哪一项；调用方一律保留实例，不因超时强停。
wait_drained() {
  local port=$1 deadline=$((SECONDS + DRAIN_BUDGET_SEC)) idle_since=-1 receipt=""
  while (( SECONDS < deadline )); do
    receipt=$(drain_api "$port" GET) || receipt=""
    if drained_zero <<<"$receipt"; then
      (( idle_since >= 0 )) || idle_since=$SECONDS
      (( SECONDS - idle_since >= 8 )) && return 0
    else
      idle_since=-1
    fi
    sleep 1
  done
  note "排空未确认（端口 ${port}，等待 ${DRAIN_BUDGET_SEC}s）: $(drain_report <<<"$receipt")"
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

  # SOLE 状态报告：稳态接流色应 true、另一色 false；切换窗口内才允许双 false
  local sb sg; sb=$(sole_state blue); sg=$(sole_state green)
  note "sole-writer 配置: blue=$sb green=$sg"
  # 模板变量兜底核验：unit.env 或 sole.env 至少一处定义 SURREAL_BG_SOLE_WRITER，
  # 否则模板展开为空串、容器必起不来（旧版 configure 生成的 unit.env 没有该行）。
  local c
  for c in blue green; do
    if [[ -f $BG_ENV_DIR/$c.unit.env ]] && ! grep -q '^SURREAL_BG_SOLE_WRITER=' "$BG_ENV_DIR/$c.unit.env" 2>/dev/null && [[ ! -f $(sole_env_file "$c") ]]; then
      note "警告: $c 的 unit.env 缺 SURREAL_BG_SOLE_WRITER 且无 sole.env——模板展开将为空串，先用 sole-writer $c false 补写"
    fi
  done

  (( STREAM_CLOSE_DELAY > DRAIN_BUDGET_SEC )) || fail "stream_close_delay 必须大于排空上限"
  note "stream_close_delay: ${STREAM_CLOSE_DELAY}s > drain 上限 ${DRAIN_BUDGET_SEC}s"

  # 镜像保卫：podman-auto-update 的 ExecStartPost 会 image prune 删无标签镜像（生产事故），必须停用
  if systemctl is-enabled --quiet podman-auto-update.timer 2>/dev/null || systemctl is-active --quiet podman-auto-update.timer 2>/dev/null; then
    fail "podman-auto-update.timer 仍在启用/运行——它会 prune 掉回退镜像，先停用（systemctl disable --now podman-auto-update.timer）"
  fi
  note "podman-auto-update.timer: 已停用"
  # 已配置各色的镜像引用逐一核验存在——当前色与回退色缺一不可
  local envf imgref missing=0
  for envf in "$BG_ENV_DIR"/*.unit.env; do
    [[ -f $envf ]] || continue
    imgref=$(grep '^SURREAL_BG_IMAGE=' "$envf" | cut -d= -f2- || true)
    if [[ -z $imgref ]]; then note "警告: $(basename "$envf") 无镜像引用"; continue; fi
    if podman image exists "$imgref"; then
      note "镜像引用 ok: $(basename "$envf" .unit.env) -> ${imgref:0:32}…"
    else
      note "!! 镜像缺失: $(basename "$envf" .unit.env) -> $imgref"; missing=1
    fi
  done
  (( missing == 0 )) || fail "有色镜像引用在主机上不存在——先从归档恢复并打 keep 标签"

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
  local color=${1:-} image_arg="" receipt_arg="" expect_commit=""
  shift || true
  while [[ $# -gt 0 ]]; do
    case $1 in
      --image) image_arg=$2; shift 2 ;;
      --receipt) receipt_arg=$2; shift 2 ;;
      --expect-commit) expect_commit=$2; shift 2 ;;
      *) fail "未知参数: $1（用法: prepare <色> [--image repo@sha256:…] [--receipt receipt.json] [--expect-commit sha]）" ;;
    esac
  done
  [[ $color == blue || $color == green ]] || fail "用法: $0 prepare <blue|green> [--image …] [--receipt …] [--expect-commit sha]"
  note "== prepare $color（不改在用服务） =="
  mkdir -p "$STATE"; chmod 700 "$STATE"
  [[ -f $CONFIGURE_PY ]] || fail "缺 surrealdb-bg-configure.py（与脚本同目录）"
  if [[ -n $image_arg ]]; then
    python3 "$CONFIGURE_PY" "$color" --image "$image_arg" || fail "配置生成失败"
  else
    python3 "$CONFIGURE_PY" "$color" || fail "配置生成失败"
  fi
  check_peer_key "$BG_ENV_DIR/$color.unit.env"
  local img=""
  [[ -f $BG_ENV_DIR/$color.unit.env ]] && img=$(grep '^SURREAL_BG_IMAGE=' "$BG_ENV_DIR/$color.unit.env" | cut -d= -f2- || true)
  [[ -n $img ]] || fail "unit.env 无镜像引用"
  podman image exists "$img" || fail "镜像 digest 引用不存在——先导入镜像"
  # digest 取值不依赖 --format 模板（3.4.4 上模板输出不可靠），用 python 解析完整 JSON
  local img_digest
  img_digest=$(podman image inspect "$img" 2>/dev/null | python3 -c "
import json, sys
try:
    data = json.load(sys.stdin)
    item = data[0] if isinstance(data, list) else data
    print((item.get('Digest') or '').replace('sha256:', '')[:12])
except Exception:
    print('')
" || true)
  local commitish=""
  [[ -n $receipt_arg && -f $receipt_arg ]] && commitish=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('image',{}).get('commit','') or '')" "$receipt_arg" 2>/dev/null || true)
  local want_commit="${expect_commit:-$commitish}"
  [[ -n $want_commit ]] || fail "缺候选提交——prepare 必须带 --expect-commit <sha> 或含 image.commit 的 --receipt（版本门是硬中止，无输入无法核验）"
  # 版本门（硬中止）：用将要写进单元的同一个引用实际运行 version，
  # 提交串必须等于候选提交、架构必须等于主机架构——多架构镜像引用解析错
  # 或 tar 加载错乱时，这里会把错误二进制拦在门外。
  local verline ver ver_commit ver_arch host_arch
  verline=$(podman run --rm --pull=never --network=none --cgroups=disabled "$img" version 2>/dev/null) || fail "镜像无法试运行"
  ver=$(echo "$verline" | awk '{print $1}')
  note "image version: $verline"
  ver_commit=$(echo "$verline" | grep -oE '\+sha\.[0-9a-f]{7,40}' | head -1 | sed 's/+sha\.//')
  [[ -n $ver_commit ]] || fail "version 输出无 +sha.<commit> 提交串——无法核验，拒绝继续: $verline"
  [[ $want_commit == "$ver_commit"* || $ver_commit == "$want_commit"* ]] || fail "版本门: 镜像提交 $ver_commit != 候选 $want_commit——引用解析到了错误的二进制，拒绝继续"
  ver_arch=$(echo "$verline" | grep -oE 'for linux[/ ]on[/ ]?[a-z0-9_]+|for linux/[a-z0-9_]+' | head -1 | grep -oE '[a-z0-9_]+$')
  host_arch=$(uname -m)
  case "$host_arch:$ver_arch" in
    aarch64:arm64|aarch64:aarch64|x86_64:x86_64|x86_64:amd64) : ;;
    *) fail "版本门: 镜像架构 ${ver_arch:-未知} != 主机架构 $host_arch——引用解析到了错误架构，拒绝继续" ;;
  esac
  note "版本门 ok: 提交 $ver_commit、架构 $ver_arch（主机 $host_arch）"
  # keep 标签核验（prepare 不打标签——导入段已按 keep-<提交> 命名打好，这里只验）：
  # 无 keep 标签的 digest 引用镜像是悬空的，任何 image prune 都会删（生产回退镜像事故）。
  python3 - "$img" "${want_commit:0:8}" <<'KEEPCHK' || fail "无 keep-<提交> 标签——按操作单第 1 段打好再 prepare（prepare 不代为打标签）"
import json, subprocess, sys
img, commit8 = sys.argv[1], sys.argv[2]
out = subprocess.run(["podman", "image", "inspect", img], capture_output=True, text=True)
if out.returncode != 0:
    raise SystemExit("镜像 inspect 失败")
data = json.loads(out.stdout)
item = data[0] if isinstance(data, list) else data
tags = item.get("RepoTags") or []
want = "keep-" + commit8
if not any(want in t for t in tags):
    raise SystemExit(f"镜像无 {want} 标签（现有: {tags or '无'}）")
print(f"keep 标签核验 ok: {[t for t in tags if want in t][0]}")
KEEPCHK
  if [[ -n $receipt_arg ]]; then
    [[ -f $receipt_arg ]] || fail "receipt 文件不存在: $receipt_arg"
    python3 - "$receipt_arg" "$ver" <<'RCPT' || fail "receipt 与镜像不匹配——拒绝继续"
import json, sys
receipt = json.load(open(sys.argv[1]))
want = receipt.get("version", "")
got = sys.argv[2]
if not want or want != got:
    raise SystemExit(f"receipt version {want!r} != 镜像 version {got!r}")
digest = receipt.get("image", {}).get("layout_index_digest") or ""
print(f"receipt 核验 ok: version {got}" + (f"，index digest {digest[:19]}…" if digest else ""))
RCPT
  fi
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
# 确认 $STABLE_PORT 的监听进程就是 legacy 的数据库进程（而不是 caddy 反代到新色）。
# 经 caddy 探测会误报——legacy 绑定失败时 8000 仍可能被 caddy 占着转发到新色。
stable_is_legacy() {
  # legacy 直占时，caddy 配置已还原为直反代 legacy——但此刻若 caddy 仍在反代新色，
  # 本函数必须返回假。判据：8000 上没有 caddy 监听，且 legacy 单元 active。
  systemctl is-active --quiet "$LEGACY_UNIT" || return 1
  ! ss -ltnp 2>/dev/null | grep -E "127\.0\.0\.1:$STABLE_PORT\b" | grep -qi caddy || return 1
  curl -fsS --max-time 3 "http://127.0.0.1:$STABLE_PORT/health" >/dev/null 2>&1
}

adopt_restore() {
  note "退回: 开始 adopt 自动还原（顺序：先还原 caddy 释放 ${STABLE_PORT}，再启 legacy，最后停新色）"
  # 1. 先还原 Caddyfile 并 reload——把 8000 从 caddy 反代手里放出来，legacy 才绑得上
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
  # 2. 解除守卫与标记、还原 hono 依赖，再启动 legacy 并核验 8000 监听者确为 legacy
  legacy_guard_off
  rm -f "$STATE/$ADOPTED_MARKER_NAME"
  hono_deps_restore
  host_health_restore
  systemctl enable "$LEGACY_UNIT" 2>/dev/null || true
  systemctl start "$LEGACY_UNIT" 2>/dev/null || true
  if wait_ready_port "$STABLE_PORT" 60 && stable_is_legacy; then
    note "退回: legacy 已在 $STABLE_PORT 就绪（监听者核验为 legacy 本体）"
  else
    note "!! 退回: legacy 60s 未就绪或 8000 监听者非 legacy——人工紧急介入"
  fi
  # 3. 对每个退场色取得该实例自己的排空证据；中断还原使用同一门槛。
  # 任一读回不确定则保留进程和还原状态，不让 ERR/EXIT 再走另一条停机路径。
  if ! stable_is_legacy; then
    note "退回: 未确认 legacy 正常接流，保留蓝绿实例，请人工核对"
    trap - ERR HUP INT TERM EXIT
    return 1
  fi
  local c port state
  for c in blue green; do
    state=$(systemctl show "$UNIT_PREFIX@$c.service" -p ActiveState --value 2>/dev/null) || state=unknown
    case "$state" in
      inactive) continue ;;
      active) ;;
      *) note "退回: $c 运行状态未确认，保留实例，请人工核对"
         trap - ERR HUP INT TERM EXIT
         return 1 ;;
    esac
    port=$(color_port "$c")
    if ! drain_api "$port" POST >/dev/null 2>&1 || ! wait_drained "$port"; then
      note "退回: $c 未确认排空，保留运行，请人工核对"
      trap - ERR HUP INT TERM EXIT
      return 1
    fi
    if ! systemctl stop "$UNIT_PREFIX@$c.service"; then
      note "退回: $c 停止未确认，请人工核对"
      trap - ERR HUP INT TERM EXIT
      return 1
    fi
    note "退回: 新色 $c 已排空并停止"
  done
  rm -f "$STATE/phase-adopt" "$STATE/phase-switch-done" "$STATE/adopt-in-progress" "$STATE/interrupt-reason"
  if stable_is_legacy; then
    note "退回: $STABLE_PORT 健康且为 legacy 本体——还原完成"
  elif stable_healthy; then
    note "!! 退回: $STABLE_PORT 健康但监听者非 legacy——人工核对形态"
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
  rm -f "$STATE/phase-adopt" "$STATE/phase-switch-done" "$STATE/interrupt-reason"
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
  local db_handoff_snapshot db_handoff_us
  db_handoff_snapshot=$(host_health_db_start_values "$UNIT_PREFIX@$color.service") || true
  caddy_reload || fail "stage1 reload 失败——自动退回 legacy 形态"
  db_handoff_us=$(host_health_cutover_us) || true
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

  # 6. 依赖改写+legacy 守卫先行，再停 legacy → 原子 mv 接管 → reload → 测空窗
  hono_deps_to_bg
  touch "$STATE/$ADOPTED_MARKER_NAME"
  legacy_guard_on
  systemctl daemon-reload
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

  # 7. enable 只留接流色——另一色与 legacy 显式 disable，enable 失败即 abort（整机重启恢复依赖它）
  systemctl enable "$UNIT_PREFIX@$color.service" 2>/dev/null || fail "enable $color 失败——重启后无库自启"
  local other=green; [[ $color == green ]] && other=blue
  systemctl disable "$UNIT_PREFIX@$other.service" 2>/dev/null || true
  systemctl disable "$LEGACY_UNIT" 2>/dev/null || true
  systemctl is-enabled --quiet "$UNIT_PREFIX@$color.service" 2>/dev/null || fail "enable $color 未生效——重启后无库自启"
  echo "$color" > "$STATE/active-color"
  host_health_track "$color" "$db_handoff_snapshot" "$db_handoff_us"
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
  # 并行门：revert 期间 legacy 与接流色并行——true 模式跨事务复用目录缓存，
  # 另一节点目录变更不可见，两边都必须 false。旧单元读共享 env 的 SOLE 键；
  # 接流色是 true 时脚本自动转 false（约 2s 重启），不留给人记。
  local legsole
  legsole=$(grep '^SURREAL_TIKV_SOLE_CATALOG_WRITER=' /etc/surrealdb/surrealdb.env 2>/dev/null | cut -d= -f2- | tr -d '[:space:]')
  [[ $legsole == false ]] || fail "共享 env 的 SOLE_CATALOG_WRITER 非 false（legacy 启动会按它跑）——先改 false"
  local ac; ac=$(active_color)
  if [[ $ac == blue || $ac == green ]]; then
    sole_consistency_check "$ac"
    if [[ $(sole_effective "$ac") == true ]]; then
      note "接流色 $ac 运行值为 true——自动转 false 再还原（重启约 2s）"
      sole_writer_apply "$ac" false
    fi
  fi
  echo in-progress > "$STATE/adopt-in-progress"   # 复用 adopt 还原语义：中断即回 legacy
  rm -f "$STATE/phase-adopt"                        # 让 adopt_restore 判定成立
  # caddy 先还原直反代 legacy、再启 legacy——此时 drain 接流色，客户端有处可迁，干净排空后停色
  adopt_restore drain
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
  # SOLE 门（硬中止）：切换窗口内两色都必须是 false——true 模式跨事务复用目录缓存，
  # 另一节点的目录变更不可见，并行期 DDL 会分叉。稳态接流色是 true，操作者须先
  # sole-writer $old false（约 2s 重启）。配置与运行值不一致或存在机制外 drop-in 同样中止。
  sole_consistency_check blue; sole_consistency_check green
  local sb sg; sb=$(sole_effective blue); sg=$(sole_effective green)
  if [[ $sg == true || $sb == true ]]; then
    # 接流色是 true 且另一色 false：有 catalog-mode 接口就自动运行时转 false（排空旧目录
    # 事务、不重启）；无接口维持原硬门——人工 sole-writer 重启后再来。POST 未获明确成功不起另一色。
    local acsol; acsol=$(sole_effective "$old")
    local othersol; othersol=$(sole_effective "$color")
    if [[ $acsol == true && $othersol == false ]] && systemctl is-active --quiet "$UNIT_PREFIX@$old.service" && catalog_mode_has "$(color_port "$old")"; then
      note "接流色 $old 运行值 true——经 catalog-mode 接口转 false 并等待目录事务排空（不重启）"
      sole_runtime_apply "$old" false || fail "catalog-mode 转 false 未获明确成功——中止，未启动另一色"
      sole_env_write "$old" false
      note "$old catalog-mode effective=false 且 drained——启动参数已对齐"
    else
      fail "切换要求两色 SOLE_CATALOG_WRITER 都是 false（当前 blue=$sb green=$sg）——先执行 sole-writer $old false 再重试"
    fi
  fi
  # 启动新色前再核对一次接流色的运行值（配置可能在核对后被改）
  [[ $(sole_runtime "$old") == false ]] || fail "接流色 $old 运行值非 false——中止"
  note "sole 门 ok: 两色均 false（含运行值）"
  note "== switch $old→$color 开始 $(date -u '+%F %T') =="

  systemctl start "$UNIT_PREFIX@$color.service"
  if ! wait_ready_port "$port"; then
    systemctl stop "$UNIT_PREFIX@$color.service" 2>/dev/null || true
    note "新色未就绪——流量未动，已停止新色退出"
    exit 1
  fi
  # 新色起来后核对两色运行值——不符立即停新色，流量不动
  local rold rnew; rold=$(sole_runtime "$old"); rnew=$(sole_runtime "$color")
  if [[ $rold != false || $rnew != false ]]; then
    systemctl stop "$UNIT_PREFIX@$color.service" 2>/dev/null || true
    note "!! 运行值核对失败（$old=$rold $color=$rnew）——已停新色，流量未动"
    exit 1
  fi
  note "两色运行值均 false——并行期安全"
  note "$color ready on $port"
  local errs; errs=$(journal_errors_this_boot "$UNIT_PREFIX@$color.service")
  (( errs == 0 )) || note "警告: 新色启动日志有 $errs 条错误关键词——人工核对"

  local db_handoff_snapshot db_handoff_us
  db_handoff_snapshot=$(host_health_db_start_values "$UNIT_PREFIX@$color.service") || true
  caddy_switch_to "$port"
  db_handoff_us=$(host_health_cutover_us) || true
  host_health_track "$color" "$db_handoff_snapshot" "$db_handoff_us"
  note "caddy 已切 $color（两入口同一 upstream；已有 WS 因 stream_close_delay 不受 reload 影响，由 drain 有序迁移）"

  drain_api "$oldport" POST >/dev/null || note "警告: 旧色 drain POST 失败"
  if wait_drained "$oldport"; then
    note "$old drained——可执行 stop-old $old"
  else
    note "警告: $old ${DRAIN_BUDGET_SEC}s 未排空——新色已接流，旧色保留运行；人工判断继续等或 rollback $old"
  fi
  echo "$color" > "$STATE/active-color"
  systemctl enable "$UNIT_PREFIX@$color.service" 2>/dev/null || true
  systemctl is-enabled --quiet "$UNIT_PREFIX@$color.service" 2>/dev/null || note "警告: enable $color 未生效——重启后接流色不自启，人工核对"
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
  if ! wait_drained "$port"; then
    rm -f "$STATE/op-in-progress"   # 没有改动任何东西，不触发中断退回
    fail "$color 未排空——保留运行，不强制停；解决上面列出的项后重试 stop-old，或按清单人工确认"
  fi
  # 等待可长达 ${DRAIN_BUDGET_SEC}s：期间若有人切回，该色已重新接流
  ac=$(active_color) || { rm -f "$STATE/op-in-progress"; fail "停止前无法复核接流色——保留 $color"; }
  [[ $ac != "$color" ]] || { rm -f "$STATE/op-in-progress"; fail "拒绝停止仍接流的 $color"; }
  systemctl stop "$UNIT_PREFIX@$color.service"
  systemctl disable "$UNIT_PREFIX@$color.service" 2>/dev/null || true
  systemctl enable "$UNIT_PREFIX@$ac.service" 2>/dev/null || true
  systemctl is-enabled --quiet "$UNIT_PREFIX@$ac.service" 2>/dev/null || note "警告: enable $ac 未生效——重启后无库自启，人工核对"
  note "$color 已排空停止；enable 已切到 ${ac}（重启后只有接流色自启）"
  # 稳态恢复：切换窗口结束，接流色回到 SOLE=true（生产实测 false 代价大：
  # 空闲 CPU 1.90/0.76 核、kv_scan 3949/823 每秒）。重启约 2s 服务中断。
  if [[ $(sole_state "$ac") == false ]]; then
    # 有接口：运行时转 true（409 内建重试覆盖旧节点心跳消散期，不重启）；
    # 无接口退回重启路径。转 true 失败不致命——运行值停 false 是安全降级，人工补即可。
    if systemctl is-active --quiet "$UNIT_PREFIX@$ac.service" && catalog_mode_has "$(color_port "$ac")"; then
      note "恢复稳态: catalog-mode $ac true（运行时，不重启）"
      if sole_runtime_apply "$ac" true; then
        sole_env_write "$ac" true
        note "catalog-mode $ac=true 生效且启动参数已对齐"
      else
        note "警告: catalog-mode $ac 转 true 未获明确成功——运行值保持 false（安全降级），启动参数未改；人工核对后重试 sole-writer $ac true"
      fi
    else
      note "恢复稳态: sole-writer $ac true（旧镜像无接口——接流色重启约 2s）"
      sole_writer_apply "$ac" true
    fi
  fi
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
  # 与 switch 同一门：回滚会启动另一色形成并行，两色必须都 false。
  # 紧急回滚不留给人记——接流色是 true 时脚本自动转 false（约 2s 重启）。
  sole_consistency_check blue; sole_consistency_check green
  local ac; ac=$(active_color)
  if [[ $ac == blue || $ac == green ]] && [[ $(sole_effective "$ac") == true ]]; then
    if systemctl is-active --quiet "$UNIT_PREFIX@$ac.service" && catalog_mode_has "$(color_port "$ac")"; then
      note "接流色 $ac 运行值为 true——经 catalog-mode 接口转 false 再回滚（不重启）"
      sole_runtime_apply "$ac" false || fail "catalog-mode 转 false 未获明确成功——中止回滚"
      sole_env_write "$ac" false
    else
      note "接流色 $ac 运行值为 true——自动转 false 再回滚（旧镜像无接口，重启约 2s）"
      sole_writer_apply "$ac" false
    fi
  fi
  [[ $(sole_effective "$color") == false ]] || fail "回退目标色 $color 有效值为 true——先 sole-writer $color false"
  systemctl start "$UNIT_PREFIX@$color.service" 2>/dev/null || true
  drain_api "$port" DELETE >/dev/null 2>&1 || true
  wait_ready_port "$port" || fail "回退色未就绪——人工介入"
  local db_handoff_snapshot db_handoff_us
  db_handoff_snapshot=$(host_health_db_start_values "$UNIT_PREFIX@$color.service") || true
  caddy_switch_to "$port"
  db_handoff_us=$(host_health_cutover_us) || true
  echo "$color" > "$STATE/active-color"
  host_health_track "$color" "$db_handoff_snapshot" "$db_handoff_us"
  # 被弃色排空：rollback 的完整语义含旧接流色的 drain——否则 stop-old 会因未排空拒绝，
  # 操作者还得手工补 drain（演练实证卡住点）
  local other; other=$(other_color "$color")
  if systemctl is-active --quiet "$UNIT_PREFIX@$other.service"; then
    drain_api "$(color_port "$other")" POST >/dev/null 2>&1 || note "警告: $other drain POST 失败——stop-old 前人工核对"
    note "$other 已 drain——排空后 stop-old $other"
  fi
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
    blue) [[ $be == yes ]] || note "警告: 接流色 blue 未 enabled——重启后无库自启" ;;
    green) [[ $ge == yes ]] || note "警告: 接流色 green 未 enabled——重启后无库自启" ;;
  esac

  # 守卫与标记是 legacy 不重启的唯一机制（Wants 空赋值不能清依赖，已实证）——两者必须同时在
  if [[ -f $LEGACY_GUARD_DROPIN ]]; then
    note "legacy 守卫 drop-in: 存在"
  else
    note "!! 警告: legacy 守卫 drop-in 缺失（$LEGACY_GUARD_DROPIN）——origin 重启/开机将拉起旧库抢 $STABLE_PORT"
  fi
  if [[ -f $STATE/$ADOPTED_MARKER_NAME ]]; then
    note "adopted 标记: 存在"
  else
    note "!! 警告: adopted 标记缺失（$STATE/$ADOPTED_MARKER_NAME）——守卫形同虚设"
  fi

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

# --require-runtime 全局开关：sole-writer/switch/stop-old/rollback 通用。
# 解析后从参数剥离并导出——launch_detached 重新执行本脚本时经环境继承。
ARGS=()
for a in "$@"; do
  if [[ $a == --require-runtime ]]; then
    export REQUIRE_RUNTIME=1
  else
    ARGS+=("$a")
  fi
done
set -- "${ARGS[@]}"

case "${1:-}" in
  preflight) cmd_preflight ;;
  prepare) shift; cmd_prepare "$@" ;;
  sole-writer) shift; cmd_sole_writer "$@" ;;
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
  *) echo "用法: $0 preflight|prepare <色>|sole-writer <色> <true|false>|adopt <色>|revert-legacy|switch <色>|stop-old <色>|rollback <色>|verify [--require-runtime]" >&2; exit 2 ;;
esac
