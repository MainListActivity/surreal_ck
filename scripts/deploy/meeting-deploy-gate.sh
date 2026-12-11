#!/usr/bin/env bash
# 会议发布闸：用 LiveKit RoomService 实时清点进行中的会议，输出 "active_rooms=N"
# 或 "gate_state=unknown"。证据独立于应用进程内存与任何快照文件。
#
# 覆盖范围：仅 SFU 房间（ck-meeting- 前缀且 num_participants > 0）；纯 Mesh 不在范围内。
# 空房等 emptyTimeout 自然回收，不为它拦发布。
#
# 安全边界：secret 与 bearer 全程不出现在进程参数表—— env 解析、JWT 签名、HTTP 请求
# 全部在同一个 python 进程内部完成，命令行只有脚本本身。
#
# 任何一步失败（环境未配置、LiveKit 不可达、非 200、响应不可解析、任何一个房间条目
# 结构无效）一律 gate_state=unknown：「数不到」不等于「没有会议」，调用方必须按阻塞处理。
set -euo pipefail

python3 - "${ORIGIN_ENV_FILE:-/etc/surreal-ck/server.env}" <<'PY'
import base64, hashlib, hmac, json, sys, time, urllib.request

def unknown():
    print("gate_state=unknown")
    print("active_rooms=0")
    sys.exit(0)

def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

try:
    values = {}
    with open(sys.argv[1]) as fh:
        for line in fh:
            line = line.strip()
            if line.startswith("MEETING_SFU_") and "=" in line:
                key, _, value = line.partition("=")
                values[key] = value
    private_url = values.get("MEETING_SFU_PRIVATE_URL", "").rstrip("/")
    key = values.get("MEETING_SFU_KEY", "")
    secret = values.get("MEETING_SFU_SECRET", "")
    if not private_url or not key or not secret:
        unknown()

    now = int(time.time())
    header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = b64url(json.dumps({
        "exp": now + 120, "nbf": now - 10, "iss": key, "sub": "deploy-gate",
        "video": {"roomList": True},
    }, separators=(",", ":")).encode())
    signing = f"{header}.{payload}".encode()
    sig = b64url(hmac.new(secret.encode(), signing, hashlib.sha256).digest())

    request = urllib.request.Request(
        f"{private_url}/twirp/livekit.RoomService/ListRooms",
        data=b"{}",
        headers={"Authorization": f"Bearer {header}.{payload}.{sig}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=8) as response:
        if response.status != 200:
            unknown()
        body = json.loads(response.read())

    rooms = body.get("rooms") if isinstance(body, dict) else None
    if not isinstance(rooms, list):
        unknown()
    active = 0
    for room in rooms:
        # 任何一个条目结构无效都不能跳过按零计：证据不完整即未知。
        # 空房名、负数/非整数人数、两种人数键同时在场且互相矛盾，全部判 unknown；
        # 只有 protojson 合法省略（两键都不在）才按 0。
        if not isinstance(room, dict):
            unknown()
        name = room.get("name")
        if not isinstance(name, str) or not name:
            unknown()
        def valid_count(value):
            # 布尔不是整数；人数必须是非负整数且不超过 uint32（proto3 uint32 语义）。
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return False
            if isinstance(value, float) and not value.is_integer():
                return False
            return 0 <= value <= 4294967295

        has_camel = "numParticipants" in room
        has_snake = "num_participants" in room
        # 两个别名各自独立校验：任何在场键的值畸形即证据不完整，不论另一键是否合法。
        for alias_key in (["numParticipants"] if has_camel else []) + (["num_participants"] if has_snake else []):
            if not valid_count(room[alias_key]):
                unknown()
        if has_camel and has_snake and room["numParticipants"] != room["num_participants"]:
            unknown()
        if has_camel or has_snake:
            count = int(room["numParticipants"] if has_camel else room["num_participants"])
        else:
            count = 0
        if name.startswith("ck-meeting-") and count > 0:
            active += 1
    print(f"active_rooms={active}")
except SystemExit:
    raise
except Exception:
    unknown()
PY
