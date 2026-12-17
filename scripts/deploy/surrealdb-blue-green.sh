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

drain() {
  local endpoint=$1 method=$2
  http --netrc-file "$netrc" --request "$method" "$endpoint/_internal/drain"
}

active=$(current_color) || fail "Caddy 两个入口的当前颜色无法确认"
case "$operation" in
  switch|rollback)
    if [[ $active == "$color" ]]; then
      wait_ready
      exit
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
    while (( SECONDS < deadline )); do
      if drain "$url" GET | python3 -c '
import json, sys
try:
    status = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
sys.exit(not (isinstance(status, dict) and status.get("draining") is True and
              all(type(status.get(key)) is int and status[key] == 0 for key in ("websockets", "pending_live"))))
' &&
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
    fail "$color 未在期限内排空；保留运行，不强制停止"
    ;;
esac
