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
from close_probe import enter, events, guest_name, live, lobby, mark
from meeting_audio import rate, save, score, signal
from playwright.sync_api import sync_playwright

root = Path(os.environ["RUNNER_TEMP"])
pages = {}
nonce = "46532567"


def wait(ms):
    pages["A"].wait_for_timeout(ms)


def tick():
    return round(time.time() * 1000)


def err(stage, e):
    mark(
        "error",
        stage=stage,
        kind=type(e).__name__,
        lines=[
            x.lineno
            for x in traceback.extract_tb(e.__traceback__)
            if x.filename.endswith(("live.py", "close_probe.py"))
        ],
    )


def launch(pw, k):
    _, tone = signal(k[-1].lower(), nonce)
    wav = root / (k + ".wav")
    role = k[-1].lower()
    raw = tone
    voice = Path(os.environ["RUNNER_TEMP"]) / "spoken.wav"
    phrase = (
        "Alpha station, one two three, northern river, signal from alpha. Four seven six."
        if role == "a"
        else "Bravo calling, eight nine five, southern ocean, signal from bravo. Two zero three."
    )
    subprocess.run(
        [
            "espeak-ng",
            "-v",
            "en-us" if role == "a" else "en-gb",
            "-s",
            "155",
            "-w",
            str(voice),
            phrase,
        ],
        check=True,
    )
    with wave.open(str(voice)) as f:
        speech = np.frombuffer(f.readframes(f.getnframes()), dtype="<i2").astype(float)
        speech = np.interp(
            np.arange(len(raw)) * f.getframerate() / rate,
            np.arange(len(speech)),
            speech,
            right=0,
        )
    envelope = 0.25 + 0.65 * np.minimum(
        1,
        np.convolve(abs(speech[::48]), np.ones(30) / 30, mode="same").repeat(48) / 1500,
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
    ctx = b.new_context(
        locale="zh-CN", service_workers="allow", viewport={"width": 1420, "height": 950}
    )
    ctx.grant_permissions(["microphone", "camera"], origin="https://l.maplayer.top")
    page = ctx.new_page()
    page.set_default_timeout(18000)
    page.on("dialog", lambda d: d.accept() if d.type == "confirm" else d.dismiss())

    def wire(ws):
        def sent(x):
            if isinstance(x, str):
                x = x.encode()
            for op in [
                "renew",
                "join",
                "post_offer",
                "post_answer",
                "poll_answers",
                "poll_offers",
            ]:
                if ("fn::meeting_" + op + "(").encode() in x or (
                    "meeting_call('" + op + "'"
                ).encode() in x:
                    mark("wire", side=k, op=op)
                    break

        ws.on("framesent", sent)

    if k.startswith("S"):
        def on_response(res):
            if "/api/meeting/sfu/rooms/" not in res.url: return
            op = res.url.split("?")[0].split("/")[-1]
            if op not in ("credentials", "participants"): return
            mark("sfu-http", side=k, op=op, status=res.status)
            if not res.ok or res.request.method != "GET" or op != "participants": return
            try:
                rows = [v for v in res.json() if not v.get("revoked")]
                mark("names", count=len(rows), **{x:sum(v.get("name")=="合成"+x+"-"+os.environ["MEETING_PAIR"] for v in rows) for x in "AB"})
            except Exception:
                mark("names-unavailable")
        page.on("response", on_response)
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
                score=score(raw[-rate * 7 :], k[-1].lower(), nonce),
            )


def routes():
    return {
        k: p.get_by_test_id("meeting-peer").evaluate_all(
            """els=>els.map(el=>{const v=el.querySelector('video');return [el.dataset.status,v?.videoWidth||0,v?.currentTime||0,!!el.querySelector('audio')]})"""
        )
        for k, p in pages.items()
    }


def mesh():
    label = "mesh"
    a, b = pages["A"], pages["B"]
    for k, p in [("A", a), ("B", b)]:
        lobby(p, k)
    a.get_by_test_id("meeting-create").click()

    def join(p):
        for key in ("prejoin-mic",):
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
        p.locator("[data-testid=meeting-peer][data-status=direct]").wait_for(
            timeout=36000
        )
        for device in ("mic",):
            btn = p.get_by_test_id("room-" + device)
            if "on" not in (btn.get_attribute("class") or "").split():
                btn.click()


