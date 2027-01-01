import re,os,sys,json,time,subprocess,tempfile,traceback
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
local=sys.argv[1:]==["--local"]
output=Path("close-events.json")
events=[]
def mark(name,**values):
    events.append(dict(name=name,time=round(time.time()*1000),**values))
    output.write_text(json.dumps(events))
    print(name,flush=True)
accounts={} if local else {k:json.loads(os.environ.pop("JIJI_INTENT_"+k)) for k in "AB"}
for k,account in accounts.items():
    assert account["email"]=="qa-jiji-real-1231i-"+k.lower()+"@qa.maplayer.top"
url="https://l.maplayer.top/w/jiji-real-1231i-a/meeting"
def lobby(page,k):
    test=page.get_by_test_id
    page.goto(url,wait_until="domcontentloaded",timeout=90000)
    if local: return
    account=dict(email=accounts[k]["email"],password=accounts[k]["pass"])
    def ensure_lobby():
        for _ in range(105):
            if page.url==url and test("meeting-code-input").is_visible(): break
            if urlsplit(page.url).netloc=="l.maplayer.top":
                login=page.get_by_role("button",name="登录",exact=True)
                if login.count()==1 and login.is_visible(): login.click()
            if urlsplit(page.url).scheme=="https" and urlsplit(page.url).netloc=="auth.maplayer.top" and urlsplit(page.url).path=="/login/ck":
                if not page.locator('input[autocomplete="username"]:visible').count() or not page.locator('input[type=password]:visible').count():
                    page.wait_for_timeout(500)
                    continue
                for sel,key in [('input[autocomplete="username"]','email'),('input[type=password]','password')]:
                    assert urlsplit(page.url).scheme=="https" and urlsplit(page.url).netloc=="auth.maplayer.top"
                    page.locator(sel+':visible').fill(account[key])
                page.locator('button[type=submit]:visible').click()
                for _ in range(60):
                    if urlsplit(page.url).netloc!='auth.maplayer.top':break
                    page.wait_for_timeout(500)
                continue
            page.wait_for_timeout(1000)
        assert page.url==url and test("meeting-code-input").is_visible()
    ensure_lobby()
    version=page.evaluate("async()=> (await (await fetch('/runtime-version.json',{cache:'no-store'})).json()).sha")
    assert re.fullmatch("[a-f0-9]{40}",version)
    entry,match=page.evaluate("""async()=>{
      const src=document.querySelector('script[type=module][src*="/assets/main-"]').src;
      const html=await (await fetch("/",{cache:"no-store"})).text();
      return [new URL(src).pathname,html.includes(new URL(src).pathname)];
    }""")
    assert re.fullmatch(r"/assets/main-[a-zA-Z0-9_-]+[.]js",entry)
    mark("version",side=k,version=version,entry=entry,match=match)
    assert match and version==os.environ["EXPECTED_SHA"]

def enter(page):
    test=page.get_by_test_id
    test("prejoin-enter").click()
    test("meeting-room").wait_for(timeout=55000)
    return test("meeting-code").inner_text().split()[-1]

