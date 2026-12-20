#!/usr/bin/env bash
# 会议发布闸：同时清点 LiveKit SFU 进行中会议与 SurrealDB 直连（P2P Mesh）进行中会议，
# 只输出脱敏后的房间计数或 unknown 状态——绝不输出会议名、房间 ID、成员或工作区标识。
# 证据独立于应用进程内存与任何快照文件。
#
# 覆盖范围：
#   1) SFU 房间（LiveKit RoomService：ck-meeting- 前缀且 num_participants > 0）
#   2) 直连 P2P 房间（各活跃/归档工作区库中的 meeting_v2_room[mesh] 与 native_meeting_room）
#
# 安全边界：所有密钥与认证头全程不出现在进程参数表——env 解析、JWT 签名、Basic 认证
# 与 HTTP 请求全部在同一个 python 进程内部完成，命令行只有脚本本身。
#
# 失败语义：任何一步失败（环境未配置、服务不可达、非 200、响应不可解析、条目结构无效）
# 一律输出对应的 *_state=unknown 与 gate_state=unknown，且绝不输出对应的 0 计数：
# 「数不到」不等于「没有会议」。
set -euo pipefail

python3 - "${ORIGIN_ENV_FILE:-/etc/surreal-ck/server.env}" <<'PY'
import base64, hashlib, hmac, json, sys, time, urllib.parse, urllib.request

def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

def valid_count(value) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, float) and not value.is_integer():
        return False
    return 0 <= value <= 4294967295

def parse_env(path: str) -> dict:
    values = {}
    with open(path) as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, raw = line.partition("=")
            values[key.strip()] = raw.strip().strip("'").strip('"')
    return values

def check_sfu(values: dict):
    try:
        private_url = values.get("MEETING_SFU_PRIVATE_URL", "").rstrip("/")
        key = values.get("MEETING_SFU_KEY", "")
        secret = values.get("MEETING_SFU_SECRET", "")
        if not private_url or not key or not secret:
            return None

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
                return None
            body = json.loads(response.read())

        rooms = body.get("rooms") if isinstance(body, dict) else None
        if not isinstance(rooms, list):
            return None
        active = 0
        for room in rooms:
            # 任何一个条目结构无效都不能跳过按零计：证据不完整即未知。
            if not isinstance(room, dict):
                return None
            name = room.get("name")
            if not isinstance(name, str) or not name:
                return None
            has_camel = "numParticipants" in room
            has_snake = "num_participants" in room
            for alias_key in (["numParticipants"] if has_camel else []) + (["num_participants"] if has_snake else []):
                if not valid_count(room[alias_key]):
                    return None
            if has_camel and has_snake and room["numParticipants"] != room["num_participants"]:
                return None
            if has_camel or has_snake:
                count = int(room["numParticipants"] if has_camel else room["num_participants"])
            else:
                count = 0
            if name.startswith("ck-meeting-") and count > 0:
                active += 1
        return active
    except Exception:
        return None

def surreal_sql_url(raw_url: str):
    parsed = urllib.parse.urlparse(raw_url.strip())
    scheme = parsed.scheme.lower()
    if scheme == "ws":
        scheme = "http"
    elif scheme == "wss":
        scheme = "https"
    if scheme not in ("http", "https") or not parsed.netloc:
        return None
    path = parsed.path or ""
    if path.endswith("/rpc"):
        path = path[:-4]
    elif path.endswith("/rpc/"):
        path = path[:-5]
    path = path.rstrip("/") + "/sql"
    return urllib.parse.urlunparse((scheme, parsed.netloc, path, "", "", ""))

def surreal_post(sql_url: str, auth_header: str, ns: str, db: str, query: str):
    # 使用 HTTP 头指定 ns/db，绝不用 USE DB，避免 SurrealDB 自动创建已删除的工作区库。
    request = urllib.request.Request(
        sql_url,
        data=query.encode("utf-8"),
        headers={
            "Authorization": auth_header,
            "Accept": "application/json",
            "Content-Type": "text/plain",
            "surreal-ns": ns,
            "surreal-db": db,
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=8) as response:
        if response.status != 200:
            return None
        payload = json.loads(response.read())
    if not isinstance(payload, list) or not payload:
        return None
    for part in payload:
        if not isinstance(part, dict) or part.get("status") != "OK":
            return None
    return [part.get("result") for part in payload]

WORKSPACE_P2P_QUERY = """
LET $tables = object::keys((INFO FOR DB).tables);
LET $now_ms = time::unix(time::now()) * 1000;
RETURN {
  v2: IF 'meeting_v2_room' IN $tables {
    (SELECT VALUE count() FROM meeting_v2_room
      WHERE state.ended != true
        AND state.expires > $now_ms
        AND (state.media = NONE OR state.media.topology = 'mesh')
        AND array::len(array::filter(state.members ?? [], |$m| $m.lease != NONE AND $m.lease > $now_ms)) > 0
      GROUP ALL)[0] ?? 0
  } ELSE { 0 },
  v1: IF 'native_meeting_room' IN $tables {
    (SELECT VALUE count() FROM native_meeting_room
      WHERE status = 'open'
        AND expires_at > time::now()
        AND array::len(array::filter(members ?? [], |$m| $m.lease != NONE AND $m.lease > time::now())) > 0
      GROUP ALL)[0] ?? 0
  } ELSE { 0 }
};
""".strip()

def check_p2p(values: dict):
    try:
        raw_url = values.get("SURREAL_URL", "")
        ns = values.get("SURREAL_NS", "") or "main"
        user = values.get("SURREAL_ROOT_USER") or values.get("SURREAL_USER") or ""
        password = values.get("SURREAL_ROOT_PASS") or values.get("SURREAL_PASS") or ""
        if not raw_url or not user or not password:
            return None
        sql_url = surreal_sql_url(raw_url)
        if not sql_url:
            return None
        auth_header = "Basic " + base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")

        catalog_res = surreal_post(
            sql_url, auth_header, ns, "_system",
            "SELECT VALUE db_name FROM workspace WHERE status IN ['active', 'archived']; RETURN object::keys((INFO FOR NS).databases);",
        )
        if catalog_res is None or len(catalog_res) != 2:
            return None
        catalog, physical = catalog_res[0], catalog_res[1]
        if not isinstance(catalog, list) or not isinstance(physical, list):
            return None
        if not all(isinstance(d, str) and d for d in catalog):
            return None
        if not all(isinstance(d, str) and d for d in physical):
            return None
        physical_set = set(physical)
        databases = sorted({d for d in catalog if d in physical_set})

        total = 0
        for db in databases:
            res = surreal_post(sql_url, auth_header, ns, db, WORKSPACE_P2P_QUERY)
            if res is None or not res:
                return None
            counts = res[-1]
            if not isinstance(counts, dict):
                return None
            v2 = counts.get("v2")
            v1 = counts.get("v1")
            if not valid_count(v2) or not valid_count(v1):
                return None
            total += int(v2) + int(v1)
        return total
    except Exception:
        return None

try:
    values = parse_env(sys.argv[1])
except Exception:
    print("sfu_state=unknown")
    print("p2p_state=unknown")
    print("gate_state=unknown")
    sys.exit(0)

sfu = check_sfu(values)
p2p = check_p2p(values)

if sfu is None:
    print("sfu_state=unknown")
else:
    print(f"active_rooms={sfu}")

if p2p is None:
    print("p2p_state=unknown")
else:
    print(f"active_p2p_rooms={p2p}")

if sfu is None or p2p is None:
    print("gate_state=unknown")
else:
    print("gate_state=ok")
PY
