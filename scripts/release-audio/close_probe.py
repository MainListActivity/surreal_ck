import json
import os
import re
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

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
guest_name = re.compile(
    r"^\s*(?:合成B-" + suffix + "|" + re.escape(accounts["B"]["email"]) + r")\s*$", re.I
)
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
                        "https://l.maplayer.top/runtime-version.json?qa="
                        + str(time.time_ns()),
                    ],
                    stderr=subprocess.DEVNULL,
                )
            )
            assert re.fullmatch("[a-f0-9]{40}", data["sha"])
            return (data["sha"], str(data.get("deploymentId", "")))
        except Exception:
            if attempt == 2:
                raise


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
                        urlsplit(page.url).scheme == "https"
                        and urlsplit(page.url).netloc == "auth.maplayer.top"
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
    data = page.evaluate(
        "async()=> (await fetch('/runtime-version.json',{cache:'no-store'})).json()"
    )
    version = data["sha"]
    assert re.fullmatch("[a-f0-9]{40}", version)
    entry, match = page.evaluate("""async()=>{
      const src=document.querySelector('script[type=module][src*="/assets/main-"]').src;
      const html=await (await fetch("/",{cache:"no-store"})).text();
      return [new URL(src).pathname,html.includes(new URL(src).pathname)];
    }""")
    assert re.fullmatch(r"/assets/main-[a-zA-Z0-9_-]+[.]js", entry)
    mark(
        "version",
        side=k,
        deployment=str(data.get("deploymentId", "")),
        version=version,
        entry=entry,
        match=match,
    )
    assert match and version == os.environ["EXPECTED_SHA"]


def enter(page):
    test = page.get_by_test_id
    test("prejoin-enter").click()
    test("meeting-room").wait_for(timeout=55000)
    return test("meeting-code").inner_text().split()[-1]
