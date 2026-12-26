#!/usr/bin/env bash
# 用法：run.sh <起始行> <结束行>；逐个文件单独运行，每个文件一套新的内存库。
set -uo pipefail
root=$PWD; mkdir -p ~/.surrealdb /tmp/binlink; ln -sf "$SURREAL_BINARY" /tmp/binlink/surreal; ln -sf "$RUNNER_TEMP/prod-fork" ~/.surrealdb/surreal
export PATH=/tmp/binlink:$PATH
for v in TESTS CONTROL_PLANE_TESTS QUOTA_LIFECYCLE_TESTS PRODUCT_ENTITLEMENT_TESTS INVITE_STORE_TESTS SYSTEM_SCHEMA_TESTS QUOTA_TESTS ROOT_CONNECTION_TESTS PLATFORM_OPERATOR_LIST_TESTS ENDPOINT_PROBE_TEMPORARY_GRANT_TESTS PRO_TRIAL_TESTS AUTONOMY_TESTS FOLLOW_UP_TESTS PROPOSAL_TESTS OPS_RUN_TESTS ACTIVATION_SUMMARY_TESTS SECRET_STORE_TESTS ROLLOUT_TESTS NAVIGATION_TOOLS_TESTS IMPORT_TESTS JOINT_ACCEPTANCE W5_RECEIPT_PROTOTYPE; do export RUN_LOCAL_SURREALDB_$v=1; done
export RUN_INTERNAL_AI_FORK_TESTS=1 RUN_LOCAL_PLATFORM_CONTENT_TESTS=1 RUN_NATIVE_QUOTA_PLATFORM_CONTENT_TESTS=1 RUN_NATIVE_QUOTA_CROSS_REPO_E2E=1 NATIVE_QUOTA_E2E_REQUIRE_VANILLA=0 RUN_DELIVERY_HOST_INSTALL=1
while read -r f; do
  pkg=${f%%/*}; rel=./${f#*/}; pre=(); [ "$pkg" = server ] && pre=(--preload ./test/setup-env.ts)
  "$SURREAL_BINARY" start --no-banner --log none --allow-all --bind 127.0.0.1:8000 --user root --pass root memory >/dev/null 2>&1 & srv=$!
  for _ in $(seq 1 60); do curl -fs http://127.0.0.1:8000/health >/dev/null && break; sleep 0.5; done
  curl -s -u root:root -H 'Accept: application/json' -d 'DEFINE NAMESPACE IF NOT EXISTS main;' http://127.0.0.1:8000/sql >/dev/null
  url=(); grep -q 'LOCAL_SURREAL_URL ?? "ws' "$f" && url=(env LOCAL_SURREAL_URL=ws://127.0.0.1:8000/rpc)
  FT=(); case "$f" in *internal-ai*) FT=(faketime -f "@2026-11-05 03:00:00");; esac
  s=$(date +%s); (cd "$pkg" && "${url[@]}" ${FT[@]+"${FT[@]}"} timeout 400 bun test "$rel" "${pre[@]}" --timeout 120000) > /tmp/out 2>&1; rc=$?
  echo "RESULT $f rc=$rc $(( $(date +%s)-s ))s pass=$(grep -c '^(pass)' /tmp/out) fail=$(grep -c '^(fail)' /tmp/out) skip=$(grep -c '^(skip)' /tmp/out)"
  if [ $rc != 0 ] || grep -q '^(skip)' /tmp/out; then echo "LOG-BEGIN $f"; tail -c 40000 /tmp/out; echo "LOG-END $f"; fi
  kill $srv 2>/dev/null; wait $srv 2>/dev/null
done < <(sed -n "$1,$2p" "$root/.github/diag/files.txt")
