import io,json,os,re,subprocess,sys,time
from pathlib import Path
from urllib.parse import urlsplit
from xml.etree import ElementTree
from PIL import Image
from playwright.sync_api import sync_playwright
from build6_observation import append_event, meeting_target

assert os.environ["RUNNER_ENVIRONMENT"]=="github-hosted"
acct=json.loads((Path(os.environ["RUNNER_TEMP"])/"phone.json").read_text())
phase=sys.argv[1]
assert phase in ("old","new","restart","reboot")
assert acct["email"]=="qa-jiji-cand-1230-c@qa.maplayer.top"
out=Path(os.environ["RUNNER_TEMP"])/"accepted"/phase
out.mkdir(parents=True)
pkg="top.maplayer.collaboration"
def adb(*args):
    return subprocess.run(["adb",*args],capture_output=True,timeout=25,check=True).stdout
def sh(*args):
    return adb("shell",*args).decode(errors="replace")
def focused():
    return next((l for l in sh("dumpsys","window").splitlines() if "mCurrentFocus=" in l),"")
def snap(name):
    assert pkg in focused()
    data=adb("exec-out","screencap","-p")
    assert pkg in focused()
    (out/(name+".png")).write_bytes(data)
    return Image.open(io.BytesIO(data)).convert("RGB")
