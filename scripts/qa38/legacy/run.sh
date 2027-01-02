#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
: "${RUNNER_TEMP:?}"
mkdir evidence "$RUNNER_TEMP/group38"
modes=(legacy legacygroup)
if [[ ${PRIVATE_ONLY:-false} == true ]]; then modes=(legacy); fi
for MODE in "${modes[@]}"; do
  export MODE
  roles=(a b c)
  if [[ $MODE == legacy ]]; then roles=(a b); fi
  pids=()
  n=91
  for role in "${roles[@]}"; do
    export JIJI_FIXTURE_FILE="$RUNNER_TEMP/fixtures/$role"
    [[ $(stat -c %a "$JIJI_FIXTURE_FILE") == 600 ]]
    timeout 24m xvfb-run -n "$n" -s '-screen 0 1680x1640x24' dbus-run-session -- bash linux.sh "$role" &
    pids+=($!)
    n=$((n+1))
  done
  for pid in "${pids[@]}"; do wait "$pid" || phase_failed=1; done
  if [[ ${phase_failed:-0} == 1 ]]; then failed=1; phase_failed=0; continue; fi
  echo "PASS official client $MODE"
done
exit "${failed:-0}"