watch="""()=>{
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
def exercise(host,ctx,proc):
    lobby(host,"A")
    anchor=ctx.pages[0]
    guest=ctx.new_page()
    lobby(guest,"B")
    host.get_by_test_id("meeting-create").click()
    code=enter(host)
    host.evaluate(watch)
    host.locator("aside.side > button").first.click()
    target=host.locator(".invite-box label").filter(has_text=re.compile(r"(合成.*[Bb]$|1231i-b@)",re.I))
    target.locator("input").check(timeout=30000)
    host.locator(".invite-box button.primary").click()
    host.locator(".invite-box").wait_for(state="hidden")
    for mode in ("click","tab","last"):
        if mode!="click":
            guest=ctx.new_page()
            lobby(guest,"B")
        guest.get_by_test_id("meeting-code-input").fill(code)
        guest.get_by_test_id("meeting-join").click()
        assert enter(guest)==code
        host.get_by_test_id("meeting-members").locator("li").nth(1).wait_for(timeout=35000)
        try:
            host.wait_for_function("()=>['direct','relay'].includes(window.rows.at(-1).route)",timeout=55000)
        except Exception:
            mark("media-timeout",mode=mode)
        host.wait_for_timeout(300 if local else 10000)
        if mode=="click":
            mark("refresh",state=host.evaluate("()=>window.rows.at(-1)"))
            guest.reload(wait_until="domcontentloaded",timeout=90000)
            guest.get_by_test_id("meeting-code-input").wait_for(timeout=45000)
            host.wait_for_timeout(400 if local else 8500)
            mark("refresh-grace",rows=host.evaluate("()=>window.rows"))
            restore=guest.get_by_test_id("meeting-restore-join")
            mark("restore",available=restore.is_visible())
            if restore.is_visible():
                restore.click()
            else:
                guest.get_by_test_id("meeting-code-input").fill(code)
                guest.get_by_test_id("meeting-join").click()
            assert enter(guest)==code
            host.get_by_test_id("meeting-members").locator("li").nth(1).wait_for(timeout=35000)
            try:
                host.wait_for_function("()=>['direct','relay'].includes(window.rows.at(-1).route)",timeout=55000)
            except Exception:
                mark("media-timeout",mode="refresh")
            host.wait_for_timeout(300 if local else 12000)
            mark("refreshed",rows=host.evaluate("()=>window.rows"),guest_count=guest.get_by_test_id("meeting-members").locator("li").count())
        if mode=="last": anchor.close()
        guest.bring_to_front()
        assert len(ctx.pages)==(1 if mode=="last" else 2)
        worker=guest.evaluate("async()=>!!navigator.serviceWorker && (await navigator.serviceWorker.getRegistrations()).some(r=>r.active?.state==='activated')")
        mark("before",mode=mode,tabs=len(ctx.pages),worker=worker,state=host.evaluate("()=>window.rows.at(-1)"))
        if mode=="click": guest.get_by_test_id("room-leave").click(no_wait_after=True)
        try: guest.close()
        except Exception:
            if mode!="last": raise
        mark("closed",mode=mode)
        if mode=="last":
            try: proc.wait(timeout=6)
            except subprocess.TimeoutExpired: pass
            mark("process",exit=proc.poll())
        else:
            assert not anchor.is_closed() and proc.poll() is None
        try:
            host.wait_for_function("()=>window.rows.at(-1).count===1",timeout=8000 if local else 80000)
        finally:
            mark("observed",mode=mode,rows=host.evaluate("()=>window.rows"),exit=proc.poll())
        host.wait_for_timeout(400 if local else (25000 if mode=="last" else 14000))
        mark("settled",mode=mode,rows=host.evaluate("()=>window.rows"),exit=proc.poll())
        if mode!="last": assert proc.poll() is None and not anchor.is_closed()
    mark("complete")

def main():
    with tempfile.TemporaryDirectory() as profile,sync_playwright() as pw:
        a=pw.chromium.launch(channel="chrome",headless=local,args=["--disable-background-timer-throttling"])
        host=a.new_page(locale="zh-CN")
        host.on("dialog",lambda d:d.accept())
        exe="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" if sys.platform=="darwin" else "/usr/bin/google-chrome"
        opts=["--headless"] if local else []
        proc=subprocess.Popen([exe,*opts,"--user-data-dir="+profile,"--remote-debugging-port=0","--no-first-run","--no-default-browser-check","--disable-background-mode","--disable-background-timer-throttling","--lang=zh-CN","about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            port=Path(profile)/"DevToolsActivePort"
            for _ in range(150):
                if port.exists() and port.stat().st_size: break
                time.sleep(.1)
            browser=pw.chromium.connect_over_cdp("http://127.0.0.1:"+port.read_text().splitlines()[0])
            ctx=browser.contexts[0]
            if not ctx.pages: ctx.new_page()
            exercise(host,ctx,proc)
        finally:
            if host.get_by_test_id("room-end").is_visible():
                host.get_by_test_id("room-end").click()
                host.wait_for_timeout(1500)
            if proc.poll() is None: proc.terminate();proc.wait(timeout=10)
            a.close()
if __name__=="__main__":
    try:
        if local:
            from fixture_close import serve
            url=serve()
        main()
    except Exception as e:
        mark("failed",error=type(e).__name__,lines=[x.lineno for x in traceback.extract_tb(e.__traceback__) if x.filename==__file__])
        sys.exit(1)
