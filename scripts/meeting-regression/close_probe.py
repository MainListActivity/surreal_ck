import json
import os
import re
import subprocess
import sys
import tempfile
import time
import traceback
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

output = Path("close-events.json")
events = []


def mark(name, **values):
    events.append(dict(name=name, time=round(time.time() * 1000), **values))
    output.write_text(json.dumps(events))
    print(name, flush=True)


suffix = os.environ["MEETING_PAIR"]
if not re.fullmatch("[a-z0-9]{4,18}", suffix) or not __debug__:
    raise RuntimeError("Invalid QA pair or optimized Python")
slug = "jiji-real-" + suffix
accounts = {
    k: dict(
        email="qa-" + slug + "-" + k.lower() + "@qa.maplayer.top",
        password=os.environ.pop("MEETING_PASSWORD_" + k),
    )
    for k in "AB"
}
if not all(a["password"] for a in accounts.values()):
    raise RuntimeError("Missing synthetic credentials")
guest_name = re.compile(r"^\s*(?:合成B-" + suffix + "|" + re.escape(accounts["B"]["email"]) + r")\s*$", re.I)
url = "https://l.maplayer.top/w/" + slug + "-a/meeting"


def live():
    for attempt in range(3):
        try:
            data = json.loads(
                subprocess.check_output(
                    [
                        "curl",
                        "-4",
                        "-fsS",
                        "--max-time",
                        "12",
                        "https://l.maplayer.top/runtime-version.json?qa=" + str(time.time_ns()),
                    ],
                    stderr=subprocess.DEVNULL,
                )
            )
            assert re.fullmatch("[a-f0-9]{40}", data["sha"])
            return (data["sha"], str(data.get("deploymentId", "")))
        except Exception:
            if attempt == 2:
                raise


def stable(label, run):
    before = live()
    if before[0] != os.environ["EXPECTED_SHA"]:
        raise RuntimeError("Wrong production version")
    mark("start-version", case=label, live=before)
    try:
        run()
    finally:
        after = live()
        mark("end-version", case=label, live=after)
        if before != after:
            raise RuntimeError("Production changed")


def lobby(page, k):
    test = page.get_by_test_id
    page.goto(url, wait_until="domcontentloaded", timeout=90000)
    account = dict(email=accounts[k]["email"], password=accounts[k]["password"])

    def ensure_lobby():
        for _ in range(105):
            if page.url == url and test("meeting-code-input").is_visible():
                break
            if urlsplit(page.url).netloc == "l.maplayer.top":
                login = page.get_by_role("button", name="登录", exact=True)
                if login.count() == 1 and login.is_visible():
                    login.click()
            if (
                urlsplit(page.url).scheme == "https"
                and urlsplit(page.url).netloc == "auth.maplayer.top"
                and urlsplit(page.url).path == "/login/ck"
            ):
                if (
                    not page.locator('input[autocomplete="username"]:visible').count()
                    or not page.locator("input[type=password]:visible").count()
                ):
                    page.wait_for_timeout(500)
                    continue
                for sel, key in [
                    ('input[autocomplete="username"]', "email"),
                    ("input[type=password]", "password"),
                ]:
                    assert (
                        urlsplit(page.url).scheme == "https" and urlsplit(page.url).netloc == "auth.maplayer.top"
                    )
                    page.locator(sel + ":visible").fill(account[key])
                page.locator("button[type=submit]:visible").click()
                for _ in range(60):
                    if urlsplit(page.url).netloc != "auth.maplayer.top":
                        break
                    page.wait_for_timeout(500)
                continue
            page.wait_for_timeout(1000)
        assert page.url == url and test("meeting-code-input").is_visible()

    ensure_lobby()
    check_version(page, k)


def check_version(page, k):
    data = page.evaluate("async()=> (await fetch('/runtime-version.json',{cache:'no-store'})).json()")
    version = data["sha"]
    assert re.fullmatch("[a-f0-9]{40}", version)
    entry, match = page.evaluate("""async()=>{
      const src=document.querySelector('script[type=module][src*="/assets/main-"]').src;
      const html=await (await fetch("/",{cache:"no-store"})).text();
      return [new URL(src).pathname,html.includes(new URL(src).pathname)];
    }""")
    assert re.fullmatch(r"/assets/main-[a-zA-Z0-9_-]+[.]js", entry)
    mark(
        "version", side=k, deployment=str(data.get("deploymentId", "")), version=version, entry=entry, match=match
    )
    assert match and version == os.environ["EXPECTED_SHA"]


def enter(page):
    test = page.get_by_test_id
    test("prejoin-enter").click()
    test("meeting-room").wait_for(timeout=55000)
    return test("meeting-code").inner_text().split()[-1]


watch = """()=>{
 window.rows=[];
 let last;
 function read(){
   const labels=document.querySelector('[data-testid=meeting-members]');
   const notice=document.querySelector('[data-testid=meeting-absent]')?.innerText||'';
   const data={count:labels?.children.length??0,left:notice.includes('已离开'),
    reconnect:(notice+(labels?.innerText||'')).includes('正在重新连接'),
    route:document.querySelector('[data-testid=meeting-peer]')?.dataset.status||''};
   if(last!==JSON.stringify(data)){last=JSON.stringify(data);window.rows.push({...data,t:Date.now()})}
 }
 new MutationObserver(read).observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});
 read();setInterval(read,100)
}"""


