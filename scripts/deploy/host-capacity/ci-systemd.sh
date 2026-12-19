#!/bin/bash
# Only on a GitHub-hosted Linux test VM; never run on the production host.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || { echo 'requires hosted CI'; exit 1; }
src=$(cd "$(dirname "$0")" && pwd)
d=$(sudo mktemp -d /run/sck-capacity-ci.XXXXXXXX)
unit=sck-capacity-fixture-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}
cleanup() {
  sudo systemctl stop "$unit.service" >/dev/null 2>&1 || true
  sudo rm -f -- "$d/sck-host-capacity" "$d/systemd-fixture.py"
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
sudo systemd-run --quiet --collect --unit="$unit" "${hard[@]}" \
    -p User=sck-cap-test-engine -p Type=exec -p RuntimeMaxSec=60 /usr/bin/python3 -I -B "$d/systemd-fixture.py" payload
sudo systemd-run --quiet --pipe --wait --collect --unit="$unit-reader" "${hard[@]}" \
    -p User=sck-cap-test-reader -p Type=exec -- /usr/bin/python3 -I -B "$d/systemd-fixture.py" "$unit.service"
