import hashlib
import os
import re
import subprocess
import sys
import time
import traceback
import wave
from pathlib import Path

import numpy as np
import recovery_trace
from playwright.sync_api import sync_playwright

from close_probe import enter, events, guest_name, live, lobby, mark, stable
from meeting_audio import rate, save, score, signal

root = Path(os.environ["RUNNER_TEMP"])
pages = {}
nonce = "46532567"
expiry_mode = os.getenv("EXPIRY_MODE")
cross = os.getenv("CROSS_RELEASE") == "1"


def wait(ms):
    pages["A"].wait_for_timeout(ms)


def tick():
    return round(time.time() * 1000)


def err(stage, e):
    print("failure", stage, type(e).__name__, [x.lineno for x in traceback.extract_tb(e.__traceback__)], flush=True)
    mark(
        "error",
        stage=stage,
        kind=type(e).__name__,
        lines=[
            x.lineno
            for x in traceback.extract_tb(e.__traceback__)
            if x.filename.endswith(("combined_probe.py", "close_probe.py", "expiry.py", "isolated.py"))
        ],
    )


def launch(pw, k):
    _, tone = signal(k.lower(), nonce)
    wav = root / (k + ".wav")
    role = k.lower()
    raw = tone
    voice = Path(os.environ["RUNNER_TEMP"]) / "spoken.wav"
    phrase = (
        "Alpha station, one two three, northern river, signal from alpha. Four seven six."
        if role == "a"
        else "Bravo calling, eight nine five, southern ocean, signal from bravo. Two zero three."
    )
    subprocess.run(
        ["espeak-ng", "-v", "en-us" if role == "a" else "en-gb", "-s", "155", "-w", str(voice), phrase],
        check=True,
    )
    with wave.open(str(voice)) as f:
        speech = np.frombuffer(f.readframes(f.getnframes()), dtype="<i2").astype(float)
        speech = np.interp(np.arange(len(raw)) * f.getframerate() / rate, np.arange(len(speech)), speech, right=0)
    envelope = 0.25 + 0.65 * np.minimum(
        1, np.convolve(abs(speech[::48]), np.ones(30) / 30, mode="same").repeat(48) / 1500
    )
    raw = np.clip(speech * 0.63 + raw * 0.52 * envelope, -31000, 31000).astype("<i2")
    save(wav, np.tile(raw, 10))
    script = root / ("chrome-" + k)
    script.write_text(
        "#!/bin/bash\nset -e\necho $$ | sudo tee /sys/fs/cgroup/meeting-"
        + k
        + '/cgroup.procs >/dev/null\nexec /usr/bin/google-chrome "$@"\n'
    )
    script.chmod(0o700)
    b = pw.chromium.launch(
        executable_path=str(script),
        headless=False,
        env={**os.environ, "PULSE_SINK": "speaker" + k},
        args=[
            "--use-fake-device-for-media-stream",
            "--use-file-for-fake-audio-capture=" + str(wav),
            "--no-first-run",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
            "--autoplay-policy=no-user-gesture-required",
        ],
    )
    ctx = b.new_context(locale="zh-CN", service_workers="allow", viewport={"width": 1420, "height": 950})
    ctx.grant_permissions(["microphone", "camera"], origin="https://l.maplayer.top")
    page = ctx.new_page()
    page.set_default_timeout(18000)
    page.on("dialog", lambda d: d.accept() if d.type == "confirm" else d.dismiss())

    def wire(ws):
        def sent(x):
            if isinstance(x, str):
                x = x.encode()
            for op in ["renew", "join", "post_offer", "post_answer", "poll_answers", "poll_offers"]:
                if ("fn::meeting_" + op + "(").encode() in x or ("meeting_call('" + op + "'").encode() in x:
                    mark("wire", side=k, op=op)
                    break

        ws.on("framesent", sent)

    page.on("websocket", wire)
    pages[k] = page
    return b


def capture(k, label):
    path = root / (label + k + ".raw")
    with path.open("wb") as f:
        proc = subprocess.Popen(
            [
                "parec",
                "--device=speaker" + k + ".monitor",
                "--latency-msec=40",
                "--channels=1",
                "--rate=48000",
                "--format=s16le",
                "--raw",
            ],
            stdout=f,
        )
    mark("record", label=label, side=k)
    return proc, path


