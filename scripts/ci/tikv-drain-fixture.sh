#!/usr/bin/env bash
# 单节点 PD+TiKV+生产版 fork 的 CI 夹具：在 drain 与生产一致的配置下执行给定命令。
#
#   scripts/ci/tikv-drain-fixture.sh -- <command...>
#
# drain 取值直接读生产渲染器默认（render-surrealdb-dropin.py 的
# DEFAULT_WRITE_FENCE_DRAIN）——CI 与生产的排水开关在结构上同源，不会两处漂移。
# fork 二进制必须来自生产镜像（receipt digest），因为 drain 强制只在 .4+ 且
# 非共享锁引擎（TiKV）生效；rocksdb/memory 上该开关被 fork 有意豁免。
# DENY_GUESTS_COLDSTART=1 时额外改用 render-surrealdb-dropin.py 的生产完整能力串
#（含 --deny-guests），用于 origin 冷启动门禁。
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

pd_pid="" ; tikv_pid="" ; fork_supervisor=""
cleanup() {
  local status=$?
  trap - EXIT
  set +e
  # 监护进程自己向 fork 发信号并读取内核退出状态。先等 TERM 投递尝试，
  # 再通知 TiKV/PD，保持原夹具先通知 fork 的顺序；不等待 fork 完全退出。
  if [ -n "$fork_supervisor" ]; then
    kill -TERM "$fork_supervisor" 2>/dev/null || true
    for _ in $(seq 1 10); do
      [ ! -e "$root/fork-term.ack" ] || break
      kill -0 "$fork_supervisor" 2>/dev/null || break
      sleep 0.05
    done
  fi
  # PD/TiKV 的 SIGTERM 是异步的；不等待就让下一段夹具在同一 runner 上
  # 立即启动时撞上固定 2379/2380/20160 端口。先等优雅退出，超时才 SIGKILL。
  kill $tikv_pid $pd_pid 2>/dev/null || true
  if [ -n "$fork_supervisor" ]; then
    wait "$fork_supervisor" 2>/dev/null || true
  fi
  for pid in $tikv_pid $pd_pid; do
    [ -n "$pid" ] || continue
    for _ in $(seq 1 100); do
      kill -0 "$pid" 2>/dev/null || break
      state="$(ps -o stat= -p "$pid" 2>/dev/null || true)"
      case "$state" in Z*) break ;; esac
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    wait "$pid" 2>/dev/null || true
  done
  if [ "${TIKV_FIXTURE_KEEP:-0}" = 1 ]; then
    echo "tikv fixture kept at $root" >&2
  else
    rm -rf "$root"
  fi
  exit "$status"
}
trap cleanup EXIT

# 单节点 PD 在 schema 冷启动批量 DDL 下可能让 etcd keepalive 排队数秒；
# 默认 3s lease 会让 PD 自己退位并切断 TSO。CI 夹具放大 lease，只降低环境噪声，
# 不改变被测 fork 的读写/配额语义。
cat > "$root/pd.toml" <<'TOML'
lease = 10
TOML
"$PD_BINARY" --name=pd1 --data-dir="$root/pd" --config="$root/pd.toml" \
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
store-pool-size = 2
apply-pool-size = 2
raft-election-timeout-ticks = 30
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

# store 注册只是第一步：state 必须 Up（count==1 时 store 可能还在 Tombstone/Offline 过渡），
# 且初始 region 必须选出 leader——否则 fork 的首批写事务撞上 not_leader / region_not_found。
store_up=false
for _ in $(seq 1 120); do
  stores_json="$(curl -fsS --max-time 2 "http://127.0.0.1:2379/pd/api/v1/stores" 2>/dev/null || true)"
  if printf '%s' "$stores_json" | grep -q '"count":1\|"count": 1' \
     && printf '%s' "$stores_json" | grep -q '"state_name":"Up"\|"state_name": "Up"'; then
    store_up=true
    break
  fi
  sleep 1
done
if [ "$store_up" != true ]; then
  echo "tikv store 未在期限内注册 PD 或未进入 Up" >&2
  tail -n 20 "$root/pd.log" >&2 || true
  tail -n 20 "$root/tikv.log" >&2 || true
  exit 1
fi

