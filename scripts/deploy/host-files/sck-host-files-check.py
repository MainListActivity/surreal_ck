#!/usr/bin/env python3
"""核对主机手装文件与主线清单是否一致。只读：不安装、不修改任何被核对的文件。

用法（root）：
  sck-host-files-check.py                     打印每个文件的状态，不写状态、不告警
  sck-host-files-check.py --patrol ...        定时巡检：记录首次发现时间，按规则告警到公司系统

状态：一致 / 落后（来自哪个提交）/ 内容未知 / 缺失 / 权限不符 / 未启用 / 已说明
告警：内容未知立即告警；落后、缺失、权限不符满 24 小时告警；未启用和已说明不告警。

清单默认取主线上的公开文件，因此只改主机脚本、没有触发后端发布时也能发现落后。
有意不装或有意停在旧版的，写进主机上的说明文件，必须带原因、对应内容和截止日期：
  [{"path": "...", "sha256": "<主机现有内容>" 或 "missing", "reason": "...", "until": "2027-01-31"}]
"""
import argparse
import datetime as dt
import hashlib
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys
import urllib.request

MANIFEST_URL = "https://raw.githubusercontent.com/MainListActivity/surreal_ck/main/scripts/deploy/host-files/manifest.json"
EXCEPTIONS = "/etc/surreal-ck-host-files/exceptions.json"
OPS_ALERT = "/usr/local/sbin/sck-ops-alert"
ALLOWED = re.compile(r"/(?:usr/local/sbin|opt/surreal-ck-backup|etc/sudoers\.d|etc/systemd/system)/(?:[A-Za-z0-9@_-][A-Za-z0-9@_.-]*/)?[A-Za-z0-9@_-][A-Za-z0-9@_.-]*")
SHA = re.compile(r"[0-9a-f]{64}")
MANIFEST_LIMIT = 4 * 1024 * 1024
GRACE = dt.timedelta(hours=24)
# 巡检每天一次，触发时刻会有几分钟偏差；不留余量会把告警再推迟一天。
JITTER = dt.timedelta(minutes=10)
REPEAT = dt.timedelta(days=7)
OK, BEHIND, UNKNOWN, MISSING, MODE, DISABLED, EXPLAINED = "一致", "落后", "内容未知", "缺失", "权限不符", "未启用", "已说明"
PENDING = (UNKNOWN, BEHIND, MISSING, MODE)


class Unavailable(Exception):
    """清单或说明文件不可用；消息只用固定文案。"""


def load_manifest(location, opener=urllib.request.urlopen):
    try:
        if location.startswith("https://"):
            with opener(location, timeout=20) as response:
                raw = response.read(MANIFEST_LIMIT + 1)
        else:
            raw = Path(location).read_bytes()
        if len(raw) > MANIFEST_LIMIT:
            raise ValueError
        data = json.loads(raw)
        if data["version"] != 1 or not data["files"] or not isinstance(data["optional"], dict):
            raise ValueError
        for item in data["files"]:
            if (not ALLOWED.fullmatch(item["path"]) or not SHA.fullmatch(item["sha256"])
                    or not re.fullmatch(r"0[0-7]{3}", item["mode"]) or not isinstance(item["group"], str)):
                raise ValueError
            for old in item["previous"]:
                if not SHA.fullmatch(old["sha256"]) or not re.fullmatch(r"[0-9a-f]{40}", old["commit"]):
                    raise ValueError
                dt.date.fromisoformat(old["date"])
        return data
    except (OSError, ValueError, KeyError, TypeError):
        raise Unavailable("无法取得有效的主线清单") from None


def load_exceptions(path, today):
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        raise Unavailable("主机说明文件无法读取") from None
    try:
        result = {}
        for item in raw:
            if (not ALLOWED.fullmatch(item["path"]) or not item["reason"].strip()
                    or not (item["sha256"] == "missing" or SHA.fullmatch(item["sha256"]))):
                raise ValueError
            if dt.date.fromisoformat(item["until"]) >= today:
                result[item["path"], item["sha256"]] = f"{item['reason'].strip()}（至 {item['until']}）"
        return result
    except (ValueError, KeyError, TypeError, AttributeError):
        raise Unavailable("主机说明文件格式错误") from None