def finish(captures):
    mark("record-end", files=[path.stem for proc, path in captures.values()])
    for proc, path in captures.values():
        proc.terminate()
    for k, (proc, path) in captures.items():
        proc.wait(timeout=5)
        raw = np.fromfile(path, dtype="<i2")
        save(Path(path.stem + ".wav"), raw)
        if len(raw) > rate * 5:
            mark(
                "audio",
                file=path.stem,
                seconds=round(len(raw) / rate, 3),
                score=score(raw[-rate * 7 :], k.lower(), nonce),
            )


def routes():
    return {
        k: p.get_by_test_id("meeting-peer").evaluate_all(
            """els=>els.map(el=>{const v=el.querySelector('video');return [el.dataset.status,v?.videoWidth||0,v?.currentTime||0,!!el.querySelector('audio')]})"""
        )
        for k, p in pages.items()
    }


def rule(block, k, what):
    args = ["-m", "cgroup", "--path", "meeting-" + k] + what + ["-j", "DROP"]
    for exe in ["iptables", "ip6tables"]:
        subprocess.run(
            ["sudo", exe, "-w", "3", "-I" if block else "-D", "OUTPUT", *args],
            check=block,
            stderr=subprocess.DEVNULL,
        )


def meeting(label, relay):
    a, b = pages.values()
    for k, p in pages.items():
        lobby(p, k)
        p.evaluate(recovery_trace.INSTALL)
    start = len(events)
    a.get_by_test_id("meeting-create").click()

    def join(p):
        for key in ("prejoin-mic", "prejoin-camera"):
            btn = p.get_by_test_id(key)
            btn.wait_for()
            if "on" not in (btn.get_attribute("class") or "").split():
                btn.click()
            wait(800)
        return enter(p)

    code = join(a)
    a.locator("aside.side > button").first.click()
    a.locator(".invite-box label").filter(has_text=guest_name).locator("input").check()
    a.locator(".invite-box button.primary").click()
    a.locator(".invite-box").wait_for(state="hidden")
    b.get_by_test_id("meeting-code-input").fill(code)
    b.get_by_test_id("meeting-join").click()
    assert join(b) == code
    mark("joined", room=hashlib.sha256(code.encode()).hexdigest()[:12], label=label)
    for p in (a, b):
        p.locator("[data-testid=meeting-peer][data-status=direct]").wait_for(timeout=36000)
        for device in ("mic", "camera"):
            btn = p.get_by_test_id("room-" + device)
            if "on" not in (btn.get_attribute("class") or "").split():
                btn.click()
    # Disconnect the answerer so the remaining offerer has a pending attempt during the outage.
    offer = next(x["side"] for x in events[start:] if x.get("op") == "post_offer")
    side = "A" if offer == "B" else "B"
    p = pages[side]
    # Start late in a steady lease for fresh-seat direct, early for same-seat recovery.
    base = {k: capture(k, label + "before") for k in pages}
    wait(9000)
    finish(base)
    end = time.time() + 48
    while time.time() < end:
        renew = [x["time"] for x in events[start:] if x.get("op") == "renew" and x["side"] == side]
        if len(renew) > 1 and renew[-1] - renew[-2] > 9000:
            break
        wait(100)
    if renew:
        wait(max(1, renew[-1] + (1100 if relay else 7850) - tick()))
    mark("pre", label=label, side=side, routes=routes(), age=tick() - renew[-1] if renew else None)
    high = ["-p", "udp", "--dport", "10000:65535"]
    caps = {}
    try:
        rule(True, side, [])
        rule(True, offer, ["-m", "addrtype", "--dst-type", "LOCAL", *high])
        p.context.set_offline(True)
        mark("offline", label=label)
        due = tick() + 40000
        wait(36200)
        caps = {k: capture(k, label) for k in pages}
        if relay:
            rule(True, side, ["-m", "addrtype", "--dst-type", "LOCAL", *high])
        wait(max(1, due - tick()))
    finally:
        rule(False, offer, ["-m", "addrtype", "--dst-type", "LOCAL", *high])
        mark("unblock", label=label)
        rule(False, side, [])
        p.context.set_offline(False)
        mark("online", label=label)
    try:
        seen = 0
        until = time.time() + 55
        last = None
        while time.time() < until:
            r = routes()
            state = str([v[0][0] if v else "-" for v in r.values()])
            if state != last:
                mark("transition", label=label, routes=r)
                last = state
            if all(v and v[0][0] in ["direct", "relay"] and v[0][3] for v in r.values()):
                if not seen:
                    seen = time.time()
                if time.time() - seen > 10:
                    break
            else:
                seen = 0
            wait(250)
        mark("post", label=label, routes=routes())
    finally:
        finish(caps)
        recovery_trace.report(label, events[start:], pages)