def button(el, name):
    return el.get_by_role("button", name=name, exact=True)


def private(p, k):
    lobby(p, k)
    p.locator(".private-entry summary").click()
    p.locator(".private-entry button").click(timeout=30000)
    r = p.get_by_test_id("private-meeting")
    r.wait_for()
    return r


def sfu():
    a, b = pages["SA"], pages["SB"]
    host = private(a, "A")
    host.locator("input[type=number]").fill("2")
    button(host, "创建私有大会").click()
    state = "p[aria-live=polite]"
    host.locator(state).filter(has_text="已连接 · 私有媒体").wait_for(timeout=35000)
    room = (
        host.locator("form span")
        .filter(has_text="大会编号：")
        .inner_text()
        .split("：")[-1]
        .strip()
    )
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
        r = private(b, "B")
        r.locator("input[autocomplete=off]").fill(room)
        button(r, "加入大会").click()
        r.locator(state).filter(has_text="已连接 · 私有媒体").wait_for(timeout=35000)
        return r

    def publish(r):
        if not button(r, "关闭麦克风").is_visible():
            button(r, "开启麦克风").click()
        button(r, "关闭麦克风").wait_for()

        host.locator(".media audio").first.wait_for(state="attached", timeout=30000)
        if button(host, "开启声音").is_visible():
            button(host, "开启声音").click()

    def check(r):
        mark(
            "access",
            listener=r.locator(state).filter(has_text="只听").is_visible(),
            controls=r.get_by_role(
                "button", name=re.compile("^(开启|关闭)(麦克风|摄像头)$")
            ).count(),
            audio=host.locator(".media audio").count(),
            video=host.locator(".media video").evaluate_all(
                "vs=>vs.map(v=>[v.videoWidth,v.currentTime])"
            ),
        )

    invite()
    stop.wait_for()
    r = guest()
    publish(r)

    button(host, "开启麦克风").click()
    button(host, "关闭麦克风").wait_for()
    r.locator(".media audio").first.wait_for(state="attached", timeout=30000)
    if button(r, "开启声音").is_visible():
        button(r, "开启声音").click()

    def exercise(phase):
        rows = host.locator("ul li").filter(has=button(a,"停止发言"))
        mark("display",phase=phase,guest=rows.filter(has_text="合成B-"+os.environ["MEETING_PAIR"]).count(),rows=rows.count())
        mark("stop", phase=phase)
        stop.click()
        host.get_by_text("已停止对方发言。", exact=True).first.wait_for(timeout=20000)
        mark("confirmed", phase=phase)
        wait(6500)
        check(r)
        button(host, "允许发言").click()
        button(r, "开启麦克风").wait_for(timeout=35000)
        wait(3000)
        mark("manual-mic", phase=phase, prior=host.locator(".media audio").count())
        button(r, "开启麦克风").click()
        button(r, "关闭麦克风").wait_for(timeout=30000)
        host.locator(".media audio").first.wait_for(state="attached", timeout=30000)
        mark("resumed", phase=phase)

    return exercise


def chat(phase):
    for sender, receiver in [("A", "B"), ("B", "A")]:
        msg = "合成消息-" + phase + sender + "-" + str(tick())
        box = pages[sender].get_by_test_id("meeting-chat-input")
        box.fill(msg, timeout=7000)
        box.press("Enter")
        pages[receiver].get_by_test_id("meeting-chat").get_by_text(
            msg, exact=False
        ).first.wait_for(timeout=8000)
        mark("received-chat", phase=phase, side=receiver)


script = """()=>{
 const view=()=> {
  let body=document.body.innerText, t=x=>document.querySelector('[data-testid="'+x+'"]')
  const peers=t('meeting-members')
  return {room:!!t("meeting-room"),private:!!t("private-meeting")?.querySelector(".controls"),
    roster:peers?.children.length??0, route:t("meeting-peer")?.dataset.status??'',
    a:peers?.innerText.includes('合成A-')??false,b:peers?.innerText.includes('合成B-')??false,
    invited:t('private-meeting')?.querySelectorAll('li button.danger,li button').length??0,
    reconnect:/正在重新连接|正在自动重连/.test(body),reload:/刷新页面|重新加载|请刷新|刷新后生效|需要刷新/.test(body),
    audio:[...document.querySelectorAll('audio')].map(a=>[a.paused,a.muted,a.readyState]),
    nav:performance.timeOrigin}
 }
 window.__changes=[];let last
 const read=()=>{let state=view(), sig=JSON.stringify(state);if(sig!==last){last=sig;window.__changes.push({t:Date.now(),state})}}
 read(); setInterval(read,250)
}"""


