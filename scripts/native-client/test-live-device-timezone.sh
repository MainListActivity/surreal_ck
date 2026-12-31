#!/usr/bin/env bash
# Test the actual timezone of a disposable Linux CI runner, never the user's
# computer. Do not substitute a mock offset. Restore the original OS setting.
set -euo pipefail
root=$1; mkdir -p "$root"
original=$(timedatectl show --property=Timezone --value)
[[ -n "$original" ]] || { echo 'Actual runner OS timezone is unavailable' >&2; exit 1; }
pid=''
restore() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  sudo timedatectl set-timezone "$original"
  [[ "$(timedatectl show --property=Timezone --value)" == "$original" ]]
}
trap restore EXIT
zone() {
  sudo timedatectl set-timezone "$1"
  [[ "$(timedatectl show --property=Timezone --value)" == "$1" ]]
  printf 'Actual runner OS timezone: %s; same instant local: ' "$1"
  env -u TZ date -d '2026-12-31 08:58:00Z' '+%Y-%m-%d %H:%M %z'
}
zone America/Phoenix
env -u TZ JIJI_LIVE_TIMEZONE_FIXTURE="$root" cargo test --locked --offline --manifest-path native-client/Cargo.toml --target x86_64-unknown-linux-gnu --features desktop,experimental-enterprise-media,experimental-enterprise-files --lib live_mounted_time_labels_follow_device_timezone_without_new_reads -- --ignored --nocapture > "$root/live-timezone.log" 2>&1 &
pid=$!
for step in 'shanghai Asia/Shanghai' 'phoenix America/Phoenix' 'new-york America/New_York'; do
  read -r stage target <<< "$step"
  for _ in $(seq 1 300); do
    if [[ -f "$root/ready-$stage" ]]; then break; fi
    kill -0 "$pid" 2>/dev/null || { cat "$root/live-timezone.log" >&2; exit 1; }
    sleep .2
  done
  [[ -f "$root/ready-$stage" ]] || { cat "$root/live-timezone.log" >&2; exit 1; }
  zone "$target"
  touch "$root/changed-$stage"
done
wait "$pid" || { cat "$root/live-timezone.log" >&2; exit 1; }
pid=''
cat "$root/live-timezone.log"
grep -Fq 'local-time-fixture:live-change:phoenix-shanghai-phoenix-new-york:unchanged-instant:1798707480:history1:side1:main1:unexpected0' "$root/live-timezone.log"