leader_ready=false
for _ in $(seq 1 60); do
  # region 全部有 leader 才算就绪（冷启动只有初始 region；schema DDL 分裂出的新 region
  # 由 raft 秒级选举，本探针只保证启动时刻的初始 region 可写）。
  if curl -fsS --max-time 2 "http://127.0.0.1:2379/pd/api/v1/regions" 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(1)
regions = data.get("regions") or []
ready = bool(regions) and all((r.get("leader") or {}).get("id") for r in regions)
sys.exit(0 if ready else 1)
'; then
    leader_ready=true
    break
  fi
  sleep 1
done
if [ "$leader_ready" != true ]; then
  echo "tikv 初始 region 未在期限内选出 leader" >&2
  tail -n 20 "$root/pd.log" >&2 || true
  tail -n 20 "$root/tikv.log" >&2 || true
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
fork_capability_args=(--allow-all)
if [ "${DENY_GUESTS_COLDSTART:-0}" = 1 ]; then
  # 与生产 drop-in 渲染器同一常量来源，避免 CI 门禁和能力串漂移。
  capabilities="$(REPO_ROOT="$repo_root" python3 - <<'PYCAP'
import os, runpy
module = runpy.run_path(os.path.join(os.environ["REPO_ROOT"], "scripts/deploy/render-surrealdb-dropin.py"))
print(module["CAPABILITY_OPTIONS"])
PYCAP
)"
  # shellcheck disable=SC2206 # 渲染器常量是受控 CLI flag 列表，必须按空白拆成 argv。
  fork_capability_args=(--no-defaults $capabilities)
  echo "fork capabilities: $capabilities"
fi

SURREAL_QUOTA_WRITE_FENCE_DRAIN="$drain" python3 -B "$repo_root/scripts/ci/fork-exit-evidence.py" \
  --term-ack "$root/fork-term.ack" -- "$FORK_BINARY" start --no-banner --log none "${fork_tls[@]}" \
  --user root --pass root --bind "127.0.0.1:${SQL_PORT}" "${fork_capability_args[@]}" \
  "tikv://127.0.0.1:2379" &
fork_supervisor=$!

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
  exit 1
fi

# 端到端写探针：health 只证明 HTTP 起来，不证明 TSO 可分配、region leader 可写。
# 在启动阶段以有限重试做一笔真实写事务——这吸收的是单节点 raft 冷启动的选举抖动；
# 测试本体不加任何重试，避免掩盖产品问题。
write_probe_ok=false
for attempt in $(seq 1 15); do
  # /sql 对语句级错误仍回 HTTP 200，curl -f 拦不住；必须逐条检查 status == OK。
  # 4.x fork 不自动建 ns/db，探针自建并在结束时删除。
  probe_out="$(curl -fsS "${curl_tls[@]}" --max-time 5 -X POST \
    -u root:root -H "accept: application/json" -H "content-type: text/plain" \
    --data "DEFINE NAMESPACE IF NOT EXISTS fixture; USE NS fixture; DEFINE DATABASE IF NOT EXISTS probe; USE DB probe; BEGIN TRANSACTION; CREATE probe_boot:write CONTENT { at: time::now() }; COMMIT TRANSACTION; REMOVE NAMESPACE fixture;" \
    "$scheme://127.0.0.1:${SQL_PORT}/sql" 2>&1)" \
    && printf '%s' "$probe_out" | python3 -c '
import json, sys
try:
    body = json.load(sys.stdin)
except Exception:
    sys.exit(1)
sys.exit(0 if isinstance(body, list) and body and all(i.get("status") == "OK" for i in body) else 1)
' && {
    write_probe_ok=true
    break
  }
  echo "写探针第 $attempt 次未过（TSO/region 冷启动中）" >&2
  sleep 2
done
if [ "$write_probe_ok" != true ]; then
  echo "fork on TiKV 写探针在有限重试后仍失败" >&2
  exit 1
fi
echo "tikv-drain-fixture ready（store Up + region leader + 写探针通过）"

set +e
SURREAL_PROVISIONING_TIKV_HTTP="$scheme://127.0.0.1:${SQL_PORT}" \
SURREAL_TEST_KIT_TIKV_HTTP="$scheme://127.0.0.1:${SQL_PORT}" \
  "$@"
exit "$?"
