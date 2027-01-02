"""Offline scoring. Only fixed case names, numbers and failure categories enter the summary."""

import json
import os
import sys
import wave
from pathlib import Path

import numpy as np

from meeting_audio import rate, score


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def one(rows, name):
    result = [x for x in rows if x["name"] == name]
    require(len(result) == 1, "缺少或重复事件 " + name)
    return result[0]


def recording(rows, name):
    start = one([x for x in rows if x.get("label", "") + x.get("side", "") == name], "record")["time"]
    end = one([x for x in rows if name in x.get("files", [])], "record-end")["time"]
    with wave.open(name + ".wav", "rb") as f:
        require((f.getframerate(), f.getsampwidth(), f.getnchannels()) == (rate, 2, 1), "声卡格式错误")
        data = np.frombuffer(f.readframes(f.getnframes()), dtype="<i2")
    if name not in ("releaseA", "releaseB"):
        require(abs((end - start) / 1000 - len(data) / rate) < 0.15, "录音与事件时钟不一致")
    return start, data


def match(x, receiver):
    require(len(x) == 7 * rate, "不足七秒录音")
    v = score(x, receiver.lower(), "46532567")["b" if receiver == "A" else "a"][1]
    require(v >= 0.75, f"对端声音匹配率 {v:.1%} 低于 75%")
    return v


