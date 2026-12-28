import json, os, re, sys
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
stage="init"
try:
    account=json.loads(os.environ.pop("QA_B"))
    assert account["email"]=="qa-jiji-real-1228r-b@qa.maplayer.top"
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel="chrome")
        page=browser.new_page(locale="zh-CN")
        page.set_default_timeout(65000)
        def record(response):
            u=urlsplit(response.url)
            if u.hostname=="l.maplayer.top" and u.path.startswith("/api/session/"):
                print(u.path,response.status,flush=True)
        page.on("response",record)
        stage="web-login"
        page.goto("https://l.maplayer.top/auth/login",wait_until="domcontentloaded")
        for _ in range(120):
            frame=next((f for f in page.frames if re.match(r"^https://auth\.maplayer\.top/login/ck[?#]",f.url)),None)
            if frame:break
            page.wait_for_timeout(500)
        assert frame
        for name,sel in [("email",'input[autocomplete=username]'),("pass",'input[type=password]')]:
            assert frame.url.split("?")[0].split("#")[0]=="https://auth.maplayer.top/login/ck"
            frame.locator(sel+":visible").press_sequentially(account[name])
        frame.locator("button[type=submit]:visible").click()
        stage="select"
        target=page.get_by_text(re.compile(r"^吉吉客户端合成测试\s*[Aa]$")).first
        target.wait_for()
        assert urlsplit(page.url).netloc=="l.maplayer.top"
        print("Target A available to B on web",flush=True)
        target.click()
        page.wait_for_timeout(12000)
        print("Workspace selected",flush=True)
        browser.close()
except Exception as e:
    print(stage,type(e).__name__,flush=True)
    sys.exit(1)
