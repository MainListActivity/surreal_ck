#!/usr/bin/env python3
"""Record actual NSH controls in an isolated synthetic X11 window; never accesses a workspace."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import time

binary, out, revision, lang, mode, w, h = sys.argv[1:]
width, height = int(w), int(h)
assert lang in {"zh", "en"}
assert (width, height) in {(1180, 760), (800, 560), (1440, 900), (390, 844)}
extra = {"legacy": "Legacy", "unknown": "Unknown", "readonly": "ReadOnly",
         "rate": "RateLimited", "uncertain": "Uncertain", "expired": "Expired",
         "withdrawn": "Withdrawn", "cooldown": "DeclineWait"}
assert mode in {"creator", "recipient", *extra} and re.fullmatch(r"[0-9a-f]{40}", revision)
root = Path(out)
root.mkdir(parents=True, exist_ok=True)
tag = f"{lang}-{width}x{height}-{mode}"
log = root / (tag + ".log")

def need(ok, reason):
    if not ok:
        raise AssertionError(reason)

def wait(fn, label, seconds=12):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        answer = fn()
        if answer:
            return answer
        time.sleep(.12)
    raise AssertionError(label)

def run(*args):
    return subprocess.check_output([str(a) for a in args], text=True,
                                   stderr=subprocess.DEVNULL).strip()

def xd(*args):
    return run("xdotool", *args)

def lines():
    # The fixture app appends measurement and marker records asynchronously.
    # Read one snapshot; only LF-terminated records advance the line watermark.
    # A trailing fragment becomes observable on the next complete snapshot.
    return [row.decode(errors="replace") for row in log.read_bytes().split(b"\n")[:-1]]

def measurement(payload):
    values = tuple(map(float, payload.split(",")))
    need(len(values) == 4 and all(map(math.isfinite, values)),
         "Invalid complete geometry record")
    return values

def contains(outer, inner):
    x, y, w, h = inner
    l, t, width, height = outer
    return w > 0 and h > 0 and x >= l-.8 and y >= t-.8 and x+w <= l+width+.8 and y+h <= t+height+.8

with tempfile.TemporaryDirectory(prefix="reinvite-panel-") as home:
    runtime = Path(home) / "runtime"
    runtime.mkdir(mode=0o700)
    env = {"HOME": home, "PATH": os.environ["PATH"], "DISPLAY": os.environ["DISPLAY"],
           "XAUTHORITY": os.environ["XAUTHORITY"], "XDG_RUNTIME_DIR": str(runtime),
           "LANG": "C.UTF-8", "GDK_BACKEND": "x11", "GDK_SCALE": "1", "GDK_DPI_SCALE": "1",
           "GSETTINGS_BACKEND": "memory", "GTK_USE_PORTAL": "0", "NO_AT_BRIDGE": "1"}
    with (root / (tag + "-wm.log")).open("wb") as wf, log.open("wb") as lf:
        wm = subprocess.Popen(["openbox", "--sm-disable"], env=env, stdout=wf, stderr=wf)
        app = None
        wid = None
        try:
            def wm_ready():
                value = run("xprop", "-root", "_NET_SUPPORTING_WM_CHECK")
                match = re.search(r"0x[0-9a-fA-F]+", value)
                if not match:
                    return False
                try:
                    return "Openbox" in run("xprop", "-id", match.group(), "_NET_WM_NAME")
                except subprocess.CalledProcessError:
                    return False
            wait(wm_ready, "Isolated window manager not active")
            args = [binary, "--group-reinvite-fixture", "--low-window-fixture"]
            if lang == "en":
                args.append("--en")
            if mode == "recipient":
                args.append("--recipient")
            if mode in extra:
                args.append("--case=" + mode)
            app = subprocess.Popen(args, env=env, stdout=lf, stderr=lf)
            def find():
                need(app.poll() is None, "Native fixture exited before its window")
                try:
                    return xd("search", "--onlyvisible", "--all", "--pid", app.pid,
                              "--name", "^吉吉群邀请").splitlines()[0]
                except (IndexError, subprocess.CalledProcessError):
                    return None
            wid = wait(find, "Missing fixture window")
            need(int(xd("getwindowpid", wid)) == app.pid, "Wrong process window")
            xd("windowsize", wid, width, height)
            def dimensions():
                report = run("xwininfo", "-id", wid)
                return tuple(int(re.search(rf"{key}:\s*(\d+)", report).group(1)) for key in ("Width", "Height"))
            wait(lambda: dimensions() == (width, height), "Client area has wrong size")
            xd("windowraise", wid)
            run("timeout", "8s", "xdotool", "windowactivate", "--sync", wid)

            def latest(kind):
                values = [s.split("=", 1)[1] for s in lines() if s.startswith("reinvite-fixture:"+kind+"=")]
                return values[-1] if values else None
            def active():
                return (latest("lifecycle") == "active" and xd("getactivewindow") == wid
                        and xd("getwindowfocus") == wid and dimensions() == (width, height))
            def state(name):
                wait(lambda: latest("view") == name, "Expected actual rendered state " + name)
            def bounds(tag):
                first = len(lines())
                prefix = f"low-window:bounds:reinvite-{tag}:{width}x{height}:"
                def sample():
                    rows = [measurement(row[len(prefix):]) for row in lines()[first:]
                            if row.startswith(prefix)]
                    if len(rows) >= 3 and rows[-3:] == [rows[-1]]*3 and min(rows[-1][2:]) > 0:
                        return rows[-1]
                    return None
                return wait(sample, "Missing settled actual geometry "+tag)
            def reveal(tag, button=False):
                clip = bounds("scroll")
                need(contains((0, 0, width, height), clip), "Scroll area exceeds window")
                for _ in range(10):
                    rect = bounds(tag)
                    if contains(clip, rect):
                        if button:
                            need(rect[3] >= 43.2, "Action smaller than 44px")
                        return rect
                    x, y, w, h = clip
                    xd("mousemove", "--window", wid, round(x+w/2), round(y+h/2))
                    xd("click", "--repeat", 2, 4 if rect[1] < y else 5)
                raise AssertionError("Scrolling could not reveal "+tag)
            def click(tag):
                rect = reveal(tag, button=True)
                wait(active, "Focus lost before click")
                need(bounds(tag) == rect, "Target moved before physical click: "+tag)
                need(contains(bounds("scroll"), rect) and active(), "Target clipped or window changed")
                x, y, w, h = rect
                center = (round(x+w/2), round(y+h/2))
                print(f"physical-click {lang} {mode} {width}x{height} {tag} {rect} center={center}", flush=True)
                xd("mousemove", "--window", wid, *center)
                xd("click", 1)  # An individual action is never retried.
            def intent_count(action):
                return lines().count("reinvite-fixture:explicit-action:"+action)
            def capture(scene, expected, controls):
                state(expected)
                wait(active, "Cannot capture an inactive window")
                # Move the pointer away from every control before settling the original.
                xd("mousemove", "--window", wid, 3, 3)
                geometry = {name: reveal(name, button=name != "note") for name in ("note", *controls)}
                clip = bounds("scroll")
                for name, rect in geometry.items():
                    need(contains(clip, rect) and rect == bounds(name), "Cannot see whole field "+name)
                xd("mousemove", "--window", wid, 3, 3)
                previous = [None]
                def original():
                    need(active() and latest("view") == expected, "Window or state changed before screenshot")
                    path = Path(home) / "original.png"
                    subprocess.run(["import", "-window", wid, str(path)], check=True)
                    raw = path.read_bytes()
                    need(raw[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack(">II", raw[16:24]) == (width, height),
                         "Original image size differs from requested client")
                    rgb = subprocess.check_output(["convert", str(path), "-alpha", "off", "-colorspace", "sRGB",
                                                  "-depth", "8", "rgb:-"])
                    need(len(rgb) == width*height*3, "Unexpected pixel buffer")
                    def pixel(x, y):
                        at = (int(y)*width+int(x))*3
                        return tuple(rgb[at:at+3])
                    def near(v, color):
                        return all(abs(a-b) <= 4 for a, b in zip(v, color))
                    valid = all(near(pixel(x, 9), (255, 231, 162)) for x in (6, width-7))
                    for name, (x, y, w, h) in geometry.items():
                        dark = 0
                        for yy in range(max(0, int(y)+1), min(height, int(y+h))):
                            for xx in range(max(0, int(x)+1), min(width, int(x+w))):
                                if max(pixel(xx, yy)) < 175:
                                    dark += 1
                                    if dark >= 8:
                                        break
                            if dark >= 8:
                                break
                        valid &= dark >= 8
                        if name != "note":
                            valid &= near(pixel(x+w-8, y+h/2), (255, 218, 70))
                    ink = hashlib.sha256(rgb).hexdigest()
                    stable = valid and previous[0] == ink
                    previous[0] = ink if valid else None
                    return (raw, ink) if stable else None
                raw, ink = wait(original, "Required visible ink/button fill did not stabilize: "+scene)
                filename = f"{tag}-{scene}.png"
                (root / filename).write_bytes(raw)
                row = {"file": filename, "revision": revision, "language": lang, "roleOrCase": mode,
                       "state": expected, "viewport": [width, height], "active": True, "synthetic": True,
                       "network": False, "dpr": 1, "geometry": geometry, "bytes": len(raw),
                       "sha256": hashlib.sha256(raw).hexdigest(), "rgbSha256": ink}
                with (root/"manifest.jsonl").open("a") as m:
                    print(json.dumps(row), file=m)

            if mode == "creator":
                capture("before", "Declined", ["invite"])
                click("invite")
                capture("prior-decline", "AskAgain", ["cancel", "confirm"])
                click("cancel")
                state("Declined")
                need(intent_count("Invite") == 0, "Cancelling sent an invitation")
                click("invite"); state("AskAgain"); click("confirm")
                capture("request-recorded", "Recorded", ["refresh"])
                need(intent_count("Invite") == 1, "Invitation was not requested exactly once")
                click("refresh")
                capture("awaiting-person", "Pending", ["withdraw"])
                click("withdraw"); state("Recorded"); click("refresh")
                capture("withdrawn-wait", "WithdrawWait", ["refresh"])
                need(intent_count("Invite") == intent_count("Withdraw") == 1, "Wrong target/action count")
            elif mode == "recipient":
                capture("must-choose", "Incoming", ["join", "decline"])
                need(intent_count("Join") == 0, "The fixture joined without consent")
                click("join")
                capture("request-recorded", "Recorded", ["refresh"])
                click("refresh")
                capture("joined-seat", "Accepted", ["refresh"])
                need(intent_count("Join") == 1 and intent_count("Decline") == 0, "Wrong personal action count")
            else:
                if mode in {"rate", "uncertain"}:
                    state("Unavailable"); click("invite")
                controls = ["invite"] if mode in {"expired", "withdrawn"} else ["refresh"]
                capture("result", extra[mode], controls)
                need(intent_count("Invite") == int(mode in {"rate", "uncertain"}), "Unexpected invitation")
                if (width, height) in {(1180, 760), (800, 560), (1440, 900)}:
                    # Additional desktop cases only. Keep the original 80
                    # scenes and their original assertions unchanged. Verify
                    # the visible next step is a real physical action, not
                    # simply the presence of a text label.
                    if mode in {"expired", "withdrawn"}:
                        click("invite")
                        state("Recorded")
                        need(intent_count("Invite") == 1, "Expired/withdrawn must request exactly one invitation")
                    click("refresh")
                    mark = "reinvite-fixture:read:Some(Invite)" if mode in {"rate", "uncertain", "expired", "withdrawn"} else "reinvite-fixture:read:None"
                    wait(lambda: lines().count(mark) == 1, "One physical refresh must read back the exact local intent")
                    expected_after = {"expired": "Pending", "withdrawn": "Pending", "rate": "Unavailable"}.get(mode, extra[mode])
                    state(expected_after)
                    need(intent_count("Invite") == int(mode in {"rate", "uncertain", "expired", "withdrawn"}), "Unexpected automatic invite")
                    for action in ("Join", "Decline", "Withdraw"):
                        need(intent_count(action) == 0, "A negative-state check must not act for someone else")
        except Exception:
            # Preserve the literal failed state before closing the app, but never
            # capture another window, an unverified PID or an inactive surface.
            try:
                if app and wid and app.poll() is None and int(xd("getwindowpid", wid)) == app.pid and active():
                    failure = root / "failures"
                    failure.mkdir(exist_ok=True)
                    scratch = Path(home) / "failed-original.png"
                    subprocess.run(["import", "-window", wid, str(scratch)], check=True, timeout=5)
                    raw = scratch.read_bytes()
                    if active() and int(xd("getwindowpid", wid)) == app.pid and raw.startswith(b"\x89PNG\r\n\x1a\n") and struct.unpack(">II", raw[16:24]) == (width, height):
                        path = failure/(tag+".png")
                        path.write_bytes(raw)
                        (failure/(tag+".json")).write_text(json.dumps({"file": path.name,
                            "revision": revision, "viewport": [width, height], "synthetic": True,
                            "active": True, "samePid": True, "state": latest("view"),
                            "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}))
            except (NameError, OSError, ValueError, subprocess.SubprocessError, struct.error) as capture_error:
                print("Failure frame unavailable:", type(capture_error).__name__, file=sys.stderr)
            raise
        finally:
            for proc in (app, wm):
                if proc is not None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=4)
                    except subprocess.TimeoutExpired:
                        proc.kill(); proc.wait()
