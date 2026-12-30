set -eu
set +x
umask 077
export TEST_WORKSPACE=qa-jiji-observe-1230-a TEST_RECIPIENT=qa-jiji-observe-1230-c@qa.maplayer.top RUST_MIN_STACK=33554432
for i in 1 2 3; do
 for url in https://o.maplayer.top/t/ck/.well-known/openid-configuration https://auth.maplayer.top/login/ck;do
  curl -s -o /dev/null --max-time 25 -w 'PUBLIC %{http_code} DNS %{time_namelookup} TCP %{time_connect} TLS %{time_appconnect} FIRST %{time_starttransfer} TOTAL %{time_total}\n' "$url" || true
 done
done
log=$(mktemp)
trap 'rm -f "$log"' EXIT
status=0
./latency-test timings38 --ignored --nocapture >"$log" 2>&1 || status=$?
LC_ALL=C grep -E '^(TIMING [a-zA-Z0-9. =?-]+|test result: .*)$' "$log" || true
exit "$status"
