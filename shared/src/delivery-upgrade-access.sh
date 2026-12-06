# 浏览器下载时在前面拼接 delivery-ssh-key.sh。
set +x
set -euo pipefail
umask 077
export LC_ALL=C

action="${1:-}"
shift
[[ "$EUID" == 0 && $# == 6 ]]
id="$1" start="$2" end="$3" source_cidr="$4" account="$5" blob="$6"
[[ "$id" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ && "$start" =~ ^[0-9]{9,11}$ && "$end" =~ ^[0-9]{9,11}$ ]]
[[ "$source_cidr" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/32$ && "$account" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$blob" =~ ^[A-Za-z0-9+/]{68}$ ]]
state=/var/lib/surreal-ck-byoc
dir="$state/access/$id"
[[ -f "$state/installed" && ! -L "$state" ]]
unit=sck-upgrade-access-$id
runtime=docker
if [[ -f "$state/container-runtime" ]]; then runtime=$(cat "$state/container-runtime"); fi
[[ "$runtime" == docker || "$runtime" == podman ]]
schedule=$(date -u -d "@$end" '+%Y-%m-%d %H:%M:%S UTC')
from=$(date -u -d "@$start" +%Y-%m-%dT%H:%M:%S)
to=$(date -u -d "@$((end - 1))" +%Y-%m-%dT%H:%M:%S)
rule=(-s "$source_cidr" -p tcp --dport 22 -m time --datestart "$from" --datestop "$to" -m comment --comment "$unit" -j ACCEPT)
firewall() { iptables -w 5 "$@" INPUT "${rule[@]}"; }
deny=(-s "$source_cidr" -p tcp --dport 22 --syn -m comment --comment sck-maintenance-22-closed -j DROP)
closed_to_source() { iptables -w 5 "$@" INPUT "${deny[@]}"; }

firewalld_rules() {
  local action="$1" scope scope_zones zone timeout code owner
  local -a scopes=(runtime) args zones
  local match="source address=\"$source_cidr\" port port=\"22\" protocol=\"tcp\""
  local allow="rule family=\"ipv4\" priority=\"-32768\" $match accept"
  local block="rule family=\"ipv4\" priority=\"-32767\" $match drop"
  owner="$state/access/firewalld-${source_cidr%/32}"
  # 同一出口的预约共用地址规则，通过锁与所有者文件避免互相撤权。
  (
    exec 7>"$owner.lock"
    flock -x -w 10 7 || return 1
    firewall-cmd --state >/dev/null || return 1
    if [[ -f "$owner" && "$(cat "$owner")" != "$id" ]]; then return 1; fi
    if [[ "$action" != open ]]; then scopes+=(permanent); fi
    for scope in "${scopes[@]}"; do
      args=()
      if [[ "$scope" == permanent ]]; then args+=(--permanent); fi
      scope_zones=$(firewall-cmd "${args[@]}" --get-zones) || return 1
      read -ra zones <<< "$scope_zones"
      (( ${#zones[@]} > 0 )) || return 1
      for zone in "${zones[@]}"; do
        [[ "$zone" =~ ^[a-zA-Z0-9_-]+$ ]] || return 1
        local -a target=("${args[@]}" --zone="$zone")
        if ! firewall-cmd "${target[@]}" --query-rich-rule="$block" >/dev/null; then
          firewall-cmd "${target[@]}" --add-rich-rule="$block" >/dev/null || return 1
          firewall-cmd "${target[@]}" --query-rich-rule="$block" >/dev/null || return 1
        fi
        if [[ "$scope" == permanent ]]; then continue; fi
        if [[ "$action" == open ]]; then
          timeout=$((end - $(date +%s)))
          (( timeout > 0 )) || return 1
          printf '%s\n' "$id" > "$owner" || return 1
          firewall-cmd "${target[@]}" --query-rich-rule="$allow" >/dev/null ||
            firewall-cmd "${target[@]}" --add-rich-rule="$allow" --timeout="${timeout}s" >/dev/null || return 1
          firewall-cmd "${target[@]}" --query-rich-rule="$allow" >/dev/null || return 1
        elif [[ "$action" == close || ! -f "$owner" ]]; then
          if firewall-cmd "${target[@]}" --query-rich-rule="$allow" >/dev/null; then
            firewall-cmd "${target[@]}" --remove-rich-rule="$allow" >/dev/null || return 1
          fi
          code=0
          firewall-cmd "${target[@]}" --query-rich-rule="$allow" >/dev/null || code=$?
          [[ "$code" == 1 ]] || return 1
        fi
      done
    done
    if [[ "$action" == close ]]; then rm -f -- "$owner"; fi
  )
}

iptables_close() {
  local blocked=false rc=0
  if closed_to_source -C || closed_to_source -I; then
    if closed_to_source -C; then blocked=true; fi
  fi
  # iptables -C 返回 1 表示精确规则不存在。
  if firewall -C; then firewall -D || rc=$?; fi
  if (( rc == 0 )) && iptables -w 5 -S INPUT >/dev/null; then
    firewall -C || rc=$?
    (( rc == 1 )) && [[ "$blocked" == true ]]
  else
    return 1
  fi
}
key_command() {
  # 在实际 SSH 账号下操作其 authorized_keys，root 不跟随该账号可控的链接。
  runuser -u "$account" -- bash --noprofile --norc -c "$1" sck-key "${@:2}"
}
expected="$start $end $source_cidr $account $blob"
close_access() {
  local key=false port=false
  if key_command "set -euo pipefail; $(declare -f revoke_order_key); revoke_order_key \"\$1\"" "$blob" >/dev/null; then
    key=true
  fi
  # 拒绝该出口的新连接，避免删除临时放行后落到客户已有的通用放行规则。
  # 保留正在返回收尾回执的连接，以及客户其他来源的运维通道。
  if [[ "$runtime" == podman ]]; then
    if firewalld_rules close; then port=true; fi
  elif iptables_close; then
    port=true
  fi
  printf 'SCK_UPGRADE_ACCESS_V1 %s %s\n' "$key" "$port"
  [[ "$key" == true && "$port" == true ]]
}

if [[ "$action" == close || "$action" == close-report ]]; then
  [[ -d "$dir" && "$(cat "$dir/grant")" == "$expected" ]]
  exec 8>"$dir/lock"
  flock -x -w 10 8
  if close_access; then
    touch "$dir/closed"
    systemctl disable --now "$unit.timer" >/dev/null 2>&1 || true
    if [[ "$runtime" == podman ]]; then systemctl disable --now "$unit-open.timer" >/dev/null 2>&1 || true; fi
  else
    [[ "$action" == close-report ]]
  fi
  exit 0
fi

if [[ "$action" == open ]]; then
  [[ "$runtime" == podman && -d "$dir" && "$(cat "$dir/grant")" == "$expected" ]]
  exec 8>"$dir/lock"
  flock -x -w 10 8
  now=$(date +%s)
  if [[ ! -e "$dir/closed" ]] && (( start <= now && now < end )); then
    trap 'close_access >/dev/null || true' ERR
    firewalld_rules open
    trap - ERR
  fi
  exit 0
fi

[[ "$action" == grant && "$start" -lt "$end" && $(date +%s) -lt "$end" ]]
getent passwd "$account" >/dev/null
install -d -m 0700 "$dir"
exec 8>"$dir/lock"
flock -x -w 10 8
[[ ! -e "$dir/closed" ]]
if [[ -e "$dir/grant" ]]; then
  [[ "$(cat "$dir/grant")" == "$expected" ]]
else
  printf '%s\n' "$expected" > "$dir/grant"
fi
install -m 0700 "$0" "$dir/maintenance-access.sh"
write_timer() {
  local name="$1" verb="$2" at="$3"
  cat > "/etc/systemd/system/$name.service" <<UNIT
[Unit]
Description=Surreal CK maintenance SSH access ($verb)
After=network.target firewalld.service

[Service]
Type=oneshot
ExecStart=/usr/bin/bash $dir/maintenance-access.sh $verb $id $expected
Restart=on-failure
RestartSec=30s
UNIT
  cat > "/etc/systemd/system/$name.timer" <<UNIT
[Unit]
Description=Schedule Surreal CK maintenance SSH access ($verb)

[Timer]
OnCalendar=$at
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
UNIT
}
write_timer "$unit" close "$schedule"
if [[ "$runtime" == podman ]]; then
  write_timer "$unit-open" open "$(date -u -d "@$start" '+%Y-%m-%d %H:%M:%S UTC')"
fi
systemctl daemon-reload
systemctl enable --now "$unit.timer" >/dev/null
# 先启用清理定时器，再开放访问。失败时立即尝试清理两项。
trap 'close_access >/dev/null || true' ERR
[[ $(date +%s) -lt "$end" ]]
# firewalld 的放行到开始时间才生效，先阻断已有的通用 SSH 放行，再写入本预约公钥。
if [[ "$runtime" == podman ]]; then firewalld_rules prepare; fi
expiry=$(date -u -d "@$end" +%Y%m%d%H%M%SZ)
entry="restrict,from=\"$source_cidr\",expiry-time=\"$expiry\" ssh-ed25519 $blob maplayer-upgrade:$id"
key_command '
  set -euo pipefail
  umask 077
  dir="$HOME/.ssh"
  install -d -m 0700 "$dir"
  [[ ! -L "$dir" && -O "$dir" ]]
  exec 9<"$dir"
  flock -x -w 10 9
  keys="$dir/authorized_keys"
  [[ ! -L "$keys" ]]
  if [[ -e "$keys" ]]; then [[ -f "$keys" && -O "$keys" ]]; fi
  if ! grep -Fxq -- "$1" "$keys" 2>/dev/null; then printf "\n%s\n" "$1" >> "$keys"; fi
' "$entry"
if [[ "$runtime" == podman ]]; then
  if (( $(date +%s) >= start )); then
    firewalld_rules open
  else
    systemctl enable --now "$unit-open.timer" >/dev/null
  fi
else
  closed_to_source -C || closed_to_source -I
  firewall -C || firewall -I
fi
[[ $(date +%s) -lt "$end" ]]
trap - ERR
printf '升级临时 SSH 授权已安装，截止时间 %s。\n' "$schedule"
