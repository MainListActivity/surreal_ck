#!/usr/bin/env bash
set +x
set -euo pipefail
export LC_ALL=C

reject() {
  printf 'SCK_PREFLIGHT_V1 reject %s\n' "$1"
  exit 0
}

[[ -r /etc/os-release ]] || reject os
source /etc/os-release
case "${ID:-}:${VERSION_ID:-}" in
  ubuntu:22.04|ubuntu:24.04|debian:12) ;;
  *) reject os ;;
esac

case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) reject arch ;;
esac

kernel="$(uname -r)"
[[ "$kernel" =~ ^([0-9]+)\.([0-9]+)\. ]] || reject kernel
(( 10#${BASH_REMATCH[1]} > 5 || (10#${BASH_REMATCH[1]} == 5 && 10#${BASH_REMATCH[2]} >= 15) )) || reject kernel

(( $(nproc) >= 4 )) || reject cpu
memory_kib=$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)
(( memory_kib >= 7 * 1024 * 1024 )) || reject memory
disk_kib=$(df -Pk / | awk 'NR == 2 { print $4 }')
(( disk_kib >= 80 * 1024 * 1024 )) || reject disk
[[ "$(timedatectl show --property=NTPSynchronized --value 2>/dev/null)" == yes ]] || reject clock
if (( EUID != 0 )); then
  sudo -n true >/dev/null 2>&1 || reject sudo
fi

printf 'SCK_PREFLIGHT_V1 %s %s %s\n' "$ID" "$VERSION_ID" "$arch"