def exercise(host, ctx, proc, mode):
    lobby(host, "A")
    anchor = ctx.pages[0]
    guest = ctx.new_page()
    lobby(guest, "B")
    host.get_by_test_id("meeting-create").click()
    code = enter(host)
    host.evaluate(watch)
    host.locator("aside.side > button").first.click()
    target = host.locator(".invite-box label").filter(has_text=guest_name)
    target.locator("input").check(timeout=30000)
    host.locator(".invite-box button.primary").click()
    host.locator(".invite-box").wait_for(state="hidden")
    guest.get_by_test_id("meeting-code-input").fill(code)
    guest.get_by_test_id("meeting-join").click()
    assert enter(guest) == code
    host.get_by_test_id("meeting-members").locator("li").nth(1).wait_for(timeout=35000)
    try:
        host.wait_for_function("()=>['direct','relay'].includes(window.rows.at(-1).route)", timeout=55000)
    except Exception:
        mark("media-timeout", mode=mode)
    host.wait_for_timeout(10000)
    if mode == "click":
        mark("refresh", state=host.evaluate("()=>window.rows.at(-1)"))
        guest.reload(wait_until="domcontentloaded", timeout=90000)
        guest.get_by_test_id("meeting-code-input").wait_for(timeout=45000)
        host.wait_for_timeout(8500)
        check_version(guest, "B")
        mark("refresh-grace", rows=host.evaluate("()=>window.rows"))
        restore = guest.get_by_test_id("meeting-restore-join")
        mark("restore", available=restore.is_visible())
        if restore.is_visible():
            restore.click()
        else:
            guest.get_by_test_id("meeting-code-input").fill(code)
            guest.get_by_test_id("meeting-join").click()
        assert enter(guest) == code
        host.get_by_test_id("meeting-members").locator("li").nth(1).wait_for(timeout=35000)
        try:
            host.wait_for_function("()=>['direct','relay'].includes(window.rows.at(-1).route)", timeout=55000)
        except Exception:
            mark("media-timeout", mode="refresh")
        host.wait_for_timeout(12000)
        mark(
            "refreshed",
            rows=host.evaluate("()=>window.rows"),
            guest_count=guest.get_by_test_id("meeting-members").locator("li").count(),
        )
    if mode == "last":
        anchor.close()

    def observed(response):
        if urlsplit(response.url).path == "/api/meeting/page-close":
            mark("close-response", status=response.status)

    guest.on("response", observed)
    guest.bring_to_front()
    assert len(ctx.pages) == (1 if mode == "last" else 2)
    worker = guest.evaluate(
        "async()=>!!navigator.serviceWorker && (await navigator.serviceWorker.getRegistrations()).some(r=>r.active?.state==='activated')"
    )
    mark("before", mode=mode, tabs=len(ctx.pages), worker=worker, state=host.evaluate("()=>window.rows.at(-1)"))
    if mode == "click":
        guest.get_by_test_id("room-leave").click(no_wait_after=True)
    try:
        guest.close()
    except Exception:
        if mode != "last":
            raise
    mark("closed", mode=mode)
    if mode == "last":
        try:
            proc.wait(timeout=6)
        except subprocess.TimeoutExpired:
            pass
        mark("process", exit=proc.poll())
    else:
        assert not anchor.is_closed() and proc.poll() is None
    try:
        host.wait_for_function("()=>window.rows.at(-1).count===1", timeout=80000)
    finally:
        mark("observed", mode=mode, rows=host.evaluate("()=>window.rows"), exit=proc.poll())
    host.wait_for_timeout((25000 if mode == "last" else 14000))
    mark("settled", mode=mode, rows=host.evaluate("()=>window.rows"), exit=proc.poll())
    if mode != "last":
        assert proc.poll() is None and not anchor.is_closed()
    if mode == "last":
        assert proc.poll() == 0
    before = next(x for x in reversed(events) if x["name"] == "before")
    assert before["state"]["count"] == 2
    rows = host.evaluate("()=>window.rows")
    elapsed = next(x["t"] - before["time"] for x in rows if x["t"] >= before["time"] and x["count"] == 1)
    mark("complete", elapsed=elapsed)
    if mode == "click":
        refresh = next(x for x in reversed(events) if x["name"] == "refresh")
        assert refresh["state"]["count"] == 2 and all(
            x["count"] == 2 and not x["left"] for x in rows if refresh["time"] <= x["t"] < before["time"]
        )
    assert elapsed <= 10000


def main(mode):
    with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
        a = pw.chromium.launch(channel="chrome", headless=False, args=["--disable-background-timer-throttling"])
        host = a.new_page(locale="zh-CN")
        host.on("dialog", lambda d: d.accept())
        proc = subprocess.Popen(
            [
                "/usr/bin/google-chrome",
                "--user-data-dir=" + profile,
                "--remote-debugging-port=0",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-mode",
                "--disable-background-timer-throttling",
                "--lang=zh-CN",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            port = Path(profile) / "DevToolsActivePort"
            for _ in range(150):
                if port.exists() and port.stat().st_size:
                    break
                time.sleep(0.1)
            browser = pw.chromium.connect_over_cdp("http://127.0.0.1:" + port.read_text().splitlines()[0])
            ctx = browser.contexts[0]
            if not ctx.pages:
                ctx.new_page()
            exercise(host, ctx, proc, mode)
        finally:
            if host.get_by_test_id("room-end").is_visible():
                host.get_by_test_id("room-end").click()
                host.wait_for_timeout(1500)
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
            a.close()


if __name__ == "__main__":
    failed = False
    for case in ["last1", "last2", "click-refresh"]:
        scenario = "click" if case == "click-refresh" else "last"
        try:
            stable(case, lambda: main(scenario))
        except Exception as e:
            failed = True
            mark(
                "failed",
                case=case,
                error=type(e).__name__,
                lines=[x.lineno for x in traceback.extract_tb(e.__traceback__) if x.filename == __file__],
            )
    sys.exit(int(failed))
