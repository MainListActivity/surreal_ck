#!/usr/bin/env python3
"""公开缓存/状态分支只接收告警状态机标量；绝不上传运行目录或探测诊断。"""
import datetime as dt
import json
import os
import re
import stat
import sys


def flag(value):
    if type(value) is not bool:
        raise ValueError
    return value


def counter(value):
    if type(value) is not int or value < 0:
        raise ValueError
    # 状态机只区分 0 / 1 / 已达两轮阈值，不暴露准确的失败次数。
    return min(2, value)


def utc(value):
    if value is None:
        return None
    if type(value) is not str or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", value):
        raise ValueError
    dt.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
    return value


def project(kind, raw):
    if type(raw) is not dict:
        raise ValueError

    def gates(s):
        return {
            "consecutiveFailures": counter(s["consecutiveFailures"]),
            "incidentOpen": flag(s["incidentOpen"]),
            "incidentStartedAt": utc(s["incidentStartedAt"]),
        }

    out = gates(raw)
    if kind == "probe":
        if type(raw.get("version")) is not int or raw["version"] != 1:
            raise ValueError
        contract = raw["contract"]
        out.update(version=1, contract={**gates(contract), "lastRunAt": utc(contract["lastRunAt"])})
    elif kind == "synth":
        out.update(incidentDelivered=flag(raw["incidentDelivered"]),
                   consecutiveNotEnabled=counter(raw["consecutiveNotEnabled"]),
                   notEnabledAlerted=flag(raw["notEnabledAlerted"]))
    else:
        raise ValueError
    return out


def main(argv):
    try:
        _, kind, path = argv
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
            meta = os.fstat(src.fileno())
            if not stat.S_ISREG(meta.st_mode) or meta.st_size > 65536:
                raise ValueError
            raw = src.read(65537)
        if len(raw) > 65536:
            raise ValueError
        result = project(kind, json.loads(raw))
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        print("monitor_state=invalid", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
