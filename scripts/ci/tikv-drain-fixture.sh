#!/usr/bin/env bash
# 单节点 PD+TiKV+生产版 fork 的 CI 夹具：在 drain 与生产一致的配置下执行给定命令。
#
#   scripts/ci/tikv-drain-fixture.sh -- <command...>
#
# drain 取值直接读生产渲染器默认（render-surrealdb-dropin.py 的
# DEFAULT_WRITE_FENCE_DRAIN）——CI 与生产的排水开关在结构上同源，不会两处漂移。
# fork 二进制必须来自生产镜像（receipt digest），因为 drain 强制只在 .4+ 且
# 非共享锁引擎（TiKV）生效；rocksdb/memory 上该开关被 fork 有意豁免。
set -euo pipefail

[ "${1:-}" = "--" ] || { echo "usage: tikv-drain-fixture.sh -- <command...>" >&2; exit 2; }
shift

PD_BINARY="${PD_BINARY:?need PD_BINARY}"
TIKV_BINARY="${TIKV_BINARY:?need TIKV_BINARY}"
FORK_BINARY="${FORK_BINARY:?need FORK_BINARY}"
SQL_PORT="${SQL_PORT:-18099}"

root="$(mktemp -d)"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
drain="$(REPO_ROOT="$repo_root" python3 - <<'PY'
import os, re
src = open(os.path.join(os.environ["REPO_ROOT"], "scripts/deploy/render-surrealdb-dropin.py")).read()
m = re.search(r'^DEFAULT_WRITE_FENCE_DRAIN = "(true|false)"', src, re.M)
assert m, "DEFAULT_WRITE_FENCE_DRAIN not found in render-surrealdb-dropin.py"
print(m.group(1))
PY
)"
echo "write-fence-drain=$drain（与生产渲染默认同源）"

pd_pid="" ; tikv_pid="" ; fork_pid=""
cleanup() {
  kill $fork_pid $tikv_pid $pd_pid 2>/dev/null || true
  rm -rf "$root"
}
trap cleanup EXIT

"$PD_BINARY" --name=pd1 --data-dir="$root/pd" \
  --client-urls="http://127.0.0.1:2379" \
  --peer-urls="http://127.0.0.1:2380" \
  --initial-cluster="pd1=http://127.0.0.1:2380" >"$root/pd.log" 2>&1 &
pd_pid=$!

# 低配版 tikv 配置：压低 rocksdb/raft 内存与打开文件数，使 CI runner 的
# fd 硬上限（65536）无需提权即可运行（与 fork 仓库 disposable TiKV 同源）。
cat > "$root/tikv.toml" <<'TOML'
memory-usage-limit = "768MB"
[storage]
scheduler-concurrency = 1024
scheduler-worker-pool-size = 2
txn-status-cache-capacity = 10000
api-version = 1
[rocksdb]
max-open-files = 1024
[raftdb]
max-open-files = 1024
[rocksdb.defaultcf]
block-cache-size = "64MB"
[rocksdb.writecf]
block-cache-size = "64MB"
[rocksdb.lockcf]
block-cache-size = "32MB"
[raftstore]
store-pool-size = 1
apply-pool-size = 1
[readpool.unified]
min-thread-count = 1
max-thread-count = 2
[raft-engine]
memory-limit = "64MB"
[server]
grpc-concurrency = 2
end-point-memory-quota = "64MB"
[memory]
enable-heap-profiling = false
enable-thread-exclusive-arena = false
TOML

"$TIKV_BINARY" --pd-endpoints="127.0.0.1:2379" \
  --addr="127.0.0.1:20160" --advertise-addr="127.0.0.1:20160" \
  --data-dir="$root/tikv" --config="$root/tikv.toml" >"$root/tikv.log" 2>&1 &
tikv_pid=$!

store_up=false
for _ in $(seq 1 60); do
  if curl -fsS --max-time 2 "http://127.0.0.1:2379/pd/api/v1/stores" 2>/dev/null | grep -q '"count":1\|"count": 1'; then
    store_up=true
    break
  fi
  sleep 1
done
if [ "$store_up" != true ]; then
  echo "tikv store 未在期限内注册 PD" >&2
  tail -20 "$root/pd.log" "$root/tikv.log" >&2 || true
  exit 1
fi

scheme=http
curl_tls=()
fork_tls=()
if [ "${WSS_EXPIRY_TLS:-0}" = 1 ]; then
  # 测试 CA 只活在本夹具，保持 TLS 验证，不使用 -k。
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
    -addext subjectAltName=IP:127.0.0.1 -keyout "$root/key" -out "$root/cert" >/dev/null 2>&1
  scheme=https
  curl_tls=(--cacert "$root/cert")
  fork_tls=(--web-crt "$root/cert" --web-key "$root/key")
  export NODE_EXTRA_CA_CERTS="$root/cert"
fi
SURREAL_QUOTA_WRITE_FENCE_DRAIN="$drain" "$FORK_BINARY" start --no-banner --log none "${fork_tls[@]}" \
  --user root --pass root --bind "127.0.0.1:${SQL_PORT}" --allow-all \
  "tikv://127.0.0.1:2379" >"$root/fork.log" 2>&1 &
fork_pid=$!

ready=false
for _ in $(seq 1 60); do
  if curl -fsS "${curl_tls[@]}" --max-time 2 "$scheme://127.0.0.1:${SQL_PORT}/health" >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "fork on TiKV did not become ready" >&2
  tail -20 "$root/fork.log" >&2 || true
  exit 1
fi
echo "tikv-drain-fixture ready"

set +e
SURREAL_PROVISIONING_TIKV_HTTP="$scheme://127.0.0.1:${SQL_PORT}" \
SURREAL_TEST_KIT_TIKV_HTTP="$scheme://127.0.0.1:${SQL_PORT}" \
  "$@"
status=$?
if [ "$status" != 0 ]; then
  echo "--- fork.log tail ---" >&2
  tail -30 "$root/fork.log" >&2 || true
fi
exit "$status"
