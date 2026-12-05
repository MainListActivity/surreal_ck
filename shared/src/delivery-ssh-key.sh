#!/usr/bin/env bash
# 在独立子 shell 中运行，避免改变调用方的锁和清理 trap。
revoke_order_key() (
  set +x
  set -euo pipefail
  umask 077
  export LC_ALL=C
blob="$1"
[[ "$blob" =~ ^[A-Za-z0-9+/]{68}$ ]]
receipt_order="${2:-}"
[[ -z "$receipt_order" || "$receipt_order" =~ ^txn_[a-z0-9]{26}$ ]]
ssh_dir="$HOME/.ssh"
keys="$ssh_dir/authorized_keys"
if [[ ! -e "$keys" && ! -L "$keys" && ! -L "$ssh_dir" ]]; then
  printf 'SCK_ORDER_KEY_REVOKED_V1\n'
  exit 0
fi
[[ -d "$ssh_dir" && ! -L "$ssh_dir" && -O "$ssh_dir" ]]
exec 9<"$ssh_dir"
flock -x -w 10 9
[[ -f "$keys" && ! -L "$keys" && -O "$keys" ]]

before=$(mktemp "$ssh_dir/.sck-key-before.XXXXXX")
after=""
trap 'rm -- "$before"; if [[ -n "$after" ]]; then rm -- "$after"; fi' EXIT
after=$(mktemp "$ssh_dir/.sck-key-after.XXXXXX")
cp -- "$keys" "$before"

awk -v blob="$blob" '
  function key_blob(line) {
    sub(/^[[:space:]]+/, "", line)
    if (line ~ /^#/) return ""
    if (!match(line, /^ssh-ed25519[[:space:]]+/) &&
        !match(line, /^([^[:space:]"]|"([^"\\]|\\.)*")+[[:space:]]+ssh-ed25519[[:space:]]+/)) return ""
    line = substr(line, RLENGTH + 1)
    sub(/[[:space:]].*$/, "", line)
    return line
  }
  key_blob($0) == blob { next }
  { print }
' "$before" > "$after"

cmp -s -- "$keys" "$before"
mv -fT -- "$after" "$keys"
after=""
if [[ -n "$receipt_order" ]]; then
  printf 'MAPLAYER_KEY_REVOKED %s %s\n' "$receipt_order" "$blob" | sudo -n tee /dev/console >/dev/null
fi
printf 'SCK_ORDER_KEY_REVOKED_V1\n'
)
