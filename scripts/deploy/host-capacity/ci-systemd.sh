#!/bin/bash
# Only on a GitHub-hosted Linux test VM; never run on the production host.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || { echo 'requires hosted CI'; exit 1; }
src=$(cd "$(dirname "$0")" && pwd)
d=$(sudo mktemp -d /run/sck-capacity-ci.XXXXXXXX)
unit=sck-capacity-fixture-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}
m=$(sudo mktemp -d /var/lib/sck-capacity-mounted.XXXXXXXX)
sample_units=()
cleanup() {
  for u in "${sample_units[@]}"; do
    sudo systemctl stop "$u.service" >/dev/null 2>&1 || true
    sudo systemctl clean --what=state "$u.service" >/dev/null 2>&1 || true
    sudo rm -f -- "/run/systemd/system/$u.service"
  done
  sudo systemctl daemon-reload
  sudo systemctl stop "$unit-store.service" >/dev/null 2>&1 || true
  sudo systemctl clean --what=state "$unit-store.service" >/dev/null 2>&1 || true
  for mp in separate same-device; do
    if mountpoint -q "$m/$mp"; then sudo umount -- "$m/$mp"; fi
  done
  sudo rmdir -- "$m/source" "$m/same-device" "$m/separate" "$m"
  for role in surrealdb tikv origin; do sudo systemctl stop "$unit-$role.service" >/dev/null 2>&1 || true; done
  sudo rm -f -- "$d/sck-host-capacity" "$d/systemd-fixture.py" "$d/mount.env"
  sudo rmdir -- "$d"
}
trap cleanup EXIT
sudo chmod 0755 "$d"
sudo install -m 0755 "$src/sck-host-capacity" "$d/"
sudo install -m 0644 "$src/systemd-fixture.py" "$d/"
systemd-analyze verify "$src/sck-host-capacity.service" "$src/sck-host-capacity.timer"
hard=(-p DynamicUser=yes -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectSystem=strict
      -p ProtectHome=yes -p PrivateTmp=yes -p PrivateDevices=yes -p PrivateNetwork=yes
      -p RestrictAddressFamilies=AF_UNIX -p ProtectControlGroups=yes)
for role in surrealdb tikv origin; do
  sudo systemd-run --quiet --collect --unit="$unit-$role" "${hard[@]}" \
    -p User=sck-cap-test-engine -p Type=exec -p RuntimeMaxSec=60 \
    /usr/bin/python3 -I -B "$d/systemd-fixture.py" payload "$role"
done
sudo systemd-run --quiet --pipe --wait --collect --unit="$unit-reader" "${hard[@]}" \
    -p User=sck-cap-test-reader -p Type=exec -- /usr/bin/python3 -I -B "$d/systemd-fixture.py" "$unit"

# Fresh, private test history on the disposable runner. Manager may prepare/map
# the StateDirectory on each transient unit, but the reporting process is nonroot.
state=sck-capacity-ci-history-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}
persist=(-p User=sck-cap-test-reader -p "StateDirectory=$state" -p StateDirectoryMode=0700)
sudo systemd-run --quiet --pipe --wait --collect "${hard[@]}" "${persist[@]}" \
  /usr/bin/python3 -I -B "$d/systemd-fixture.py" seed "/var/lib/$state"
sudo systemd-run --quiet --pipe --wait --collect "${hard[@]}" "${persist[@]}" \
  -p "ReadOnlyPaths=/var/lib/$state" \
  /usr/bin/python3 -I -B "$d/systemd-fixture.py" report "/var/lib/$state"


# Actively exercise the complete sampler unit, including its StateDirectory:
# the lightweight reader fixture above does not reproduce its /var/lib/private view.
sudo chmod 0755 "$m"
sudo mkdir -- "$m/source" "$m/same-device" "$m/separate"
sudo mount --bind "$m/source" "$m/same-device"
sudo mount -t tmpfs -o size=8M,mode=0755,nodev,nosuid,noexec tmpfs "$m/separate"
sudo systemd-run --quiet --unit="$unit-store" "${hard[@]}" \
    -p User=sck-cap-test-store -p StateDirectory="$unit-store" -p StateDirectoryMode=0700 \
    -p Type=exec -p RuntimeMaxSec=120 /usr/bin/sleep 120
other_private="/var/lib/private/$unit-store"
test "$(sudo findmnt -n --raw -T "$other_private" -o TARGET)" = /
run_mount_sample() {
  local mode=$1 path=$2 expected=$3 u installed
  u="$unit-$mode"
  sample_units+=("$u")
  installed="/run/systemd/system/$u.service"
  printf 'SCK_CAPACITY_DATA_PATH=%s\nSCK_CAPACITY_DATA_MOUNT=%s\n' "$path" "$expected" |
    sudo tee "$d/mount.env" >/dev/null
  sed -e 's/^User=.*/User=sck-cap-test-sampler/' \
      -e "s|^StateDirectory=.*|StateDirectory=$u|" \
      -e "s|^EnvironmentFile=.*|EnvironmentFile=$d/mount.env|" \
      -e "s|/usr/local/sbin/sck-host-capacity sample|$d/sck-host-capacity --state /var/lib/$u sample|" \
      "$src/sck-host-capacity.service" | sudo tee "$installed" >/dev/null
  printf 'ExecStartPost=/usr/bin/python3 -I -B %s/systemd-fixture.py mount-sample %s /var/lib/%s\n' "$d" "$mode" "$u" |
    sudo tee -a "$installed" >/dev/null
  if [[ $mode == no-host ]]; then
    printf 'InaccessiblePaths=/proc/1/mountinfo\n' | sudo tee -a "$installed" >/dev/null
  fi
  sudo systemctl daemon-reload
  if ! sudo systemctl start "$u.service"; then
    sudo journalctl --no-pager -o cat -u "$u.service"
    return 1
  fi
  sudo journalctl --no-pager -o cat -u "$u.service" | grep '^isolation=github-hosted sampler='
}
run_mount_sample private "$other_private" /
run_mount_sample unexpected-bind "$m/same-device" /
run_mount_sample expected-bind "$m/same-device" "$m/same-device"
run_mount_sample separate "$m/separate" "$m/separate"
sudo umount -- "$m/separate"
run_mount_sample detached "$m/separate" "$m/separate"
run_mount_sample no-host "$other_private" /
