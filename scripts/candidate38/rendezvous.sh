#!/bin/bash
# The client and browser never inherit the Actions token.
set -euo pipefail
phase=$1
shift
for action in "$@"; do
  name=${action#*:}
  case "$action" in
    local:*)
      for i in {1..240}; do
        if [[ -f sync-$phase-$name || -f sync-$phase-done ]]; then break; fi
        if [[ -s "$RUNNER_TEMP/state" ]]; then exit 1; fi
        sleep 2
      done
      [[ -f sync-$phase-$name || -f sync-$phase-done ]]
      ;;
    remote:*)
      other=macos_linux
      if [[ $GITHUB_JOB == macos_linux ]]; then other=macos_macos; fi
      found=no
      for i in {1..90}; do
        if gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs" --jq ".jobs[] |select(.name==\"$other\")|.steps[]|select(.name==\"$phase-$name\" and .conclusion==\"success\")|.name" | grep -qx "$phase-$name"; then
          found=yes
          break
        fi
        sleep 5
      done
      [[ $found == yes ]]
      touch "sync-$phase-peer-$name"
      ;;
    release) touch "sync-$phase-peer-release";;
  esac
done
