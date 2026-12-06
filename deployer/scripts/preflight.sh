#!/usr/bin/env bash
set +x
set -euo pipefail
export LC_ALL=C

reject() {
  printf 'SCK_PREFLIGHT_V1 reject %s\n' "$1"
  exit 0
}

detect_host_platform || reject os
arch=$(host_architecture) || reject arch

kernel="$(uname -r)"
[[ "$kernel" =~ ^([0-9]+)\.([0-9]+)\. ]] || reject kernel
minimum_minor=15
# EL9 使用含发行版回移补丁的 5.14 内核。
if [[ "$host_runtime" == podman ]]; then minimum_minor=14; fi
(( 10#${BASH_REMATCH[1]} > 5 || (10#${BASH_REMATCH[1]} == 5 && 10#${BASH_REMATCH[2]} >= minimum_minor) )) || reject kernel

(( $(nproc) >= 4 )) || reject cpu
memory_kib=$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)
(( memory_kib >= 7 * 1024 * 1024 )) || reject memory
disk_kib=$(df -Pk / | awk 'NR == 2 { print $4 }')
(( disk_kib >= 80 * 1024 * 1024 )) || reject disk
[[ "$(timedatectl show --property=NTPSynchronized --value 2>/dev/null)" == yes ]] || reject clock
if (( EUID != 0 )); then
  sudo -n true >/dev/null 2>&1 || reject sudo
fi

printf 'SCK_PREFLIGHT_V1 %s %s %s\n' "$host_os" "$host_version" "$arch"
