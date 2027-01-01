#!/usr/bin/env bash
# 在 server/ 运行。静默实证独占随机回环端口，在单独进程计时，两个返回码均为门禁条件。
set -euo pipefail
regular=()
silence=()
for file in "$@"; do
  case "$file" in
    src/routes/ai-stream-silence.test.ts) silence+=("$file") ;;
    *) regular+=("$file") ;;
  esac
done
run_suite() {
  bun test --bail=1 "$@" --preload ./test/setup-env.ts
}
(( ${#regular[@]} > 0 )) || exit 2
if (( ${#silence[@]} == 0 )); then
  run_suite "${regular[@]}"
  exit 0
fi
(( ${#silence[@]} == 1 )) || exit 2
log=$(mktemp)
trap 'rm -f "$log"' EXIT
run_suite "${silence[@]}" >"$log" 2>&1 &
pid=$!
result=0
run_suite "${regular[@]}" || result=$?
wait "$pid" || result=$?
cat "$log"
exit "$result"