def read_host_file(path):
    """返回 (sha256, 权限, 是否 root 所有)；不存在时为 None。非普通文件的内容按未知处理。"""
    try:
        info = os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None
    if not stat.S_ISREG(info.st_mode):
        return "", None, False
    with open(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as handle:
        digest = hashlib.sha256(handle.read()).hexdigest()
    return digest, f"{stat.S_IMODE(info.st_mode):04o}", info.st_uid == 0 and info.st_gid == 0


def compare(manifest, exceptions, read=read_host_file):
    """逐个文件给出 (路径, 状态, 说明)。"""
    found = {item["path"]: read(item["path"]) for item in manifest["files"]}
    installed = {item["group"] for item in manifest["files"] if found[item["path"]] is not None}
    results = []
    for item in manifest["files"]:
        path, actual = item["path"], found[item["path"]]
        digest = actual[0] if actual else "missing"
        old = next(((i, v) for i, v in enumerate(item["previous"], 1) if v["sha256"] == digest), None)
        if actual is None and item["group"] in manifest["optional"] and item["group"] not in installed:
            status, note = DISABLED, manifest["optional"][item["group"]]
        elif digest == item["sha256"]:
            wrong = actual[1] != item["mode"] or not actual[2]
            status = MODE if wrong else OK
            note = f"应为 root 所有、{item['mode']}，实际 {actual[1]}{'' if actual[2] else '、非 root 所有'}" if wrong else ""
        elif (path, digest) in exceptions:
            status, note = EXPLAINED, exceptions[path, digest]
        elif actual is None:
            status, note = MISSING, ""
        elif old:
            status, note = BEHIND, f"来自 {old[1]['commit'][:8]}（{old[1]['date']}），落后 {old[0]} 个版本"
        else:
            status, note = UNKNOWN, f"主机内容 {digest[:12]} 不在主线历史中" if digest else "不是普通文件"
        results.append((path, status, note))
    return results


def render(results):
    order = (*PENDING, EXPLAINED, DISABLED, OK)
    lines = ["  ".join(filter(None, row)) for row in
             sorted(((s, p, n) for p, s, n in results), key=lambda row: (order.index(row[0]), row[1]))]
    counts = "，".join(f"{s} {sum(r[1] == s for r in results)}" for s in order if any(r[1] == s for r in results))
    return "\n".join([*lines, f"合计 {len(results)}：{counts}"])


def due(results, since, now):
    """更新首次发现时间并返回应告警的项目；恢复一致后重新计时。"""
    current = {}
    alerts = []
    for path, status, note in results:
        if status not in PENDING:
            continue
        first = since.get(path, now.isoformat())
        current[path] = first
        if status == UNKNOWN or now - dt.datetime.fromisoformat(first) >= GRACE - JITTER:
            alerts.append((path, status, note))
    return current, alerts


def load_ops_alert(path):
    loader = importlib.machinery.SourceFileLoader("sck_ops_alert", path)
    module = importlib.util.module_from_spec(importlib.machinery.ModuleSpec("sck_ops_alert", loader))
    sys.dont_write_bytecode = True
    loader.exec_module(module)
    return module


def company_sender(module, env_file):
    config = module.company_config(module.read_env(env_file))
    if not config or (config["ns"], config["db"]) != ("company", "main"):
        raise ValueError("company channel required")
    return lambda alert: module.send_company(config, alert)


def event(severity, title, state, note, now):
    return {"source": "surreal-ck-host", "key": "host-files", "severity": severity, "title": title[:200],
            "detail": {"state": state, "note": note[:800]}, "occurred_at": now.isoformat().replace("+00:00", "Z")}


def read_state(path):
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
        for value in state["since"].values():
            dt.datetime.fromisoformat(value)
        if state["alerted"]:
            dt.datetime.fromisoformat(state["alerted"]["at"])
            state["alerted"]["signature"]
        return state
    except FileNotFoundError:
        return {"since": {}, "alerted": None}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        print("[host-files] 巡检状态损坏，重新计时", file=sys.stderr)
        return {"since": {}, "alerted": None}


def patrol(results, failure, state_dir, send, now):
    """failure 为清单不可用的原因；这时保留已有计时，并把“无法核对”作为一项计时。"""
    path = Path(state_dir) / "state.json"
    state = read_state(path)
    if failure:
        since, alerts = due([("无法核对", MISSING, failure)], state["since"], now)
        state["since"].update(since)
    else:
        state["since"], alerts = due(results, state["since"], now)
    previous = state["alerted"]
    signature = sorted(f"{p}|{s}|{n}" for p, s, n in alerts)
    outgoing = None
    if alerts:
        if (not previous or previous["signature"] != signature
                or now - dt.datetime.fromisoformat(previous["at"]) >= REPEAT - JITTER):
            counts = "，".join(f"{s} {sum(a[1] == s for a in alerts)}" for s in PENDING if any(a[1] == s for a in alerts))
            names = "、".join(Path(p).name for p, _, _ in alerts)
            title = f"主机手装文件核对未能进行：{failure}" if failure else f"主机手装文件需要处理（{counts}）：{names}"
            outgoing = event("critical" if any(a[1] == UNKNOWN for a in alerts) else "warning", title, "host_files_pending",
                             failure or "；".join(f"{Path(p).name} {s} {n}".strip() for p, s, n in alerts), now)
    elif previous and not failure:
        outgoing = event("info", "主机手装文件核对恢复正常，没有超时未处理的项目", "host_files_recovered", "", now)
    delivered = True
    if outgoing:
        try:
            send(outgoing)
        except Exception as error:  # noqa: BLE001 — 投递失败保留状态，下轮重试；不输出异常内容
            print(f"[host-files] 告警投递失败：{type(error).__name__}", file=sys.stderr)
            delivered = False
        else:
            state["alerted"] = {"signature": signature, "at": now.isoformat()} if alerts else None
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    temporary.replace(path)
    return delivered


def main(argv=None, now=None, read=read_host_file, opener=urllib.request.urlopen, sender=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--manifest", default=MANIFEST_URL, help="主线清单的 https 地址或本地路径")
    parser.add_argument("--exceptions", default=EXCEPTIONS)
    parser.add_argument("--patrol", action="store_true")
    parser.add_argument("--state-dir", default="/var/lib/surreal-ck-host-files")
    parser.add_argument("--ops-alert-env", default="/etc/surreal-ck/server.env")
    args = parser.parse_args(argv)
    now = now or dt.datetime.now(dt.timezone.utc)
    results, failure = [], None
    try:
        manifest = load_manifest(args.manifest, opener)
        exceptions = load_exceptions(args.exceptions, now.date())
        results = compare(manifest, exceptions, read)
        print(render(results))
    except Unavailable as error:
        failure = str(error)
    except PermissionError:
        failure = "没有读取权限，需要以 root 运行"
    if failure:
        print(f"[host-files] {failure}", file=sys.stderr)
    if not args.patrol:
        return 2 if failure else (3 if any(s in PENDING for _, s, _ in results) else 0)

    def send(alert):
        (sender or company_sender(load_ops_alert(OPS_ALERT), args.ops_alert_env))(alert)

    return 0 if patrol(results, failure, args.state_dir, send, now) else 1


if __name__ == "__main__":
    sys.exit(main())