def cleanup():
    a, b = pages.values()
    for k in pages:
        rule(False, k, ["-m", "addrtype", "--dst-type", "LOCAL", "-p", "udp", "--dport", "10000:65535"])
    if a.get_by_test_id("room-end").is_visible():
        a.get_by_test_id("room-end").click()
        a.get_by_test_id("meeting-finished").wait_for()
    if b.get_by_test_id("room-leave").is_visible() and not a.get_by_test_id("meeting-finished").is_visible():
        b.get_by_test_id("room-leave").click()
    wait(2200)


def button(el, name):
    return el.get_by_role("button", name=name, exact=True)


def private(p, k):
    if expiry_mode and os.getenv("LOCAL_FIXTURE"):
        import isolated
        isolated.prepare(p, k)
    else:
        lobby(p, k)
        p.locator(".private-entry summary").click()
        p.locator(".private-entry button").click(timeout=30000)
    if expiry_mode:
        import expiry
        p.evaluate(expiry.INSTALL, expiry_mode == "relay")
    r = p.get_by_test_id("private-meeting")
    r.wait_for()
    return r


def observe_release(host, guest):
    button(host, "开启麦克风").click()
    button(host, "关闭麦克风").wait_for()
    guest.locator(".media audio").first.wait_for(state="attached")
    if button(guest, "开启声音").is_visible():
        button(guest, "开启声音").click()
    wait(3000)
    for panel in (host, guest):
        panel.evaluate("""root => {
          const state = {off: 0, warning: 0};
          window.__releaseState = state;
          let on = true, warned = false;
          function read() {
            const active = [...root.querySelectorAll("button")].some(b =>
              (b.getAttribute("aria-label") || b.textContent).trim() === "关闭麦克风");
            const warning = [...root.querySelectorAll('[role="status"]')].some(p =>
              /发言授权已撤回|发言授权已到期|暂时无法确认发言授权/.test(p.textContent));
            if (on && !active) state.off++;
            if (!warned && warning) state.warning++;
            on = active;
            warned = warning;
          }
          new MutationObserver(read).observe(root, {subtree:true, childList:true, characterData:true, attributes:true});
          read();
        }""")
    caps = {key: capture(key, "release") for key in "AB"}
    try:
        wait(9000)
        for key, (proc, path) in caps.items():
            with path.open("rb") as f:
                f.seek(-14 * rate, 2)
                data = np.frombuffer(f.read(), dtype="<i2")
            other = "b" if key == "A" else "a"
            assert proc.poll() is None and score(data, key.lower(), nonce)[other][1] >= 0.75
        baseline = live()
        assert baseline[0] == os.environ["EXPECTED_SHA"] and baseline[1]
        # Sample offsets on both sound cards at each version boundary. No
        # assumption that either oscillator agrees with UTC over a long run.
        def anchor(name):
            samples = {}
            for key, (proc, path) in caps.items():
                assert proc.poll() is None
                samples[key] = path.stat().st_size // 2
            mark(name, live=current, samples=samples, mono=time.monotonic_ns() // 1_000_000)

        current = baseline
        anchor("release-ready")
        deadline = time.monotonic() + 105 * 60
        changed = False
        while time.monotonic() < deadline:
            wait(10000)
            current = live()
            if not changed and current != baseline:
                changed = True
                deadline = time.monotonic() + 61
                anchor("release-change")
            else:
                anchor("release-progress")
        current = live()
        anchor("release-final")
        for key, panel in zip("AB", (host, guest)):
            off, warning = panel.evaluate("() => [window.__releaseState.off, window.__releaseState.warning]")
            print("release-state", key, "mic-off", int(off), "notice", int(warning), flush=True)
            mark("release-state", side=key, off=int(off), warning=int(warning))
        mark("release-end", live=current, publishing=all(button(r, "关闭麦克风").is_visible() for r in (host, guest)))
    finally:
        finish(caps)


def stop_test():
    a, b = pages.values()
    guest_panel = private(b, "B") if expiry_mode else None
    host = private(a, "A")
    host.locator("input[type=number]").fill("2")
    button(host, "创建私有大会").click()
    state = "p[aria-live=polite]"
    host.locator(state).filter(has_text="已连接 · 私有媒体").wait_for(timeout=35000)
    room = host.locator("form span").filter(has_text="大会编号：").inner_text().split("：")[-1].strip()
    assert room
    mark("private-created")
    stop = button(host, "停止发言")

    def invite():
        sel = host.locator("form select")
        member = sel.first.locator("option").filter(has_text=guest_name)
        sel.first.select_option(value=member.get_attribute("value"))
        sel.nth(1).select_option("speaker")
        button(host, "添加邀请").click()

    def guest():
        r = guest_panel or private(b, "B")
        r.locator("input[autocomplete=off]").fill(room)
        button(r, "加入大会").click()
        r.locator(state).filter(has_text="已连接 · 私有媒体").wait_for(timeout=35000)
        return r

    def publish(r):
        if not button(r, "关闭麦克风").is_visible():
            button(r, "开启麦克风").click()
        button(r, "关闭麦克风").wait_for()
        if not expiry_mode and button(r, "开启摄像头").is_visible():
            button(r, "开启摄像头").click()
        host.locator(".media audio").first.wait_for(state="attached", timeout=30000)
        if button(host, "开启声音").is_visible():
            button(host, "开启声音").click()

    def check(r):
        mark(
            "access",
            listener=r.locator(state).filter(has_text="只听").is_visible(),
            controls=r.get_by_role("button", name=re.compile("^(开启|关闭)(麦克风|摄像头)$")).count(),
            audio=host.locator(".media audio").count(),
            video=host.locator(".media video").evaluate_all("vs=>vs.map(v=>[v.videoWidth,v.currentTime])"),
        )

    invite()
    stop.wait_for()
    r = guest()
    publish(r)
    if expiry_mode:
        import expiry
        return expiry.run(host, r, expiry_mode, (pages, button, wait, capture, finish, rule, events))
    cap = {} if cross else {"A": capture("A", "cycle")}
    try:

        def silence(stage):
            check(r)
            mark("stop-click", stage=stage)
            stop.click()
            host.get_by_text("已停止对方发言。", exact=True).first.wait_for(timeout=16000)
            mark("stop-confirmed", stage=stage)
            wait(9500)
            check(r)

        wait(10000)
        silence(1)
        allow = button(host, "允许发言")
        allow.wait_for()
        mark("allow-click")
        allow.click()
        button(r, "开启麦克风").wait_for(timeout=30000)
        wait(1300)
        mark(
            "allowed",
            host=host.get_by_text("已允许对方发言。", exact=True).first.is_visible(),
            guest=r.get_by_text("主持人已允许你发言，请自己打开麦克风。", exact=True).first.is_visible(),
        )
        check(r)
        wait(9500)
        mark("before-mic", off=button(r, "开启麦克风").is_visible(), audio=host.locator(".media audio").count())
        mark("mic-click")
        button(r, "开启麦克风").click()
        button(r, "关闭麦克风").wait_for(timeout=30000)
        host.locator(".media audio").first.wait_for(state="attached", timeout=20000)
        if button(host, "开启声音").is_visible():
            button(host, "开启声音").click()
        mark("republished")
        wait(10500)
        if cross:
            observe_release(host, r)
        else:
            silence(2)
    finally:
        if cap:
            finish(cap)


def mesh_case(label, relay):
    try:
        meeting(label, relay)
    finally:
        try:
            cleanup()
        except Exception as e:
            err("cleanup", e)


def private_case():
    try:
        stop_test()
    finally:
        end = button(pages["A"].get_by_test_id("private-meeting"), "结束大会")
        if end.is_visible():
            end.click()
            end.wait_for(state="hidden")
            mark("private-ended")


with sync_playwright() as pw:
    browsers = []
    restricted = []
    # Restrict only the synthetic browser cgroups, leaving the SFU and TURN server untouched.
    turn_only = ["-p", "udp", "-m", "multiport", "!", "--dports", "53,3478"]
    try:
        for k in "AB":
            if expiry_mode == "relay":
                rule(True, k, turn_only)
                restricted.append(k)
            browsers.append(launch(pw, k))
        import rehearsal
        rehearsal.start_control(pw,root,capture)
        for i in range(0 if cross or expiry_mode else 6):
            label = ("relay" if i >= 3 else "direct") + str(i % 3 + 1)
            mark("begin", label=label)
            try:
                stable(label, lambda: mesh_case(label, i >= 3))
            except Exception as e:
                err(label, e)
        mark("private-start")
        try:
            if cross or (expiry_mode and os.getenv("LOCAL_FIXTURE")):
                private_case()
            else:
                stable("cycle", private_case)
        except Exception as e:
            err("private", e)
    except Exception as e:
        err("run", e)
    finally:
        import rehearsal
        rehearsal.cleanup()
        for browser in browsers:
            browser.close()
        for k in restricted:
            rule(False, k, turn_only)
if any(x["name"] == "error" for x in events):
    sys.exit(1)
