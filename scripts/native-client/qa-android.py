import io,json,os,re,subprocess,sys,time
from pathlib import Path
from urllib.parse import urlsplit
from xml.etree import ElementTree
from PIL import Image
from playwright.sync_api import sync_playwright

acct=json.loads(os.environ.pop("QA_B"))
assert re.fullmatch(r"qa-jiji-real-[a-z0-9-]{1,25}-b@qa\.maplayer\.top",acct["email"])
out=Path(os.environ["RUNNER_TEMP"])/"accepted"
out.mkdir()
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
    frame=Image.open(io.BytesIO(data)).convert("RGB")
    assert frame.size==((720,1280) if small else (1080,2400))
    return frame.resize((1080,1920)) if small else frame
stage="chrome"
try:
    assert "package:" in sh("pm","path","com.android.chrome")
    stage="chrome-start"
    sh("am","start","-W","-a","android.intent.action.MAIN","-c","android.intent.category.LAUNCHER","-p","com.android.chrome")
    stage="chrome-setup"
    for _ in range(7):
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
    profile=os.environ["NAV_PROFILE"]
    small=profile=="small"
    ratio=2/3 if small else 1
    mode="threebutton" if profile=="three" else "gestural"
    sh("cmd","overlay","enable-exclusive","--category","com.android.internal.systemui.navbar."+mode)
    if small:
        sh("wm","size","720x1280")
        sh("wm","density","293")
    time.sleep(3)
    nav=sh("settings","get","secure","navigation_mode").strip()
    print("System navigation",mode,nav,sh("wm","size"),sh("wm","density"),flush=True)
    assert nav==("0" if profile=="three" else "2")
    time.sleep(3)
    sh("am","start","-W","-n",pkg+"/com.longbridge.nsh.AppActivity")
    time.sleep(4)
    im=snap("01-start")
    pts=[(x,y) for y in range(300,1450,3) for x in range(0,im.width//2,3) if im.getpixel((x,y))[0]>240 and 190<im.getpixel((x,y))[1]<235 and im.getpixel((x,y))[2]<105]
    assert len(pts)>50
    adb("logcat","-c")
    sh("input","tap",*(str(int(ratio*sum(a)/len(a))) for a in zip(*pts)))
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
        pages=[p for c in browser.contexts for p in c.pages if trusted(p)]
        assert len(pages)==1
        page=pages[0]
        stage="form"
        for selector,key in [('input[autocomplete=username]:visible','email'),('input[type=password]:visible','pass')]:
            assert trusted(page)
            page.locator(selector).fill(acct[key])
        assert trusted(page)
        try: page.locator('button[type=submit]:visible').click(timeout=12000)
        except Exception: pass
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
        assert seen and pkg in focused()
except Exception as exc:
    print("Stopped at",stage,type(exc).__name__)
    sys.exit(1)

import csv
def tap(x,y):
    assert pkg in focused()
    sh('input','tap',str(int(x*ratio)),str(int(y*ratio)))
    time.sleep(2)
def find(name,labels,seconds):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        im=snap(name)
        for mode,scale in (("6",.65),("11",.65),("6",1),("11",.45)):
            offset=1650 if name.startswith(("11-offer","12-","14-","15-","16-")) else 0
            area=im.crop((0,offset,im.width,im.height-235))
            tmp=out.parent/"current.png"
            area.resize((int(area.width*scale),int(area.height*scale))).save(tmp)
            rows=subprocess.run(["tesseract",str(tmp),"stdout","-l","chi_sim+eng","--psm",mode,"tsv"],capture_output=True,check=True)
            groups={}
            for r in csv.DictReader(io.StringIO(rows.stdout.decode()),delimiter="\t",quoting=csv.QUOTE_NONE):
                if r["level"]=="5":
                    groups.setdefault((r["block_num"],r["line_num"],r["par_num"]),[]).append(r)
            for group in groups.values():
                chars=[(c,w) for w in group for c in w["text"] if c.isalnum()]
                line="".join(c for c,_ in chars)
                for label in labels:
                    start=line.find(label)
                    if start>=0:
                        a,b=chars[start][1],chars[start+len(label)-1][1]
                        return ((int(a["left"])+int(b["left"])+int(b["width"]))/(2*scale),offset+(int(a["top"])+int(a["height"])/2)/scale)
        time.sleep(4)
    raise RuntimeError(name)
nonce=os.environ['ROUND']
w,h=im.size
# Select the participant workspace, even if the personal workspace is listed first.
assert (w,h) in [(1080,2400),(1080,1920)]
workspace=snap("03-workspaces")
matches=[]
ys=[y for y in range(650,1600) if workspace.getpixel((715,y))[0]>240 and workspace.getpixel((715,y))[2]<105]
assert ys
for y in (max(ys)-62,max(ys)-147):
    tmp=out.parent/"row.png"
    workspace.crop((65,y-40,655,y+40)).save(tmp)
    label=subprocess.run(["tesseract",str(tmp),"stdout","-l","chi_sim+eng","--psm","7"],capture_output=True,check=True).stdout.decode()
    if "成员" in label and "A" in label.upper():
        matches.append(y+20)
assert len(matches)==1
tap(810,matches[0])
time.sleep(6)
snap("04-workspace")
tap(w*.489,494)
time.sleep(4)
snap_image=snap("05-connected")
# The only enabled invite in the two-member workspace is the synthetic A.
rows=[y for y in range(605,995,3) if sum(1 for x in range(795,990,4) if (lambda rgb:rgb[0]>240 and 188<rgb[1]<235 and rgb[2]<105)(snap_image.getpixel((x,y))))>22]
assert len(rows)>10 and max(rows)-min(rows)<100
tap(w*.83,(max(rows)+min(rows))/2)
time.sleep(5)
snap("06-invited")
time.sleep(25)
find("07-incoming",["32"+nonce],70)
tap(*find("08-composer",["输入消息","Enter"],120))
sh("input","text","84"+nonce)
time.sleep(2)
draft=snap("09-draft")
assert "mInputShown=true" in sh("dumpsys","input_method") or "mIsInputViewShown=true" in sh("dumpsys","input_method")
def gold(rgb):
    return rgb[0]>240 and 185<rgb[1]<235 and rgb[2]<105
rows=[y for y in range(320,h-350) if sum(gold(draft.getpixel((x,y))) for x in range(843,990,3))>32]
assert len(rows)>65 and max(rows)-min(rows)<115
tap(920,(min(rows)+max(rows))/2)
time.sleep(2)
snap("09-tapped")
if "mInputShown=true" in sh("dumpsys","input_method") or "mIsInputViewShown=true" in sh("dumpsys","input_method"):
    sh("input","keyevent","111")
time.sleep(8)
snap("10-exchange")
snap("11-result")
print("Android displays desktop message, peer verifies return",nonce,flush=True)


import hashlib
def payload(sender):
    return hashlib.shake_256((sender+nonce).encode()).digest(131071)
def buttons(im):
    from PIL import ImageChops
    r,g,b=im.crop((0,600,1080,h-(300 if profile=="three" else 245))).split()
    mask=ImageChops.multiply(r.point(lambda v:255 if v>240 else 0),b.point(lambda v:255 if v<110 else 0))
    mask=ImageChops.multiply(mask,g.point(lambda v:255 if 185<v<235 else 0))
    def spans(flags):
        first=None
        for i,flag in enumerate(flags+[0]):
            if flag and first is None: first=i
            if not flag and first is not None:
                yield first,i
                first=None
    for t,b in spans(mask.getprojection()[1]):
        if 65<b-t<100:
            for l,r in spans(mask.crop((0,t,1080,b)).getprojection()[0]):
                if r-l>130: yield ((l+r)//2,600+(t+b)//2,r-l)
def action(tag,kind):
    for _ in range(45):
        img=snap(tag)
        hits=[hit for hit in buttons(img) if hit[0]<800]
        if kind in ("accept","reject") and not any(350<x[2]<410 for x in hits) and _%3==2:
            sh("input","swipe",str(int(945*ratio)),str(int((h-370)*ratio)),str(int(945*ratio)),str(int((h-1080)*ratio)),"600")
        if kind in ("accept","reject") and len(hits)==3 and 350<hits[1][2]<410 and hits[2][2]<180:
            return hits[1 if kind=="accept" else 2][:2]
        if kind=="export" and len(hits)==2 and hits[1][1]>hits[0][1] and hits[1][2]>300:
            return hits[1][:2]
        if kind=="select" and hits and 210<hits[0][2]<250:
            return hits[0][:2]
        if kind=="confirm" and len(hits)>=2 and hits[1][1]==hits[0][1] and 210<hits[1][2]<250:
            return hits[1][:2]
        time.sleep(2)
    raise RuntimeError(tag)
def picker(target):
    for _ in range(6):
        time.sleep(2)
        if "documentsui" not in focused(): continue
        sh("uiautomator","dump","/data/local/tmp/picker.xml")
        (out/("picker-"+target+".png")).write_bytes(adb("exec-out","screencap","-p"))
        root=ElementTree.fromstring(adb("shell","cat","/data/local/tmp/picker.xml"))
        nodes=list(root.iter("node"))
        def click(node):
            l,t,r,b=map(int,re.findall(r"\d+",node.attrib["bounds"]))
            assert "documentsui" in focused()
            sh("input","tap",str((l+r)//2),str((t+b)//2))
        for n in nodes:
            if n.get("text","").lower()==target.lower() and n.get("enabled")=="true":
                click(n)
                time.sleep(3)
                return
        if target!="Save":
            for n in nodes:
                if n.get("text")=="Downloads" and n.get("class")=="android.widget.TextView":
                    click(n)
                    break
            else:
                for n in nodes:
                    if n.get("content-desc") in ["Show roots","Open navigation drawer"]:
                        click(n)
                        break
    raise RuntimeError("picker "+target)
if "mInputShown=true" in sh("dumpsys","input_method") or "mIsInputViewShown=true" in sh("dumpsys","input_method"):
    sh("input","keyevent","111")
time.sleep(1)
tap(*action("11-reject","reject"))
time.sleep(3)
assert not any(350<x[2]<410 for x in buttons(snap("11-rejected")))
print("Rejected first request",flush=True)
tap(*action("11-offer","accept"))
tap(*action("12-received","export"))
picker("Save")
file="zz-test-a-"+nonce+".bin"
paths=sh("find","/sdcard/Download","-type","f","-size","131071c").strip().splitlines()
assert len(paths)==1 and re.fullmatch(r"/sdcard/Download/[a-zA-Z0-9_.-]+",paths[0])
received=adb("exec-out","cat",paths[0])
assert received==payload("a")
print("Exported matching file",len(received),hashlib.sha256(received).hexdigest(),flush=True)
snap("13-exported")
name="zz-test-b-"+nonce+".bin"
src=out.parent/name
src.write_bytes(payload("b"))
adb("push",str(src),"/sdcard/Download/"+name)
sh("am","broadcast","-a","android.intent.action.MEDIA_SCANNER_SCAN_FILE","-d","file:///sdcard/Download/"+name)
tap(*action("14-send","select"))
picker(name)
tap(*action("15-confirm","confirm"))
time.sleep(95)
snap("16-confirmed")
print("Submitted for desktop verification",hashlib.sha256(payload("b")).hexdigest(),flush=True)
