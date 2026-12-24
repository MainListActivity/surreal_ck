#!/usr/bin/env bash
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 2 ]] || fail "用法: $0 {wait|switch|stop|rollback} {blue|green}"
operation=$1
case "$2" in
  blue)  color=blue; port=18000 ;;
  green) color=green; port=18001 ;;
  *) fail "颜色必须为 blue 或 green" ;;
esac
url="http://127.0.0.1:$port"
unit="surrealdb-bg@$color.service"
hook=${SURREAL_BG_CADDY_HOOK:-/usr/local/sbin/surrealdb-caddy-switch}
ready_seconds=${SURREAL_BG_READY_SECONDS:-60}
drain_seconds=${SURREAL_BG_DRAIN_SECONDS:-120}
[[ $ready_seconds =~ ^[1-9][0-9]{0,3}$ && $drain_seconds =~ ^[1-9][0-9]{0,3}$ ]] ||
  fail "等待时间必须为 1–9999 秒"

http() {
  curl --disable --noproxy '*' --silent --show-error --fail --max-time 3 "$@"
}

wait_ready() {
  local deadline=$((SECONDS + ready_seconds))
  while (( SECONDS < deadline )); do
    if http "$url/ready" >/dev/null 2>&1 && http "$url/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  fail "$color 未就绪；未切换流量"
}

if [[ $operation == wait ]]; then
  wait_ready
  exit
fi
[[ $operation == switch || $operation == stop || $operation == rollback ]] || fail "未知操作: $operation"
[[ $hook == /* && -x $hook ]] || fail "缺少可执行的 Caddy 钩子"
netrc=${SURREAL_BG_NETRC:-/etc/surrealdb/drain.netrc}
[[ -f $netrc && -r $netrc && $(stat -c '%a' "$netrc") == 600 ]] || fail "drain netrc 文件必须可读且模式为 0600"
exec 9>"${SURREAL_BG_LOCK_FILE:-/run/lock/surrealdb-blue-green.lock}"
flock -n 9 || fail "另一个蓝绿操作正在运行"

current_color() {
  local current
  current=$("$hook" current) || return
  [[ $current == blue || $current == green ]] || return 1
  printf '%s\n' "$current"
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

drain() {
  local endpoint=$1 method=$2
  http --netrc-file "$netrc" --request "$method" "$endpoint/_internal/drain"
}

check_cutover_meeting_gate() {
  if [[ ${SURREAL_BG_MEETING_OVERRIDE:-0} == 1 || ${MEETING_OVERRIDE:-0} == 1 ]]; then
    printf '警告: 数据库切换会议门禁已由人工确认越过\n' >&2
    return 0
  fi
  local gate="${SURREAL_BG_MEETING_GATE:-}"
  if [[ -z $gate ]]; then
    local c
    for c in /usr/local/sbin/meeting-deploy-gate.sh "$(dirname "$0")/meeting-deploy-gate.sh"; do
      if [[ -x $c ]]; then
        gate=$c
        break
      fi
    done
  fi
  [[ -n $gate && -r $gate ]] || fail "数据库切换会议门禁不可用（SFU=未知，直连 P2P=未知）；请先核查或设置 SURREAL_BG_MEETING_OVERRIDE=1 人工确认"
  local out sfu_disp="未知" p2p_disp="未知"
  out=$(bash "$gate" 2>/dev/null || printf 'sfu_state=unknown\np2p_state=unknown\ngate_state=unknown\n')
  if ! grep -q '^sfu_state=unknown$' <<<"$out" && [[ "$(grep -cE '^active_rooms=[0-9]+$' <<<"$out" || true)" == 1 ]]; then
    sfu_disp=$(grep -oE '^active_rooms=[0-9]+$' <<<"$out" | cut -d= -f2)
  fi
  if ! grep -q '^p2p_state=unknown$' <<<"$out" && [[ "$(grep -cE '^active_p2p_rooms=[0-9]+$' <<<"$out" || true)" == 1 ]]; then
    p2p_disp=$(grep -oE '^active_p2p_rooms=[0-9]+$' <<<"$out" | cut -d= -f2)
  fi
  if grep -q '^gate_state=unknown$' <<<"$out" || [[ $sfu_disp == "未知" || $p2p_disp == "未知" ]]; then
    fail "数据库切换被会议门禁拦截：当前会议状态未知（SFU=${sfu_disp}，直连 P2P=${p2p_disp}）；请排查或设置 SURREAL_BG_MEETING_OVERRIDE=1 人工确认"
  fi
  if [[ $sfu_disp != 0 || $p2p_disp != 0 ]]; then
    fail "数据库切换被会议门禁拦截：存在进行中会议（SFU=${sfu_disp}，直连 P2P=${p2p_disp}）；请等待散会或设置 SURREAL_BG_MEETING_OVERRIDE=1 人工确认"
  fi
}

active=$(current_color) || fail "Caddy 两个入口的当前颜色无法确认"
case "$operation" in
  switch|rollback)
    if [[ $active == "$color" ]]; then
      wait_ready
      exit
    fi
    if [[ $operation == switch ]]; then
      check_cutover_meeting_gate
    fi
    systemctl start "$unit"
    if [[ $operation == rollback ]]; then
      local_deadline=$((SECONDS + ready_seconds))
      until drain "$url" DELETE >/dev/null 2>&1; do
        (( SECONDS < local_deadline )) || fail "$color 无法取消 drain；未切换流量"
        sleep 1
      done
    fi
    wait_ready
    "$hook" switch "$color" "$url"
    [[ $(current_color) == "$color" ]] || fail "切换未确认；旧色未进入 drain"
    if [[ $active == blue ]]; then old_port=18000; else old_port=18001; fi
    drain "http://127.0.0.1:$old_port" POST >/dev/null ||
      fail "新色已接流，但旧色 drain 失败；勿停止旧色"
    printf '已切换到 %s；%s 已进入 drain，未停止\n' "$color" "$active"
    ;;
  stop)
    [[ $active != "$color" ]] || fail "拒绝停止仍接流的 $color"
    deadline=$((SECONDS + drain_seconds))
    idle_since=-1
    receipt=""
    while (( SECONDS < deadline )); do
      receipt=$(drain "$url" GET) || receipt=""
      if drained_zero <<<"$receipt" &&
        "$hook" drained "$color" "$url"; then
        (( idle_since >= 0 )) || idle_since=$SECONDS
        if (( SECONDS - idle_since >= 8 )); then
          active=$(current_color) || fail "无法复核当前接流颜色"
          [[ $active != "$color" ]] || fail "拒绝停止仍接流的 $color"
          systemctl stop "$unit"
          printf '%s 已排空并停止\n' "$color"
          exit
        fi
      else
        idle_since=-1
      fi
      sleep 1
    done
    fail "$color 未在期限内排空（$(drain_report <<<"$receipt")）；保留运行，不强制停止"
    ;;
esac