def mesh(rows, label):
    online = one(rows, "online")["time"]
    duration = online - one(rows, "offline")["time"]
    require(39500 <= duration <= 41500, "断网时长不符")
    for event, route in [("pre", "direct"), ("post", "relay" if label.startswith("relay") else "direct")]:
        routes = one(rows, event)["routes"]
        require(
            all(len(routes[k]) == 1 and routes[k][0][0] == route and routes[k][0][3] for k in "AB"),
            "实际音频路径不符",
        )
    results = []
    for k in "BA":
        _, baseline = recording(rows, label + "before" + k)
        match(baseline[-7 * rate :], k)
        start, x = recording(rows, label + k)
        frames = x[: len(x) // 480 * 480].reshape(-1, 480).astype(float)
        audible = np.where(np.sqrt((frames * frames).mean(axis=1)) > 100)[0]
        require(len(audible) > 0 and online - start >= 2000, "缺少断网静音或恢复声音")
        ix = int(audible[0])
        seconds = (start - online) / 1000 + ix / 100
        require(0 <= seconds <= 10, f"{k} 端出声 {seconds:.3f} 秒，超出范围")
        hit = match(x[ix * 480 : ix * 480 + 7 * rate], k)
        results.append(f"{k} 收到 {seconds:.3f} 秒 ({hit:.1%})")
    return "，".join(results)


def cycle(rows):
    start, x = recording(rows, "cycleA")

    def sample(event):
        return (event["time"] - start) * 48

    stop1, stop2 = [sample(r) for r in rows if r["name"] == "stop-click"]
    confirm1, confirm2 = [sample(r) for r in rows if r["name"] == "stop-confirmed"]
    allow = sample(one(rows, "allow-click"))
    grant = one(rows, "allowed")
    mic = sample(one(rows, "mic-click"))
    before = one(rows, "before-mic")
    require(
        grant["host"] and grant["guest"] and before["off"] and before["audio"] == 0, "授权提示或麦克风状态不符"
    )
    require(
        7 * rate <= stop1 <= confirm1 < allow <= sample(grant) < mic - 7 * rate
        and mic < stop2 <= confirm2 < len(x) - 7 * rate,
        "操作顺序或时长不符",
    )

    def silence(stop, end):
        active = np.flatnonzero(x[stop - 7 * rate : end])
        match(x[stop - 7 * rate : stop], "A")
        elapsed = active[-1] / rate - 7
        require(-0.25 <= elapsed <= 3, f"停声延迟 {elapsed:.3f} 秒或静音段有声音")
        return elapsed

    first = silence(stop1, mic)
    second = silence(stop2, len(x))
    require(allow - stop1 >= 3 * rate and not np.any(x[allow:mic]), "授权后自动开麦")
    resumed = np.flatnonzero(x[mic:stop2])
    require(len(resumed) > 0 and resumed[0] / rate <= 10, "手动开麦未恢复")
    one(rows, "private-ended")
    return f"停止 {first:.3f} 秒，允许后保持静音，手动开麦 {resumed[0] / rate:.3f} 秒，再停止 {second:.3f} 秒"


def leave(rows, label):
    before = one(rows, "before")
    elapsed = one(rows, "complete")["elapsed"]
    require(before["state"]["count"] == 2 and 0 <= elapsed <= 10000, "减员超过十秒或人数异常")
    changes = one(rows, "settled")["rows"]
    require(
        any(x["t"] == before["time"] + elapsed and x["count"] == 1 and x["left"] for x in changes),
        "未同步显示已离开",
    )
    if label == "click-refresh":
        refresh = one(rows, "refresh")["time"]
        require(
            one(rows, "refreshed")["guest_count"] == 2
            and before["state"]["route"] in ("direct", "relay")
            and all(x["count"] == 2 and not x["left"] for x in changes if refresh <= x["t"] < before["time"]),
            "刷新误减员或未恢复",
        )
    else:
        require(before["tabs"] == 1 and one(rows, "process")["exit"] == 0, "进程未正常退出")
    return f"减员 {elapsed / 1000:.3f} 秒，操作时间 UTC 毫秒 {before['time']}"


def longest_gap(data):
    longest = carry = 0
    # Bound working memory even for a 105-minute recording.
    for start in range(0, len(data), 60 * rate):
        block = data[start : start + 60 * rate]
        frames = block[: len(block) // 480 * 480].reshape(-1, 480).astype(float)
        silent = (frames ** 2).mean(axis=1) <= 100 ** 2
        for quiet in silent:
            carry = carry + 1 if quiet else 0
            longest = max(longest, carry)
    return longest / 100


def verify_offsets(rows, key, length):
    anchors = [r for r in rows if r["name"] in
               ("release-ready", "release-progress", "release-change", "release-final")]
    start = one(rows, "release-ready")["samples"][key]
    change = one(rows, "release-change")["samples"][key]
    end = one(rows, "release-final")["samples"][key]
    require(7 * rate <= start < change <= end - 59 * rate and end <= length, "缺少发布前后录音")
    for a, b in zip(anchors, anchors[1:]):
        elapsed = (b["mono"] - a["mono"]) / 1000
        captured = (b["samples"][key] - a["samples"][key]) / rate
        require(0 < elapsed <= 90 and captured > 0 and abs(captured - elapsed) < 0.15,
                "录音分段不连续")
    return change


def release(rows, expected):
    ready = one(rows, "release-ready")
    end = one(rows, "release-end")
    initial = ready["live"]
    require(initial[0] == expected and initial[1], "起始版本不符")
    versions = [r for r in rows if r["name"] == "version"]
    require({r["side"] for r in versions} == {"A", "B"} and
            all(r["match"] and [r["version"], r["deployment"]] == initial for r in versions), "入口版本不一致")
    require(not any(r["name"] == "error" for r in rows), "执行异常")
    one(rows, "private-ended")
    if not any(r["name"] == "release-change" for r in rows):
        require(end["live"] == initial, "结束时才切换版本，证据不足")
        return "未覆盖，观察期未发布"
    change = one(rows, "release-change")
    final = end["live"]
    require(change["live"] == final and final[1] and final[1] != initial[1] and final[0] != initial[0],
            "未确认稳定的新版本")
    require(one(rows, "release-final")["live"] == final, "结束版本不符")
    for event in rows:
        if event["name"] == "release-progress":
            require(event["live"] == (initial if event["mono"] < change["mono"] else final),
                    "期间发生多次发布或回滚")
    require(end["publishing"] and not any(r["name"] == "mic-click" and r["time"] >= ready["time"] for r in rows),
            "开麦状态异常或手动干预")
    results = []
    for key in "AB":
        state = one([r for r in rows if r.get("side") == key], "release-state")
        require(state["off"] == state["warning"] == 0, "发布期间出现关麦或授权告警")
        _, data = recording(rows, "release" + key)
        offset = verify_offsets(rows, key, len(data))
        match(data[:7 * rate], key)
        match(data[-7 * rate:], key)
        gap = longest_gap(data)
        print(f"- {key} 发布检出位置 {offset/rate:.3f} 秒，最长中断 {gap:.2f} 秒")
        results.append(f"{key} 收到最长中断 {gap:.2f} 秒")
        require(gap <= 2, results[-1])
    return "通过，" + "，".join(results) + "，无需手动开麦"


def main():
    failed = False
    revision = None
    print("## 生产会议手动回归")
    if os.getenv("CROSS_RELEASE") == "1":
        try:
            rows = json.loads(Path("combined_probe.json").read_text())
            print("- 跨发布 " + release(rows, os.environ["EXPECTED_SHA"]))
            return 0
        except (ValueError, KeyError, IndexError, OSError, wave.Error, EOFError, TypeError) as e:
            print("- 跨发布未通过，" + (str(e) if type(e) is ValueError else "证据不足"))
            return 1
    print("- 跨发布未覆盖，当前为稳定版本回归")
    for label in [
        "last1",
        "last2",
        "click-refresh",
        "direct1",
        "direct2",
        "direct3",
        "relay1",
        "relay2",
        "relay3",
        "cycle",
    ]:
        probe = "close_probe" if label.startswith(("last", "click")) else "combined_probe"
        try:
            log = json.loads(Path(probe + ".json").read_text())
            case = [x for x in log if x.get("case") == label]
            begin = one(case, "start-version")
            end = one(case, "end-version")
            rows = log[log.index(begin) + 1 : log.index(end)]
            revision = revision or begin["live"]
            require(
                begin["live"] == end["live"] == revision
                and revision[0] == os.environ["EXPECTED_SHA"]
                and revision[1],
                "生产部署变化",
            )
            versions = [x for x in rows if x["name"] == "version"]
            require(
                {x["side"] for x in versions} == {"A", "B"}
                and all(x["match"] and [x["version"], x["deployment"]] == revision for x in versions),
                "入口版本不一致",
            )
            require(not any(x["name"] in ["error", "failed", "media-timeout"] for x in rows), "执行异常")
            result = (
                cycle(rows)
                if label == "cycle"
                else leave(rows, label)
                if probe == "close_probe"
                else mesh(rows, label)
            )
            print(f"- {label} 通过，{result}")
        except (ValueError, KeyError, IndexError, OSError, wave.Error, EOFError, TypeError) as e:
            failed = True
            print(f"- {label} 未通过，{e if type(e) is ValueError else '证据缺失或格式错误'}")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