def sample():
    for k, p in pages.items():
        try:
            rows = p.evaluate("()=>window.__changes?.splice(0)??null")
            if rows is None:
                mark("document-lost", side=k)
            elif rows:
                mark("state", side=k, rows=rows)
        except Exception as e:
            err("sample-" + k, e)


def witness(caps, phase):
    ok = True
    for key,other in [("SA","b"),("SB","a")]:
        proc,path = caps[key]
        with path.open("rb") as f:
            f.seek(-14*rate,2)
            values = score(np.frombuffer(f.read(),dtype="<i2"),key[-1].lower(),nonce)
        mark("witness",side=key,phase=phase,score=values)
        ok = ok and proc.poll() is None and values[other][1] >= .75
    return ok

def monitor():
    initial = live()
    assert initial[0]=="78825a74a2aac855d820aa78b65a437935a6da7a"
    os.environ["EXPECTED_SHA"] = initial[0]
    mark("start", version=initial)
    caps = {k: capture(k, "release") for k in pages}
    try:
        mesh()
        mark("mesh-ready")
        stop = sfu()
        mark("sfu-ready")
        for k, p in pages.items():
            p.on("domcontentloaded", lambda *_, key=k: mark("navigation", side=key))
            p.on("pageerror", lambda *_, key=k: mark("pageerror", side=key))
            p.on("close", lambda *_, key=k: mark("closed", side=key))
            p.evaluate(script)
        sample()
        wait(11000)
        for phase in ["before", "after"]:
            try:
                chat(phase)
            except Exception as e:
                err("chat-" + phase, e)
            if phase == "before" and live() != initial:
                mark("switched-before-ready")
                raise RuntimeError()
            try:
                if not witness(caps, phase) and phase == "after":
                    mark("lost-before-control")
                    wait(12000)
                    if not witness(caps,"retry-before-stop"):
                        mark("recovery-intervention")
                        stop("recovery")
                        wait(12000)
                        witness(caps,"recovered")
                stop(phase)
            except Exception as e:
                err("control-" + phase, e)
            wait(12000)
            sample()
            if phase == "after":
                break
            if live() != initial:
                mark("switched-during-controls")
                raise RuntimeError()
            if not witness(caps,"ready"):
                wait(10000)
                assert witness(caps,"ready-retry")
            assert not any(e["name"]=="error" for e in events)
            mark("ready-for-natural-deploy")
            (root/"audio-ready").touch()
            deadline = time.monotonic() + 105 * 60
            last = tick()
            changed = None
            while time.monotonic() < deadline:
                time.sleep(3)
                sample()
                if tick() - last < 8500:
                    continue
                last = tick()
                try:
                    version = live()
                except Exception as e:
                    err("version", e)
                    continue
                mark("live", version=version)
                if version != initial:
                    if changed == version:
                        break
                    changed = version
                else:
                    changed = None
            else:
                mark("no-natural-release")
                raise TimeoutError()
            mark("pages-switched", version=changed)
            for _ in range(20):
                time.sleep(3)
                sample()
            mark("stable-after", version=live())
        wait(10000)
        sample()
    finally:
        finish(caps)
        for k in ("A", "SA"):
            try:
                end = (
                    pages[k].get_by_test_id("room-end")
                    if k == "A"
                    else button(pages[k].get_by_test_id("private-meeting"), "结束大会")
                )
                if end.is_visible():
                    end.click(timeout=6000)
                    end.wait_for(state="hidden", timeout=10000)
            except Exception as e:
                err("cleanup-" + k, e)


with sync_playwright() as pw:
    browsers = []
    try:
        for k in ["A", "B", "SA", "SB"]:
            browsers.append(launch(pw, k))
        monitor()
    except Exception as e:
        err("run", e)
    finally:
        for b in browsers:
            b.close()
if any(e["name"] == "error" for e in events):
    sys.exit(1)