stage="chrome"
try:
    assert "package:" in sh("pm","path","com.android.chrome")
    stage="chrome-start"
    sh("am","start","-W","-a","android.intent.action.MAIN","-c","android.intent.category.LAUNCHER","-p","com.android.chrome")
    stage="chrome-setup"
    for _ in range(7 if phase in ("old","new") else 0):
        time.sleep(3)
        result=sh("uiautomator","dump","/data/local/tmp/first.xml")
        if "dumped" not in result:
            print("No stable first-run window",flush=True)
            continue
        root=ElementTree.fromstring(sh("cat","/data/local/tmp/first.xml"))
        ids=[n.get("resource-id","").split("/")[-1] for n in root.iter("node")]
        print("Chrome first run",ids[:12],flush=True)
        if "url_bar" in ids and "terms_accept" not in ids: break
        for n in root.iter("node"):
            if n.get("resource-id","").split("/")[-1] in ("terms_accept","signin_fre_dismiss_button","negative_button","dismiss_button","ack_button","button_secondary","permission_deny_button") or n.get("text","") in ("Use without an account","No thanks","Got it","Skip","Not now"):
                x,y,X,Y=map(int,re.findall(r"\d+",n.get("bounds")))
                sh("input","tap",str((x+X)//2),str((y+Y)//2))
                break
    stage="launch"
    sh("am","start","-W","-n",pkg+"/com.longbridge.nsh.AppActivity")
    time.sleep(4)
    im=snap("01-start")
    pts=[(x,y) for y in range(im.height//6,im.height//2,3) for x in range(0,im.width//2,3) if im.getpixel((x,y))[0]>240 and 190<im.getpixel((x,y))[1]<235 and im.getpixel((x,y))[2]<105]
    assert len(pts)>50
    adb("logcat","-c")
    sh("input","tap",*(str(sum(a)//len(a)) for a in zip(*pts)))
    time.sleep(8)
    stage="login-page"
    print("Chrome foreground","com.android.chrome" in focused(),flush=True)
    if pkg in focused(): snap("02-browser-failure")
    adb("forward","tcp:9222","localabstract:chrome_devtools_remote")
    with sync_playwright() as pw:
        browser=pw.chromium.connect_over_cdp("http://127.0.0.1:9222",timeout=20000)
        def trusted(p):
            u=urlsplit(p.url)
            return (u.scheme,u.netloc,u.path)==("https","auth.maplayer.top","/login/ck")
        for _ in range(25):
            pages=[p for c in browser.contexts for p in c.pages if trusted(p) and p.evaluate("document.visibilityState")=="visible" and p.locator('input[autocomplete=username]:visible').count()]
            if len(pages)==1 or pkg in focused():break
            time.sleep(2)
        print("Login forms",len(pages),"returned",pkg in focused(),flush=True)
        if not pages and pkg in focused():
            print("Client resumed",phase,flush=True)
        else:
            assert len(pages)==1
            page=pages[0]
            stage="form"
            for selector,key in [('input[autocomplete=username]:visible','email'),('input[type=password]:visible','pass')]:
                assert trusted(page)
                page.locator(selector).fill(acct[key])
            assert trusted(page)
            def response_status(res):
                if urlsplit(res.url).hostname=="auth.maplayer.top" and res.request.method=="POST":
                    print("Form response",res.status,flush=True)
            page.on("response", response_status)
            btn=page.locator('button[type=submit]:visible')
            print("Submit controls",btn.count(),flush=True)
            if phase in ("restart","reboot"):
                page.locator('input[type=password]:visible').press("Enter",timeout=10000)
            else:
                btn.click(timeout=12000)
            stage="return"
            for _ in range(30):
                time.sleep(2)
                if pkg in focused(): break
            logs=adb("logcat","-d","-s","ActivityTaskManager:I")
            seen=any(b"AuthCallbackActivity" in l and b"START" in l for l in logs.splitlines())
            print("OS routed browser callback",seen,"client foreground",pkg in focused(),flush=True)
            if pkg in focused():
                time.sleep(7)
                snap("03-after-login")
            if not seen and trusted(page):
                labels=["验证码","频繁","请稍后","密码错误","验证失败","继续登录","已登录","登录失败","重新登录","安全验证","失效","会话","验证身份","登录受限","try again","verification","captcha","continue"]
                body=page.locator("body").inner_text(timeout=3000).lower()
                print("Form state",[v for v in labels if v in body],flush=True)
            if not seen:
                print("After submit", "login",trusted(page),"chrome","com.android.chrome" in focused(),"callback path",urlsplit(page.url).path=="/native/android/callback",flush=True)
            assert seen and pkg in focused()
            # Retire just this test login tab after Android returned to Jiji.
            if not page.is_closed():
                page.close()
except Exception as exc:
    print("Stopped at",stage,type(exc).__name__)
    sys.exit(1)

import csv
def tap(x,y):
    assert pkg in focused()
    sh('input','tap',str(int(x)),str(int(y)))
    time.sleep(2)
def locate(im,labels,region=None,unique=False):
    found=[]
    for mode,scale in (("6",.65),("11",.65),("6",1),("11",.45)):
        tmp=out.parent/"current.png"
        im.resize((int(im.width*scale),int(im.height*scale))).save(tmp)
        rows=subprocess.run(["tesseract",str(tmp),"stdout","-l","chi_sim+eng","--psm",mode,"tsv"],capture_output=True,check=True)
        groups={}
        for r in csv.DictReader(io.StringIO(rows.stdout.decode()),delimiter="\t",quoting=csv.QUOTE_NONE):
            if r["level"]=="5":
                groups.setdefault((r["block_num"],r["line_num"],r["par_num"]),[]).append(r)
        found=[]
        for group in groups.values():
            chars=[(c,w) for w in group for c in w["text"] if c.isalnum()]
            line="".join(c for c,_ in chars)
            for label in labels:
                label="".join(c for c in label if c.isalnum())
                start=line.find(label)
                if start>=0:
                    a,b=chars[start][1],chars[start+len(label)-1][1]
                    x=(int(a["left"])+int(b["left"])+int(b["width"]))/(2*scale)
                    y=(int(a["top"])+int(a["height"])/2)/scale
                    if region is None or region(x,y):
                        found.append((x,y))
        if found and (not unique or len(found)==1):
            return found[0]
    return None


def find(name,labels,seconds,region=None):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        im=snap(name)
        target=locate(im,labels,region or (lambda x,y:name!="sender" or y>im.height*.15))
        if target is not None:
            return target
        time.sleep(4)
    raise RuntimeError(name)


def focus_category():
    focus=focused()
    if pkg in focus:return "client"
    if "com.android.chrome/" in focus:return "browser"
    if any(x in focus for x in ("ResolverActivity","ChooserActivity")):return "chooser"
    return "other"


def meeting_frame(name,requested_seconds,click_started,click_returned):
    # The screen is captured even if the browser failed to open. No App-only
    # predicate, URL, account details or raw dumpsys text is exported.
    deadline=click_returned+requested_seconds
    time.sleep(max(0,deadline-time.monotonic()))
    before=focus_category()
    captured=time.monotonic()
    data=adb("exec-out","screencap","-p")
    captured_end=time.monotonic()
    after=focus_category()
    path=out/(name+".png")
    path.write_bytes(data)
    timing_met=0<=captured-deadline<=2
    append_event(out/"meeting-timeline.jsonl",event="after-click",requested_seconds=requested_seconds,timing_met=timing_met,
                 elapsed_from_tap_start_ms=round((captured-click_started)*1000),
                 elapsed_from_tap_return_ms=round((captured-click_returned)*1000),
                 capture_end_from_tap_return_ms=round((captured_end-click_returned)*1000),
                 foreground_before=before,foreground_after=after,screenshot=path.name)
    return timing_met, before==after=="browser"


def verify_web_meeting():
    image=snap("meeting-home")
    find("meeting-card",["快速会议"],12)
    image=snap("web-entry")
    require_labels=("打开网页版会议","在浏览器打开工作区会议")
    # Read the actual action text, constrained to the quick meeting card.
    button=locate(image,require_labels,lambda x,y:.18*w<x<.82*w and .19*h<y<.45*h,unique=True)
    if button is None:
        # The only enabled gold control inside the quick meeting card.
        rows=[]
        for y in range(int(.19*h),int(.45*h)):
            left,right=image.getpixel((int(.38*w),y)),image.getpixel((int(.62*w),y))
            if all(r>230 and 175<g<240 and b<130 for r,g,b in (left[:3],right[:3])):rows.append(y)
        assert rows and .022*h<max(rows)-min(rows)<.07*h,"meeting action geometry"
        button=(.50*w,(min(rows)+max(rows))/2)
    bx,by=map(round,button)
    samples=list(image.crop((max(0,bx-15),max(0,by-13),min(w,bx+16),min(h,by+14))).convert("RGB").getdata())
    assert samples and sum(r>225 and 175<g<245 and b<145 for r,g,b in samples)>len(samples)*.22, "visible enabled gold web action"
    assert locate(image,["当前版本的原生会议暂未开放","原生会议暂未开放","暂未开放","网页版可发起"]) is not None, "Android web-only state"
    assert pkg in focused()
    started=time.monotonic()
    sh("input","tap",str(int(button[0])),str(int(button[1])))
    returned=time.monotonic()
    append_event(out/"meeting-timeline.jsonl",event="single-click",tap_duration_ms=round((returned-started)*1000))
    timing5,browser5=meeting_frame("web-meeting-after-05s",5,started,returned)
    timing20,browser20=meeting_frame("web-meeting-after-20s",20,started,returned)
    # Use only the runner's existing Chrome debugging endpoint. Never navigate
    # directly to an expected meeting URL or count a chooser/login/error page.
    verified=False
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.connect_over_cdp("http://127.0.0.1:9222",timeout=20000)
            deadline=returned+25
            while time.monotonic()<=deadline:
                pages=[p for c in browser.contexts for p in c.pages]
                targets=[p for p in pages if meeting_target(p.url)]
                visible=[p for p in targets if p.evaluate("document.visibilityState")=="visible"]
                joins=0
                if len(visible)==1:
                    joins=visible[0].get_by_text(re.compile("加入会议|加入房间|^加入$|^Join$|Join meeting")).count()
                append_event(out/"meeting-timeline.jsonl",event="browser-readback",foreground=focus_category(),
                             page_count=len(pages),target_count=len(targets),visible_target_count=len(visible),
                             join_controls=joins)
                if len(visible)==1 and len(targets)==1 and joins>0 and focus_category()=="browser":
                    controls=visible[0].get_by_text(re.compile("加入会议|加入房间|^加入$|^Join$|Join meeting"))
                    if any(controls.nth(i).is_visible() for i in range(joins)):
                        visible[0].screenshot(path=str(out/"web-meeting.png"))
                        verified=True
                        break
                time.sleep(.5)
    except Exception as ex:
        append_event(out/"meeting-timeline.jsonl",event="browser-readback-failed",error=type(ex).__name__,foreground=focus_category())
        raise RuntimeError("Android actual meeting browser readback failed") from None
    append_event(out/"meeting-timeline.jsonl",event="meeting-verdict",timing5=timing5,timing20=timing20,
                 browser5=browser5,browser20=browser20,verified=verified)
    # Five seconds is an observation requested by the user, not an invented
    # five-second product SLA; the 20-second witness and actual target still
    # must be real, and both requested captures must have occurred on time.
    assert timing5 and timing20 and browser20 and verified, "Android web meeting not verified"
    print("ANDROID WEB MEETING OK",flush=True)


nonce="23456789" if phase=="old" else "98765432"
time.sleep(3)
image=snap("workspace")
w,h=image.size
# Only C's two synthetic workspaces are present. Confirm the participant
# entry and two stacked gold controls before choosing the first row.
def gold(x,y):
    r,g,b=image.getpixel((int(w*x),int(h*y)))
    return r>230 and 180<g<240 and b<130
if gold(.67,.371) and gold(.67,.408):
    find("membership",["成员","测试A","测试a"],15)
    tap(w*.78,h*.372)
    time.sleep(6)
elif phase=="old":
    raise RuntimeError("workspace")
if phase=="new":
    image=snap("notice")
    for k in range(100,min(h//3,850),4):
        if gold(.91,k/h) and gold(.88,k/h) and image.getpixel((int(w*.02),k))[:3]==(255,246,211):
            tap(w*.91,k+14)
            break
if phase!="old":
    image=snap("home")
    assert (w,h)==(1080,2400)
    assert not gold(.91,.143)
    print("First chat strip absent",phase,flush=True)
    find("home-check",["消息","连接成员","尚未连接","历史搜索"],15)
    if os.getenv("REVIEW") in ("android","remaining"):
        tap(.30*w,.92*h)
        verify_web_meeting()
        sys.exit(0)
    tap(.906*w,.145*h)
    tap(*find("settings-entry",["连接设置","收到的邀请"],14))
try:tap(*find("relay",["使用会议中继","会议中继"],20))
except RuntimeError:
    if (w,h)!=(1080,2400):raise
    if phase=="old":
        find("team",["团队会话","连接团队"],10)
        tap(w*.489,h*.206)
    else:
        image=snap("team")
        assert gold(.06,.153) and gold(.30,.153) and not gold(.47,.153)
        tap(w*.489,h*.153)
time.sleep(5)
snap("listening")
(Path(os.environ["RUNNER_TEMP"])/("phone-"+phase)).touch()
for _ in range(140):
    if (Path(os.environ["RUNNER_TEMP"])/("linux-"+phase)).exists():break
    time.sleep(1)
else:raise RuntimeError("peer")
time.sleep(4)
x,y=find("sender",["1230a","1230A"],25)
image=snap("member")
# Match a gold invite control in the same row as synthetic A.
buttons=[]
for yy in range(max(0,int(y)-20),min(h,int(y)+40)):
    if sum(gold(x/w,yy/h) for x in range(int(w*.72),int(w*.95),5))>w*.02:
        buttons.append(yy)
assert buttons and x<w*.7
tap(w*.83,(min(buttons)+max(buttons))/2)
time.sleep(5)
snap("invited")
time.sleep(12)
if phase!="old":
    try: tap(*find("settings",["关闭连接设置","关闭连接"],8))
    except RuntimeError:
        if pkg in focused():
            snap("post-accept")
            sh("input","keyevent","4")
            time.sleep(3)
    snap("after-setup")
try:x,y=find("composer",["输入消息","Enter"],20)
except RuntimeError:
    if phase=="old":raise
    tap(*find("session",["1230a","1230A"],20))
    x,y=find("opened",["输入消息","Enter"],30)
if phase in ("old","new"):
    tap(x,y)
    sh("input","text","84"+nonce)
    time.sleep(2)
    snap("draft")
    sh("input","keyevent","66")
    time.sleep(4)
    if "mInputShown=true" in sh("dumpsys","input_method"):sh("input","keyevent","4")
if phase=="old":
    find("received",["32"+nonce],70)
    find("both",["84"+nonce],25)
else:
    time.sleep(8)
    snap("both")
    print("Review both message bubbles in screenshot",phase,flush=True)
if phase=="restart":
    missing=[]
    for prefix in ("32","84"):
        try:find("restored-"+prefix,[prefix+nonce],12)
        except RuntimeError:missing.append(prefix)
    print("Missing bubble OCR",missing,flush=True)
    assert not missing, "existing two messages must survive upgrade"
    tap(.17*w,.083*h)
    for i in range(4):
        try:
            target=find("account-"+str(i),["清除当前账号","全部本机记录"],6)
            break
        except RuntimeError:
            assert pkg in focused()
            sh("input","swipe",str(int(w*.75)),str(int(h*.77)),str(int(w*.75)),str(int(h*.44)),"450")
    else:raise RuntimeError("scope")
    tap(*target)
    confirmation=snap("clear-default-confirmation")
    cancel=locate(confirmation,["取消"],lambda x,y:y>.50*h,unique=True)
    confirm=locate(confirmation,["确认永久清除"],lambda x,y:y>.50*h,unique=True)
    assert cancel and confirm, "both confirmation controls visible without scroll"
    tap(*cancel)
    snap("clear-cancelled")
    try:tap(*find("cancel-close-account",["关闭账号面板"],6))
    except RuntimeError:sh("input","keyevent","4");time.sleep(2)
    for prefix in ("32","84"):
        find("cancel-preserved-"+prefix,[prefix+nonce],15)
    tap(.17*w,.083*h)
    tap(*find("clear-reopen",["清除当前账号","全部本机记录"],14))
    confirmation=snap("clear-default-confirmation-reopened")
    cancel=locate(confirmation,["取消"],lambda x,y:y>.50*h,unique=True)
    confirm=locate(confirmation,["确认永久清除"],lambda x,y:y>.50*h,unique=True)
    assert cancel and confirm, "both confirmation controls visible again"
    tap(*confirm)
    time.sleep(3)
    snap("after-clear")
    find("receipt",["已清除","记录已清"],18)
    print("Android account clear receipt",flush=True)
    try:tap(*find("close-account",["关闭账号面板"],6))
    except RuntimeError:sh("input","keyevent","4");time.sleep(2)
    tap(*find("meeting-nav",["会议"],18,lambda x,y:y>.82*h and .10*w<x<.48*w))
    verify_web_meeting()
    assert not missing
