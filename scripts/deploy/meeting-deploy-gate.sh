#!/usr/bin/env bash
# 在 origin 主机运行：读取会议 SFU 控制面快照，输出 "active_rooms=N" 或 "gate_state=unknown"。
# 文件缺失按 0（无会议即无快照）；文件存在但不可读/损坏输出 gate_state=unknown——
# 「读不到」不等于「没有会议」，调用方必须按阻塞处理（紧急发布用 override 越过）。
set -euo pipefail

env_file=${ORIGIN_ENV_FILE:-/etc/surreal-ck/server.env}
state_dir=""
if [ -r "$env_file" ]; then
  state_dir=$(grep -E '^MEETING_SFU_STATE_DIR=' "$env_file" | tail -1 | cut -d= -f2- || true)
  if [ -z "$state_dir" ]; then
    evidence_dir=$(grep -E '^MEETING_EVIDENCE_DIR=' "$env_file" | tail -1 | cut -d= -f2- || true)
    if [ -n "$evidence_dir" ]; then
      state_dir="${evidence_dir%/}/sfu-control"
    fi
  fi
fi

state_file="${state_dir:+$state_dir/sfu-state.json}"
if [ -z "$state_dir" ]; then
  # 环境未配置持久化目录：无法判断，按未知阻塞（功能上线前的主机应尽快补齐配置）。
  printf 'gate_state=unknown\nactive_rooms=0\n'
  exit 0
fi
if [ ! -e "$state_file" ]; then
  # 快照文件不存在即无会议：控制面每次建房即刻写穿，有房必有文件。
  printf 'active_rooms=0\n'
  exit 0
fi
if [ ! -r "$state_file" ]; then
  printf 'gate_state=unknown\nactive_rooms=0\n'
  exit 0
fi
result=$(python3 - "$state_file" "$(date +%s)000" <<'PY' 2>/dev/null || echo unknown
import json, sys
try:
    with open(sys.argv[1]) as fh:
        snapshot = json.load(fh)
    if snapshot.get("version") != 1 or not isinstance(snapshot.get("rooms"), list):
        print("unknown")
    else:
        now = int(sys.argv[2])
        print(sum(1 for room in snapshot["rooms"] if room.get("expiresAt", 0) > now))
except Exception:
    print("unknown")
PY
)
if [ "$result" = "unknown" ]; then
  printf 'gate_state=unknown\nactive_rooms=0\n'
else
  printf 'active_rooms=%s\n' "$result"
fi
