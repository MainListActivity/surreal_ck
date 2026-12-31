"""Only fixed states, counts and clock evidence for disposable QA clients."""
import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
from urllib.parse import urlsplit

ROLES = "abc"


def meeting_target(url):
    """Classify the actual browser URL; never store the workspace or query."""
    try:
        u = urlsplit(url)
        return (u.scheme == "https" and u.netloc == "l.maplayer.top"
                and re.fullmatch(r"/w/[^/?#]+/meeting/?", u.path) is not None
                and not u.fragment)
    except (ValueError, TypeError):
        return False


def clock_fields():
    return {"utc": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "monotonic_ns": time.monotonic_ns()}


def append_event(path, **event):
    with Path(path).open("a", encoding="utf-8") as out:
        out.write(json.dumps({**clock_fields(), **event}, ensure_ascii=False, sort_keys=True) + "\n")


def alive_roles(root):
    """Same GitHub-hosted Linux runner, different displays; no PIDs in output."""
    result = {}
    for role in ROLES:
        try:
            pid = int((Path(root) / ("group-pid-" + role)).read_text())
            # A zombie has already exited; os.kill(pid, 0) alone is insufficient.
            state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            result[role] = state not in ("Z", "X")
        except (FileNotFoundError, ProcessLookupError):
            result[role] = False
        except (ValueError, IndexError, OSError):
            result[role] = None
    return result


def capture_status(root, role):
    marker=Path(root)/("group-evidence-"+role)
    try:
        return json.loads(marker.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (json.JSONDecodeError,OSError):
        return None


def publish_capture_status(root,role,status):
    """First definitive result wins; never replace a missing witness with a late one."""
    marker=Path(root)/("group-evidence-"+role)
    # Atomic hard-link from a uniquely created file: readers never see a
    # partially-written status, and existing evidence cannot be overwritten.
    import tempfile
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=root, delete=False) as temp:
        name=Path(temp.name)
        json.dump(status,temp,sort_keys=True)
    try:
        os.link(name,marker)
        return True
    except FileExistsError:
        return False
    finally:
        name.unlink(missing_ok=True)


def normalize(text):
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]", "", text.lower())


def role_in(text, role):
    return any(alias in text for alias in ("1230" + role, "测试" + role))


def connection_states(lines, local):
    """Classify only complete named channel headings and their attached note."""
    states = {r: "unknown" for r in ROLES if r != local}
    observed = {r: set() for r in states}
    active, state, note = None, None, ""
    for line in list(lines)+["收到的邀请"]:
        text = normalize(line)
        if re.match(r"^连接\d+", text) or any(k in text for k in ("收到的邀请","创建在线群聊","群聊邀请与已加入的群聊")):
            if active is not None:
                observed[active].add("reconnecting" if "网络中断" in note and ("自动重连" in note or "正在重连" in note) else state)
            active, state, note = None, None, ""
            if not re.match(r"^连接\d+", text):
                continue
            roles = [r for r in states if role_in(text, r)]
            if len(roles) == 1:
                active=roles[0]
                note=text
                state="not-connected" if "尚未连接" in text else "connected" if "已连接" in text else "unknown"
        elif active is not None:
            # Only the current channel's following note; do not transfer a
            # later group-wide warning or another channel's state to it.
            note += text
    for role, values in observed.items():
        if len(values) == 1:
            states[role] = next(iter(values))
    return states

def expected_minutes(start, end, zone, full_date=False):
    """Minute labels for actual observed event interval, preserving pure dates."""
    if end < start or end - start > 600:
        raise ValueError("invalid event interval")
    tz = ZoneInfo(zone)
    fmt = "%Y-%m-%d %H:%M" if full_date else "%H:%M"
    first, last = int(start // 60), int(end // 60)
    return {datetime.fromtimestamp(m * 60, tz).strftime(fmt) for m in range(first, last + 1)}
