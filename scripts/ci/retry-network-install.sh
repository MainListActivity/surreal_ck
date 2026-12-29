#!/usr/bin/env bash
# Retry only idempotent dependency acquisition. Never wrap tests, publishing, or
# the checksum/activation of an unverified artifact. GNU timeout owns the child group.
set -euo pipefail
if (( $# < 5 )); then
  echo 'usage: retry-network-install.sh LABEL ATTEMPTS SECONDS -- COMMAND [ARG...]' >&2
  exit 2
fi
label=$1 attempts=$2 seconds=$3
shift 3
if [[ ! $label =~ ^[a-zA-Z0-9-]+$ || ! $attempts =~ ^[1-3]$ || ! $seconds =~ ^[1-9][0-9]{0,2}$ || $1 != -- ]]; then
  echo 'invalid bounded dependency install parameters' >&2
  exit 2
fi
shift
for ((attempt=1; attempt<=attempts; attempt++)); do
  start=$SECONDS
  status=0
  timeout --kill-after=5s "${seconds}s" "$@" || status=$?
  # Do not print command arguments: dependency tools may have private configuration.
  printf 'dependency-install %s attempt=%s/%s elapsed=%ss status=%s\n' "$label" "$attempt" "$attempts" "$((SECONDS-start))" "$status" >&2
  if (( status == 0 )); then exit 0; fi
  if (( status == 125 || status == 126 || status == 127 || attempt == attempts )); then exit "$status"; fi
  sleep 2
done
