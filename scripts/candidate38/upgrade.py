"""Run once per side on disposable, dedicated GUI runners. No real user profiles."""
import argparse
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from urllib.parse import urlsplit

import pyautogui as gui
from playwright.sync_api import sync_playwright

os.environ["OMP_THREAD_LIMIT"] = "1"
LOGIN = "在浏览器中登录"
COMPOSE = "输入消息"
PLATFORM = {"linux": "linux", "win32": "windows", "darwin": "macos"}[sys.platform]
ASSET = {"linux": "Jiji-linux-x64.tar.gz", "windows": "Jiji-windows-x64.exe",
         "macos": "Jiji-macos-universal.dmg"}[PLATFORM]


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def install(source, root, digest):
    package = source / ASSET
    with package.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == digest, "SHA256")
    if PLATFORM == "linux":
        with tarfile.open(package) as archive:
            archive.extractall(root, filter="data")
        return root / "Jiji/Jiji"
    if PLATFORM == "windows":
        return Path(shutil.copy2(package, root / "Jiji.exe"))
    mount = root / "mount"
    mount.mkdir(exist_ok=True)
    subprocess.run(["hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mount, package], check=True)
    try:
        app = root / "吉吉.app"
        subprocess.run(["ditto", mount / app.name, app], check=True)
        subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
        import plistlib
        with (app/"Contents/Info.plist").open("rb") as stream:
            info=plistlib.load(stream)
        require((info.get("CFBundleShortVersionString"),str(info.get("CFBundleVersion")))==(("0.1.5","8") if source.name=="old" else ("0.1.4","3")),"installed macOS version/build")
        sig=subprocess.run(["codesign","-dv","--verbose=4",app],capture_output=True,text=True,check=True)
        print("SIGNATURE",[line for line in sig.stderr.splitlines() if line.startswith(("CDHash=","Signature="))],flush=True)
        return app / "Contents/MacOS/surreal-collaboration"
    finally:
        subprocess.run(["hdiutil", "detach", mount], check=True)


def compact(s):
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]", "", s.lower())


def login_button(image):
    thumb = image.convert('RGB')
    thumb.thumbnail((800, 800))
    w,h=thumb.size
    pix=thumb.load()
    boxes=[]
    for y in range(int(h*.17),int(h*.76)):
        xs=[]
        for x in range(w//5, w*3//4):
            r,g,b=pix[x,y]
            if r>238 and 185<g<238 and b<115:
                xs.append(x)
        if len(xs)<w*.022:
            continue
        if not boxes or boxes[-1][-1][0]+2 < y:
            boxes.append([])
        boxes[-1].append((y,min(xs),max(xs)))
    for box in boxes:
        x1=min(row[1] for row in box)
        x2=max(row[2] for row in box)
        y1,y2=box[0][0],box[-1][0]
        if 3.25<(x2-x1)/max(1,y2-y1)<4.65 and w*.055<x2-x1<w*.2:
            yield ((x1+x2)/2/w,(y1+y2)/2/h)


class Screen:
    def __init__(self):
        def group_client_focus():
            if not globals().get("group",False):
                return None
            try:
                pid=subprocess.check_output(["xdotool","getactivewindow","getwindowpid"],text=True).strip()
                return int(pid)==globals().get("current_pid")
            except (ValueError,subprocess.CalledProcessError):
                return False
        before_focus=group_client_focus()
        self.capture_start_ns=time.monotonic_ns()
        if PLATFORM=="linux":
            from PIL import Image
            self.image=Image.open(io.BytesIO(subprocess.check_output(["import","-silent","-window","root","png:-"]))).convert("RGB")
        else:
            self.image = gui.screenshot()
        self.capture_end_ns=time.monotonic_ns()
        self.client_foreground=before_focus is True and group_client_focus() is True
        self.scale = gui.size().width / self.image.width
        buf = io.BytesIO()
        original=self.image.convert("RGB")
        if stage == "exchange":
            original=original.convert("L").point(lambda v:255 if v>204 else 0)
        original.resize((self.image.width*2, self.image.height*2)).save(buf, format="PNG")
        self.extra=[]
        self.scale /= 2
        self.lines = self.recognize(buf, "11")
        self.block = self.lines if PLATFORM=="macos" else self.recognize(buf, "6") if stage not in ("login", "open-system-browser") else {}

    @staticmethod
    def recognize(buf, mode):
        if PLATFORM=="macos":
            import Vision
            from Foundation import NSData
            from PIL import Image
            w,h=Image.open(io.BytesIO(buf.getvalue())).size
            request=Vision.VNRecognizeTextRequest.alloc().init()
            request.setRecognitionLanguages_(["zh-Hans","en-US"])
            request.setUsesLanguageCorrection_(False)
            data=NSData.dataWithBytes_length_(buf.getvalue(),len(buf.getvalue()))
            handler=Vision.VNImageRequestHandler.alloc().initWithData_options_(data,{})
            ok,_=handler.performRequests_error_([request],None)
            require(ok,"Vision")
            lines={}
            for i,obs in enumerate(request.results()):
                x,y=obs.boundingBox().origin
                width,height=obs.boundingBox().size
                lines[i]=[dict(text=str(obs.topCandidates_(1)[0].string()),left=int(x*w),top=int((1-y-height)*h),width=int(width*w),height=int(height*h))]
            return lines
        result = subprocess.run(["tesseract", "stdin", "stdout", "-l", "chi_sim+eng", "--psm", mode, "-c", "tessedit_create_tsv=1"],
                                input=buf.getvalue(), capture_output=True, check=True, timeout=45)
        lines = {}
        require(b"level\tpage_num" in result.stdout, "missing OCR table")
        for row in csv.DictReader(io.StringIO(result.stdout.decode("utf-8-sig")), delimiter="\t", quoting=csv.QUOTE_NONE):
            if row["level"] != "5" or not row["text"]:
                continue
            key = tuple(row[k] for k in ("block_num", "par_num", "line_num"))
            lines.setdefault(key, []).append(row)

        return lines

    def action_buttons(self, send=False):
        # Yellow enabled controls only, excluding navigation and avatars.
        from PIL import ImageChops
        r,g,b=self.image.convert("RGB").split()
        mask=ImageChops.multiply(r.point(lambda v:255 if v>240 else 0), b.point(lambda v:255 if v<105 else 0))
        mask=ImageChops.multiply(mask,g.point(lambda v:255 if 185<v<235 else 0))
        w,h=mask.size
        x0=int(w*(.7 if send else .32))
        minimum,maximum=(1.35,1.95) if send else (2.45,4.8)
        rows=mask.crop((x0,0,w,h)).getprojection()[1]
        start=None
        for y,v in enumerate(rows+[0]):
            if v and start is None:
                start=y
            if not v and start is not None:
                box=mask.crop((x0,start,w,y)).getbbox()
                if box and minimum<(box[2]-box[0])/(y-start)<maximum and y-start>=18:
                    yield round((2*x0+box[0]+box[2])*self.scale),round((start+y)*self.scale)
                start=None

    def matches(self, label):
        if label == LOGIN:
            targets = list(login_button(self.image))
            if len(targets) == 1:
                x, y = targets[0]
                yield round(x * gui.size().width), round(y * gui.size().height)
                return
        for table in (getattr(self, "block", {}), self.lines):
            hits = list(self.find_in(table, label))
            if hits:
                yield from hits
                return

        if stage in ("invite","workspace","pages","logout","exchange","group"):
            if not self.extra:
                buf=io.BytesIO()
                orig=self.image.convert("L")
                if stage!="exchange":
                    orig=orig.point(lambda v:255 if v>204 else 0)
                orig.resize((orig.width*2,orig.height*2)).save(buf,format="PNG")
                self.extra=[self.recognize(buf,m) for m in ("6","11")]
            for table in self.extra:
                hits=list(self.find_in(table,label))
                if hits:
                    yield from hits
                    return

        if label == COMPOSE and stage=="exchange":
            # The same placeholder contains the English key name.
            for table in [self.block,self.lines,*self.extra]:
                hits=[(x,y) for x,y in self.find_in(table,"Enter") if x<gui.size().width*.56 and y>gui.size().height*.38]
                if len(hits)==1:
                    yield hits[0]
                    return

    def find_in(self, table, label):
        for words in table.values():
            chars = [(char, word) for word in words for char in compact(word["text"])]
            line = "".join(char for char, _ in chars).replace("吉吉客户端合成测试3","吉吉客户端合成验收a")
            if label == "连接团队会话":
                line = line.replace("主接团队会话","连接团队会话").replace("连按团队会话","连接团队会话")
            for match in re.finditer(re.escape(compact(label)), line):
                first, last = chars[match.start()][1], chars[match.end() - 1][1]
                x = (int(first["left"]) + int(last["left"]) + int(last["width"])) / 2
                y = int(last["top"]) + int(last["height"]) / 2
                yield round(x * self.scale), round(y * self.scale)

    def find(self, label):
        return next(self.matches(label), None)

    def click(self, label, near=None):
        hits = list(self.matches(label))
        if near and PLATFORM=="macos" and label=="进入此工作区":
            rows=list(self.matches(near))
            pairs=sorted((abs(y-v),x,y) for x,y in hits for u,v in rows if x>u and abs(y-v)<44)
            if pairs:
                gui.click(*pairs[0][1:])
                return
        if near:
            row = self.find(near)
            require(row, "missing target row")
            hits = sorted((hit for hit in hits if abs(row[1] - hit[1]) < 32),
                          key=lambda hit: abs(row[1] - hit[1]))
            if len(hits) > 1 and abs(row[1] - hits[0][1]) + 10 < abs(row[1] - hits[1][1]):
                hits = hits[:1]
        require(len(hits) == 1, "missing or ambiguous control")
        gui.click(*hits[0])

    def save(self, name):
        if PLATFORM=="macos":
            import Quartz
            from AppKit import NSWorkspace
            front=NSWorkspace.sharedWorkspace().frontmostApplication()
            if not current_pid:return
            wins=Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0)
            for w in wins:
                if w.get("kCGWindowOwnerPID")==current_pid and w["kCGWindowBounds"]["Width"]>500:
                    subprocess.run(["screencapture","-x","-l",str(w["kCGWindowNumber"]),str(args.evidence/(name+".png"))],check=False)
                    break
            return
        if PLATFORM=="windows" and stage in ("workspace","invite","exchange","login","group","logout"):
            import ctypes
            win=ctypes.windll.user32.GetForegroundWindow()
            pid=ctypes.c_ulong()
            ctypes.windll.user32.GetWindowThreadProcessId(win,ctypes.byref(pid))
            if current_pid and pid.value==current_pid:
                if not any(self.find(k) for k in ("密码","localhost","127.0.0.1","https")):
                    rect=windows_client().rectangle()
                    shot=gui.screenshot()
                    if ctypes.windll.user32.GetForegroundWindow()==win:
                        shot.crop((max(0,rect.left),max(0,rect.top),min(shot.width,rect.right),min(shot.height,rect.bottom))).save(args.evidence/(name+".png"))
            return
        require(not self.find("密码") and not self.find("localhost") and not self.find("127.0.0.1"), "browser visible")
        if stage in ("workspace","invite","exchange","login","group") and PLATFORM=="linux":
            active=subprocess.check_output(["xdotool","getactivewindow","getwindowname"],text=True).strip()
            if "吉吉" in active or "Jiji" in active or "Surreal" in active:
                self.image.save(args.evidence / (name + ".png"))


def wait(label, seconds=65, scroll=False):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        group_peer_guard()
        time.sleep(.6)
        screen = Screen()
        if group and stage == "group":
            group_observe("wait", screen)
        if label=="查看邀请详情" and PLATFORM=="macos":
            elapsed=int(seconds-(deadline-time.monotonic()))
            if elapsed//12 != getattr(wait,"period",-1):
                wait.period=elapsed//12
                screen.save("invite-watch-"+str(elapsed))
        if screen.find(label):
            return screen
        if scroll and screen.find("消息"):
            gui.scroll(-3, x=gui.size().width // 2, y=gui.size().height // 2)
    if stage in ("login", "workspace", "invite", "exchange", "pages", "logout"):
        screen.save("00-" + stage + "-diagnostic")
    raise RuntimeError("screen timeout")


def mac_authenticate(account):
    global stage
    import ApplicationServices as ax
    from AppKit import NSRunningApplication
    def get(obj,name):
        status, value = ax.AXUIElementCopyAttributeValue(obj, name, None)
        return value if status == 0 else None
    def nodes(obj, depth=0):
        yield obj
        if depth < 24:
            for child in get(obj, 'AXChildren') or []:
                yield from nodes(child, depth+1)
    def url(doc):
        return urlsplit(str(get(doc,'AXURL') or ''))
    def trusted(doc):
        loc = url(doc)
        return (loc.scheme,loc.netloc,loc.path)==('https','auth.maplayer.top','/login/ck')
    def current():
        active=get(ax.AXUIElementCreateSystemWide(),"AXFocusedApplication")
        if active is None:
            return None
        status,pid=ax.AXUIElementGetPid(active,None)
        return NSRunningApplication.runningApplicationWithProcessIdentifier_(pid) if not status else None
    subprocess.run(["open","-g","-a","Safari","about:blank"],check=True)
    time.sleep(3)
    stage = "mac-system-browser"
    print("AX supported", bool(ax.AXIsProcessTrusted()), flush=True)
    wait(LOGIN).click(LOGIN)
    seen=set()
    deadline=time.monotonic()+80
    while time.monotonic()<deadline:
        time.sleep(2)
        front=current()
        if not front:
            continue
        if str(front.bundleIdentifier())=="top.maplayer.collaboration" and stage=="mac-system-browser" and time.monotonic()>deadline-67:
            s=Screen()
            if s.find("进入此工作区") or s.find("打开连接设置") or s.find("连接团队会话"):return
        bundle=front.bundleIdentifier()
        if bundle not in seen:
            print("Foreground app",str(bundle),flush=True)
            seen.add(bundle)
        if bundle not in ('com.apple.Safari' ,'com.google.Chrome','com.microsoft.edgemac'):
            continue
        app=ax.AXUIElementCreateApplication(front.processIdentifier())
        window=get(app,'AXFocusedWindow')
        documents=[n for n in nodes(window) if get(n,'AXRole')=='AXWebArea'] if window else []
        state=(str(bundle),bool(window),len(documents),any(trusted(d) for d in documents))
        if state not in seen:
            seen.add(state)
            print("Browser, window, documents, IdP",state,flush=True)
        for doc in documents:
            dest=url(doc)
            if stage in ("mac-loopback","mac-system-browser") and (dest.scheme,dest.netloc,dest.path)==('http','127.0.0.1:43123','/auth/callback'):
                gui.hotkey("command","h")
                return
            if stage!="mac-system-browser" or not trusted(doc):
                continue
            fields=[n for n in nodes(doc) if get(n,'AXRole')=='AXTextField']
            if len(fields)!=2 or get(fields[1],'AXSubrole')!='AXSecureTextField':
                continue
            stage="mac-input"
            for field,key in zip(fields,("email","password")):
                require(trusted(doc),"issuer")
                require(ax.AXUIElementSetAttributeValue(field,'AXFocused',True)==0,"focus")
                time.sleep(.35)
                require(trusted(doc) and get(field,'AXFocused'),"input focus")
                gui.hotkey("command","a")
                shifted=dict(zip("!@#$%_+","12345-="))
                for char in account[key]:
                    require(trusted(doc) and get(field,'AXFocused') and
                            current().processIdentifier()==front.processIdentifier(),"browser focus")
                    if char.isupper() or char in shifted:
                        gui.hotkey("shift",shifted.get(char,char.lower()),interval=.02)
                    else:
                        gui.press(char)
                if key=="email":
                    require(get(field,'AXValue')==account[key],"username input")
            require(trusted(doc) and get(fields[1],'AXFocused'),"focus")
            buttons=[n for n in nodes(doc) if get(n,"AXRole")=="AXButton" and
                     str(get(n,"AXTitle") or get(n,"AXDescription") or "").strip().lower() in ("登录","sign in","log in")]
            if len(buttons)==1:
                require(ax.AXUIElementPerformAction(buttons[0],"AXPress")==0,"login submit")
            else:
                gui.press("enter")
            print("Submitted login",len(buttons),flush=True)
            stage="mac-loopback"
            # Safari can show a password prompt instead of the loopback document.
            # Require the app itself to show its signed-in state.
            time.sleep(10)
            return
    raise RuntimeError("Mac sign-in not confirmed")


def windows_authenticate(account):
    global stage
    from pywinauto import Desktop
    from pywinauto.keyboard import send_keys
    import psutil
    stage = "system-login"
    wait(LOGIN).click(LOGIN)
    desktop = Desktop(backend="uia")
    deadline = time.monotonic() + 75
    seen = set()
    def trusted(doc):
        url = urlsplit(doc.iface_value.CurrentValue)
        return url.scheme == "https" and url.netloc == "auth.maplayer.top" and url.path == "/login/ck"
    while time.monotonic() < deadline:
        time.sleep(2)
        for win in desktop.windows(visible_only=True):
            if win.class_name() != "Chrome_WidgetWin_1":
                continue
            process = psutil.Process(win.process_id()).name().lower()
            if process not in ("chrome.exe", "msedge.exe"):
                continue
            docs = win.descendants(control_type="Document")
            state = (process, len(docs), len(win.descendants(control_type="Edit")))
            if state not in seen:
                print("Browser, documents, fields", state, flush=True)
                print("UI controls", [c.element_info.control_type for c in win.descendants()][:25], flush=True)
                for page in docs:
                    try:
                        loc = urlsplit(page.iface_value.CurrentValue)
                        print("IdP origin", loc.netloc == "auth.maplayer.top", "login", loc.path == "/login/ck", "scheme", loc.scheme in ("https", "http"), flush=True)
                    except Exception as exc:
                        print("Document URL unsupported", type(exc).__name__, flush=True)
                seen.add(state)
            for doc in docs:
                try:
                    if not trusted(doc):
                        continue
                except Exception:
                    continue
                edits = [e for e in doc.descendants(control_type="Edit") if e.is_visible()]
                if len(edits) != 2:
                    continue
                require(not edits[0].element_info.element.CurrentIsPassword and
                        edits[1].element_info.element.CurrentIsPassword, "credential field order")
                stage = "issuer-input"
                for field, key in zip(edits, ("email", "password")):
                    field.click_input()
                    require(trusted(doc) and field.has_keyboard_focus(), "issuer focus")
                    for char in account[key]:
                        require(trusted(doc) and field.has_keyboard_focus(),"issuer focus")
                        send_keys("{"+char+"}" if char in "{}^%+()~" else char, pause=.02, with_spaces=True)
                require(trusted(doc) and edits[1].has_keyboard_focus(), "issuer submit")
                gui.press("enter")
                stage = "await-loopback"
                for _ in range(45):
                    time.sleep(2)
                    for page in win.descendants(control_type="Document"):
                        try:
                            dest = urlsplit(page.iface_value.CurrentValue)
                        except Exception:
                            continue
                        if (dest.scheme, dest.netloc, dest.path) == ("http", "127.0.0.1:43123", "/auth/callback"):
                            win.minimize()
                            return
                raise RuntimeError("callback not seen")
    raise RuntimeError("IdP fields not available")


def authenticate(pw, profile, account):
    global stage
    stage = "browser-start"
    if PLATFORM == "linux":
        import select
        from urllib.parse import parse_qs
        require(phase in ("new","restart","old","old_restart","reboot","group","seed","direct","switch"),"isolated browser phase")
        (Path.home()/"current-browser-profile").write_text(phase)
        browser_profile=Path(os.environ["JIJI_TEST_PROFILE"]+"-"+phase)
        require(not browser_profile.exists(),"fresh phase browser profile required")
        stage = "open-system-browser"
        login_window=subprocess.check_output(["xdotool","getactivewindow"],text=True).strip()
        fd = os.open(Path.home() / "launch.fifo", os.O_RDWR | os.O_NONBLOCK)
        try:
            wait(LOGIN).click(LOGIN)
            require(select.select([fd], [], [], 40)[0], "missing browser request")
            url = os.read(fd, 16384).decode().strip()
        finally:
            os.close(fd)
        dest = urlsplit(url)
        require(dest.scheme == "https" and dest.netloc == "o.maplayer.top" and
                parse_qs(dest.query).get("redirect_uri") == ["http://127.0.0.1:43123/auth/callback"], "issuer")
        stage = "issuer-request"
        # A persistent context opens a foreground tab. Capture the app request first.
        context = pw.chromium.launch_persistent_context(
            str(browser_profile), channel="chrome",headless=False,locale="zh-CN",args=["--no-first-run"])
        browser = context
        page = context.new_page()
        response = page.goto(url, wait_until="domcontentloaded")
        print("IdP HTTP", response.status, flush=True)
    else:
        # Only the disposable test browser started by this runner. Never inspect user tabs.
        marker = profile / "DevToolsActivePort"
        port, path = marker.read_text().splitlines()[:2]
        require(port.isdecimal() and re.fullmatch(r"/devtools/browser/[a-f0-9-]+", path), "test browser")
        browser = pw.chromium.connect_over_cdp(f"ws://127.0.0.1:{port}{path}")
        require(len(browser.contexts) == 1, "unexpected browser context")
        context = browser.contexts[0]
        require(len(context.pages) == 1 and context.pages[0].url == "about:blank", "unclean browser")
        stage = "open-system-browser"
        with context.expect_page(timeout=60000) as opened:
            wait(LOGIN).click(LOGIN)
        page = opened.value
    stage = "issuer-page"
    def trusted():
        target = urlsplit(page.url)
        return (target.scheme == "https" and target.netloc == "auth.maplayer.top"
                and target.path == "/login/ck")
    page.wait_for_url(re.compile(r"^https://auth\.maplayer\.top/login/ck(?:[?#]|$)"),
                      timeout=45000, wait_until="domcontentloaded")
    for kind, selector in (("email", 'input[autocomplete="username"]'), ("password", 'input[type=password]')):
        field = page.locator(selector + ':visible')
        field.wait_for()
        require(trusted(), "issuer")
        field.press_sequentially(account[kind])
    require(trusted(), "submit issuer")
    stage = "loopback"
    with page.expect_request(lambda r: r.url.split("?")[0] == "http://127.0.0.1:43123/auth/callback",
                             timeout=90000) as returned:
        page.locator('button[type=submit]:visible').click()
    require(returned.value.response() is not None, "loopback not delivered")
    if not page.is_closed():
        page.close()
    browser.close()

from types import SimpleNamespace
import traceback
stage="setup"
role=sys.argv[1]
group=os.getenv("GROUP")=="1"
assert role in (("a","b","c") if group else ("a","b")) and os.environ.get("RUNNER_ENVIRONMENT")=="github-hosted"
account=json.loads(Path(os.environ.pop("JIJI_FIXTURE_FILE")).read_text())
baseline=os.getenv("BASELINE")=="true"
keycheck=os.getenv("KEYCHECK")=="true"
paired=os.getenv("PAIR")=="true"
partner=os.environ.get("PEER","c")
assert account["email"]=="qa-jiji-016-intel38-"+("a" if role=="a" else partner)+"@qa.maplayer.top"
account={'email':account['email'],'password':account['pass']}
where=Path(os.environ["RUNNER_TEMP"])/("installed-"+role)
where.mkdir(exist_ok=True)
home=Path.home()
chat={"linux":Path(os.environ.get("XDG_DATA_HOME","."))/"top.maplayer.collaboration/chat","windows":Path(os.environ.get("LOCALAPPDATA","."))/"SurrealCollaboration/chat","macos":home/"Library/Application Support/top.maplayer.collaboration/chat"}[PLATFORM]
def audit():
    rows=list(chat.rglob("*.json"))
    files=list(chat.rglob("*.file"))
    print("ARCHIVE",phase,role,"vault",(chat/".vault").is_file(),"messages",len(rows),"files",len(files),"sealed",sum(p.open("rb").read(4)==b"JJH2" for p in rows+files),flush=True)
def sync(mark,peer=True):
    if PLATFORM!="linux" or paired:return
    base=Path(os.environ["RUNNER_TEMP"])
    (base/(phase+"-"+mark+"-"+role)).touch()
    if not peer:return
    other="b" if role=="a" else "a"
    for _ in range(300):
        if (base/(phase+"-"+mark+"-"+other)).exists():return
        if (base/(phase+"-end-"+other)).exists() and mark!="end":raise RuntimeError("peer stopped")
        time.sleep(1)
    raise RuntimeError("peer wait")
def group_peer_guard():
    if globals().get("group", False) and any(
        (Path(os.environ["RUNNER_TEMP"]) / ("group-failed-" + r)).exists()
        for r in "abc" if r != role
    ):
        raise RuntimeError("group peer failed before completion")

def windows_client(focus=False,timeout=15):
    from pywinauto import Desktop
    windows=Desktop(backend="win32").windows(process=current_pid,visible_only=True)
    matches=[w for w in windows if w.rectangle().width()>300 and w.rectangle().height()>260]
    require(len(matches)==1,"one client window")
    app=Desktop(backend="win32").window(handle=matches[0].handle)
    app.wait("visible enabled",timeout=timeout)
    require(app.process_id()==current_pid,"wrong Windows client")
    if focus:
        app.set_focus()
        import ctypes
        require(ctypes.windll.user32.GetForegroundWindow()==app.handle,"Windows client not foreground")
    return app


def client_bounds():
    if PLATFORM=="windows":
        r=windows_client().rectangle()
        return r.left,r.top,r.width(),r.height()
    if PLATFORM=="macos":
        import Quartz
        wins=[w for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0)
              if w.get("kCGWindowOwnerPID")==current_pid and w["kCGWindowBounds"]["Width"]>300]
        require(len(wins)==1,"unique Mac client window")
        b=wins[0]["kCGWindowBounds"]
        return tuple(round(b[k]) for k in ("X","Y","Width","Height"))
    wid=subprocess.check_output(["xdotool","getactivewindow"],text=True).strip()
    pid=subprocess.check_output(["xdotool","getwindowpid",wid],text=True).strip()
    require(int(pid)==current_pid,"Linux client not foreground")
    fields=dict(line.split("=",1) for line in subprocess.check_output(
        ["xdotool","getwindowgeometry","--shell",wid],text=True).splitlines() if "=" in line)
    return tuple(int(fields[k]) for k in ("X","Y","WIDTH","HEIGHT"))


def window_text(name):
    # Use the app window alone, at its original resolution and without the shadow.
    import Quartz
    from PIL import Image
    left,top,w,h=client_bounds()
    win,=[v for v in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0)
          if v.get("kCGWindowOwnerPID")==current_pid and v["kCGWindowBounds"]["Width"]>300]
    target=args.evidence/(name+".png")
    subprocess.run(["screencapture","-x","-o","-l",str(win["kCGWindowNumber"]),str(target)],check=True)
    with Image.open(target) as im:
        sx,sy=w/im.width,h/im.height
    lines=Screen.recognize(io.BytesIO(target.read_bytes()),"11")
    return [(compact(v["text"]),round(left+(v["left"]+v["width"]/2)*sx),
             round(top+(v["top"]+v["height"]/2)*sy)) for row in lines.values() for v in row]

def buttons(im):
    from PIL import ImageChops
    r,g,b=im.convert("RGB").split()
    mask=ImageChops.multiply(r.point(lambda v:255 if v>235 else 0),b.point(lambda v:255 if v<110 else 0))
    mask=ImageChops.multiply(mask,g.point(lambda v:255 if 185<v<236 else 0))
    def runs(values):
        start=None
        for i,on in enumerate(list(values)+[0]):
            if on and start is None:start=i
            if not on and start is not None:
                yield start,i
                start=None
    for y,end in runs(mask.getprojection()[1]):
        for x,right in runs(mask.crop((0,y,im.width,end)).getprojection()[0]):
            if right-x>=80:yield ((x+right)//2,(y+end)//2,right-x,end-y)

def mac_scope():
    left,top,w,h=client_bounds()
    via=None
    need_c=phase=="switch"
    opened=False
    for i in range(26):
        time.sleep(1)
        lines=window_text("scope-"+str(i))
        rows=[(t,x,y) for t,x,y in lines if "验收" in t and ("成员" in t or "管理员" in t)]
        current=next((t for t,x,y in rows if "当前" in t),None)
        if current:
            if "管理员" in current:
                via="C-to-A"
                need_c=False
            elif "成员" in current and not need_c:
                print("WORKSPACE A current member",phase,via or "login-A",flush=True)
                gui.click(left+w-296,top+116)
                time.sleep(2)
                after=window_text("scope-confirmed")
                require(not any("关闭账号面板" in t or "进入此工作区" in t for t,x,y in after),"account still open")
                return
        options=[(x,y) for t,x,y in lines if "进入此工作区" in t]
        if not options and not opened and not current and any("消息" in t for t,x,y in lines):
            gui.click(left+49,top+46)
            opened=True
            continue
        if any("正在切换" in t for t,x,y in lines):continue
        target="管理员" if need_c else "成员"
        pairs=sorted((abs(ty-y),x,y) for x,y in options for t,tx,ty in rows if target in t and x>tx and abs(ty-y)<18)
        if len(pairs)==1:
            if not current and via is None:via="choose-C" if need_c else "choose-A"
            gui.click(*pairs[0][1:])
            opened=False
            time.sleep(4)
    raise RuntimeError("A workspace not verified")

def invite_button():
    from PIL import Image
    left,top,w,h=client_bounds()
    start=time.monotonic()
    for i in range(40):
        name="inbox-"+str(i)
        lines=window_text(name)
        with Image.open(args.evidence/(name+".png")) as im:
            scale=w/im.width
            hits=[(x*scale,y*scale) for x,y,b,a in buttons(im)
                  if 68<x*scale<83 and 105<b*scale<125 and 26<a*scale<39 and 285<y*scale<h-120]
        if len(hits)==1:
            print("INVITE CONTROL",phase,round(time.monotonic()-start,2),flush=True)
            gui.click(left+hits[0][0],top+hits[0][1])
            return
        if time.monotonic()-start>80:break
        time.sleep(2)
    raise RuntimeError("invite button absent")

def intel_search(marker):
    from AppKit import NSWorkspace
    def active():
        require(NSWorkspace.sharedWorkspace().frontmostApplication().processIdentifier()==current_pid,"active client")
    def capture(name):
        active()
        return window_text(name)
    def panel(s,label):
        return [(x,y) for t,x,y in s if compact(label) in t and left+w-320<x<left+w and top<y<top+h]
    left,top,w,h=client_bounds()
    require(w>=880,"desktop")
    def open_search(n):
        active()
        # Compact header: 3 buttons of 34+5, half-width 17, adjusted gutter 12.
        x=left+w-(146 if w<=1140 else int(w*.026)+11+3*(39 if h<875 else 46))
        y=top+108
        gui.click(x,y)
        time.sleep(2)
        for i in range(6):
            s=capture(f"search-{n}-open-{i}")
            fields=panel(s,"输入关键词")
            if not fields and panel(s,"查找聊天记录"):
                tx,ty=panel(s,"查找聊天记录")[0]
                return tx,ty+43
            if fields:
                xy=min(fields,key=lambda a:a[1])
                if panel(s,"查找聊天记录"):
                    title=min(panel(s,"查找聊天记录"),key=lambda a:a[1])
                    if xy[1]>title[1]+72:xy=(title[0],title[1]+43)
                return xy
            time.sleep(1)
        raise RuntimeError("history input absent")
    def query(xy,key,name,empty=False):
        active()
        gui.click(*xy)
        gui.hotkey("command","a")
        gui.write(key,interval=.14)
        time.sleep(2)
        for i in range(6):
            s=capture(f"search-{name}-{i}")
            # Require a hit below the query, distinct from the chat and list.
            hits=[(x,y) for x,y in panel(s,marker) if y>xy[1]+32 and abs(x-xy[0])<245]
            if any(abs(y-xy[1])<21 for x,y in panel(s,key)) and ((empty and panel(s,"未找到匹配") and not hits) or (not empty and hits)):
                print("SEARCH",name,"matched",len(hits),"empty",empty,flush=True)
                return s
            time.sleep(1)
        raise RuntimeError("search result unconfirmed")
    xy=open_search(1)
    query(xy,marker[:4],"received")
    s=query(xy,"980135","empty",True)
    title=panel(s,"查找聊天记录")
    require(title,"history title")
    active()
    gui.click(left+w-39,title[0][1])
    time.sleep(2)
    s=capture("search-closed")
    require(not panel(s,"查找聊天记录"),"side panel still open")
    xy=open_search(2)
    query(xy,marker[:4],"reopened")

def scenario(exe):
    global stage,current_pid,before,default_bounds
    proc=subprocess.Popen([str(exe)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    current_pid=proc.pid
    group_outcome="success"
    if group:
        (Path(os.environ["RUNNER_TEMP"])/("group-pid-"+role)).write_text(str(proc.pid))
        append_event(args.evidence/"group-timeline.jsonl",role=role,event="client-started",alive=alive_roles(Path(os.environ["RUNNER_TEMP"])))
        capture_stop=threading.Event()
        capture_watcher=threading.Thread(target=group_capture_watcher,args=(proc.pid,capture_stop),daemon=True)
        capture_watcher.start()
    try:
        stage="login"
        time.sleep(6)
        require(proc.poll() is None,"exit")
        print("RUNNING",PLATFORM,phase,role,flush=True)
        if PLATFORM=="macos":subprocess.run(["open",str(exe.parents[2])],check=True)
        if PLATFORM=="windows":windows_client(True)
        if phase in ("reboot","restart") and PLATFORM=="macos":
            first=Screen()
            first.save("after-upgrade")
            if not first.find(LOGIN) and any(first.find(t) for t in ("进入此工作区","连接团队会话","打开连接设置")):
                print("SESSION restored",flush=True)
                resumed=True
            else:
                resumed=False
        else: resumed=False
        if not resumed:wait(LOGIN,35).save("open")
        default_bounds=client_bounds()
        if PLATFORM=="windows":windows_client(True).maximize()
        if group:
            for previous in "abc"[: "abc".index(role)]:
                for _ in range(145):
                    if (home.parent/("auth-"+previous)).exists():break
                    time.sleep(1)
                else:raise RuntimeError("auth order")
        elif role=="b":sync("login");time.sleep(4)
        if PLATFORM=="linux":
            with sync_playwright() as pw:authenticate(pw,None,account)
        elif PLATFORM=="windows":windows_authenticate(account)
        else:
            if not resumed:mac_authenticate(account)
            from AppKit import NSRunningApplication
            NSRunningApplication.runningApplicationWithProcessIdentifier_(proc.pid).activateWithOptions_(3)
            time.sleep(2)
        if group:(home.parent/("auth-"+role)).touch()
        if role=="a":sync("login",False)
        stage="workspace"
        print(phase,role,"callback",flush=True)
        marker=chat.parent/".local-chat-notice-dismissed"
        if phase in ("restart","reboot"):print("NOTICE retained",role,marker.is_file(),flush=True)
        scope_ok=False
        for i in range(22):
            time.sleep(1)
            s=Screen()
            if i in (2,10):s.save("workspace-"+str(i))
            if phase!="old" and phase!="old_restart" and not marker.is_file() and any(s.find(x) for x in ("更早版本","加密保存在","收发记录","不受影响")):
                s.save("first-notice")
                names=[xy for xy in s.matches("关闭") if xy[0]>gui.size().width*.6 and xy[1]<gui.size().height*.37]
                if len(names)==1:
                    gui.click(*names[0]);time.sleep(2)
                    print("NOTICE closed",role,marker.is_file(),flush=True)
                    continue
            if PLATFORM=="macos" and marker.is_file() and not scope_ok:
                mac_scope()
                scope_ok=True
                continue
            if s.find("连接团队会话"):break
            if PLATFORM=="macos" and marker.is_file():
                controls=[(x,y) for x,y in s.action_buttons() if x>gui.size().width*.42 and y>gui.size().height*.62]
                if len(controls)==1 and not s.find("进入此工作区"):
                    s.save("before-settings")
                    gui.click(*controls[0]);time.sleep(3)
                    Screen().save("after-settings")
                    continue
            if s.find("打开连接设置"):s.click("打开连接设置");continue
            if s.find("进入此工作区"):
                if s.find("正在切换") or s.find("完成前保留"):continue
                if role=="a" and len(list(s.matches("进入此工作区")))==1:
                    s.click("进入此工作区");time.sleep(5);continue
                for target in ("吉吉验收a","验收a","intel38a"):
                    if s.find(target):
                        s.click("进入此工作区",target);time.sleep(3);break
                else:
                    if role=="a" and len(list(s.matches("进入此工作区")))==1:s.click("进入此工作区")
            elif s.find("关闭账号面板"):s.click("关闭账号面板")
        else:raise RuntimeError("workspace")
        s.save("workspace")
        print("SIGNED IN",phase,role,flush=True)
        if group:
            group_round()
            return
        # Record the actual unmaximized work-area window before any manual
        # layout or transfer resizing. Windows uses its real OS restore
        # rectangle, not dimensions guessed from the login page.
        if PLATFORM=="windows":
            app=windows_client(True);app.restore();app.set_focus()
            time.sleep(2)
        default_bounds=client_bounds()
        if PLATFORM=="windows":
            windows_client(True).maximize()
            time.sleep(2)
        stage="invite"
        if os.getenv("PHONE")=="true":
            for _ in range(500):
                if (Path(os.environ["RUNNER_TEMP"])/("failed-"+phase)).exists():raise RuntimeError("peer stopped")
                if (Path(os.environ["RUNNER_TEMP"])/("phone-"+phase)).exists():break
                time.sleep(1)
            else:raise RuntimeError("phone not ready")
        if PLATFORM=="macos":
            require(scope_ok,"scope")
            if phase in ("direct","switch"):
                s.click("使用会议中继")
                time.sleep(5)
                Screen().save("before-invite")
            mark("ready")
            peer("invited")
            s=Screen()
        else:
            peer("ready")
            s=Screen()
        sync("ready")
        if not (role=="b" and phase in ("direct","switch")):s.click("使用会议中继" if paired else "连接团队会话")
        if os.getenv("PHONE")=="true":
            wait("邀请此成员",55,True)
            (Path(os.environ["RUNNER_TEMP"])/("linux-"+phase)).touch()
        if role=="a" and os.getenv("PHONE")!="true":
            time.sleep(5)
            s=wait("邀请此成员",45,True)
            s.save("members")
            for label in ("吉吉验收"+partner,"验收"+partner,"intel38"+partner):
                if s.find(label):
                    s.click("邀请此成员",label);break
            else:raise RuntimeError("member")
            time.sleep(4)
            Screen().save("invite-submitted")
            mark("invited")
        else:
            require(scope_ok,"workspace not selected")
            Screen().save("listening")
            invite_button()
            if PLATFORM=="macos":
                time.sleep(3)
                s=Screen()
                s.save("confirm")
                sender_lines=window_text("sender")
                require(any("intel38a" in t or "验收a" in t for t,x,y in sender_lines),"sender")
                # The macOS keychain note and pending member extend the panel.
                # Scroll on the outer card, outside the nested member list.
                left,top,width,height=client_bounds()
                for attempt in range(6):
                    gui.moveTo(left+width//2,top+82)
                    gui.scroll(-22)
                    time.sleep(1.2)
                    s=Screen()
                    s.save("invite-scroll-"+str(attempt))
                    from PIL import Image
                    window_text("actions-"+str(attempt))
                    with Image.open(args.evidence/("actions-"+str(attempt)+".png")) as im:
                        k=width/im.width
                        actions=[(x*k,y*k) for x,y,b,a in buttons(im) if 105<b*k<126 and 26<a*k<40]
                    pairs=[(x,y) for x,y in actions for xx,yy in actions if abs(y-yy)<4 and 116<xx-x<132 and 68<x<83]
                    if len(pairs)==1:
                        gui.click(left+pairs[0][0],top+pairs[0][1])
                        print("ACCEPT",phase,time.time_ns(),flush=True)
                        break
                    accept=list(s.matches("接受已选邀请"))
                    reject=list(s.matches("拒绝已选邀请"))
                    if len(accept)==len(reject)==1:
                        (x,y),(rx,ry)=accept[0],reject[0]
                        if abs(ry-y)<8 and 85<rx-x<160:
                            gui.click(x,y)
                            break
                    # Vision can join both labels. Require the selected invitation
                    # and a single pair of adjacent enabled gold buttons.
                    im=s.image.convert("RGB")
                    step=s.scale*2
                    def gold(x,y):
                        r,g,b=im.getpixel((round(x/step),round(y/step)))
                        return r>228 and 175<g<240 and b<124
                    choices=[]
                    for y in range(max(80,top+55),min(gui.size().height-10,top+height-90),3):
                        for x in range(max(66,left+58),min(gui.size().width-198,left+145),2):
                            if gold(x-43,y) and gold(x+43,y) and not gold(x+60,y) and gold(x+77,y) and gold(x+163,y) and not gold(x-61,y):
                                choices.append((x,y))
                    if choices and choices[-1][1]-choices[0][1]<40 and any(s.find(n) for n in ("确认这次邀请","接受已选","拒绝已选")):
                        gui.click(*choices[len(choices)//2])
                        break
                else:raise RuntimeError("two invite controls not visible")
            elif PLATFORM=="windows" and phase!="old":
                time.sleep(4)
                s=Screen()
                sender_lines=window_text("sender")
                require(any("intel38a" in t or "验收a" in t for t,x,y in sender_lines),"sender")
                require(s.image.size[0]==1024,"layout")
                def yellow(xx,yy):
                    r,g,b=s.image.getpixel((xx,yy))[:3]
                    return r>235 and 185<g<238 and b<120
                # Invitation IDs can wrap to two lines. Require two distinct
                # adjacent gold controls below the selected synthetic peer.
                rows=[yy for yy in range(470,660) if all(yellow(xx,yy) for xx in (26,123,151,248)) and not yellow(138,yy)]
                require(22<=len(rows)<=42 and rows[-1]-rows[0]<42,"paired confirm controls")
                x,y=76,(rows[0]+rows[-1])//2
                s.save("confirm")
                gui.click(x,y)
            else:
                s=wait("接受已选邀请",40,True)
                s.save("confirm")
                sender=partner if role=="a" else "a"
                require(any(s.find(n+sender) for n in ("验收","intel38","测试","intel38")),"sender")
                s.click("接受已选邀请")
        stage="exchange"
        if keycheck:
            time.sleep(12)
            for i in range(8):
                s=Screen();s.save("key-error-"+str(i))
                if s.find("secrettool") or s.find("libsecret"):
                    require(not (chat/".vault").exists(),"unexpected key")
                    print("KEY_ERROR",role,flush=True)
                    return
                time.sleep(3)
            raise RuntimeError("guidance")
        if PLATFORM=="macos":
            threading.Thread(target=observe,args=(proc,phase,args.evidence),daemon=True).start()
        if phase not in ("old","old_restart"):
            time.sleep(7)
            s=Screen();s.save("accepted")
            if s.find("关闭连接设置"):s.click("关闭连接设置")
        if phase in ("reboot","restart"):
            for i in range(32):
                time.sleep(2)
                s=Screen()
                if i in (0,3,7,14,22,31):s.save("readback-"+str(i))
                if s.find("763421") and s.find("825631") and s.find(COMPOSE):
                    s.save("history-visible")
                    print("RESTORED",phase,role,"2/2",time.time_ns(),flush=True)
                    if PLATFORM=="macos":intel_search("763421")
                    return
            raise RuntimeError("old messages not visible")
        s=wait(COMPOSE,125,True)
        s.save("connected")
        print("CONNECTED",phase,role,time.time_ns(),flush=True)
        outgoing="763421" if role=="a" else "825631"
        incoming="825631" if role=="a" else "763421"
        s.click(COMPOSE)
        gui.write(outgoing,interval=.08)
        gui.press("enter")
        wait(incoming,100)
        time.sleep(5)
        s=Screen()
        s.save("both")
        require(s.find(outgoing) and s.find(incoming) and not s.find("发送失败"),"delivery")
        print("SEED BOTH MARKERS",PLATFORM,flush=True)
        if PLATFORM=="macos":
            stage="search"
            intel_search(incoming)

    except Exception as ex:
        group_outcome="failure"
        if group:
            (Path(os.environ["RUNNER_TEMP"])/("group-failed-"+role)).touch()
        print("STOP",phase,role,stage,type(ex).__name__,[f.lineno for f in traceback.extract_tb(ex.__traceback__) if f.filename==__file__],flush=True)
        if stage in ("workspace","invite","exchange","group"):Screen().save("stop")
        raise
    finally:
        complete=group_prepare_exit(group_outcome,capture_watcher) if group else True
        if group:
            require((Path(os.environ["RUNNER_TEMP"])/"group-exit-release").is_file(),"shared group exit release")
            capture_stop.set()
        if role=="a" and flag("invited").exists():
            try:peer("done")
            finally:
                if proc.poll() is None:proc.terminate();proc.wait(15)
        if proc.poll() is None:proc.terminate();proc.wait(15)
        if group:
            append_event(args.evidence/"group-timeline.jsonl",role=role,event="client-exited",alive=alive_roles(Path(os.environ["RUNNER_TEMP"])))
        audit()
        if group and not complete and group_outcome=="success":
            raise RuntimeError("group final evidence incomplete")

def observe(proc,round_name,folder):
    # Only boolean diagnostics of this QA process. Never write raw samples or screen contents of system dialogs.
    import Quartz
    from AppKit import NSWorkspace
    for delay in (3,10,15,18,20):
        time.sleep(delay)
        if proc.poll() is not None:return
        try:
            windows=Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0)
            prompt=any(w.get("kCGWindowOwnerName") in ("SecurityAgent","CoreServicesUIAgent","LocalAuthenticationRemoteService","authorizationhost") for w in windows)
            front=NSWorkspace.sharedWorkspace().frontmostApplication()
            fg=front.processIdentifier()==proc.pid
            worker=subprocess.call([os.path.join(os.environ["RUNNER_TEMP"],"key-thread"),str(proc.pid)])
            print("KEY_WORKER",round_name,time.time_ns(),{0:"present",1:"absent"}.get(worker,"unavailable"),"system_window",prompt,"client_foreground",fg,flush=True)
            r=subprocess.run(["/usr/bin/sample",str(proc.pid),"1","10","-file","/dev/stdout"],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=9)
            data=r.stdout.split(b"Total number in stack")[0]
            print("PROBE",round_name,time.time_ns(),"foreground",fg,"system_window",prompt,"sample",r.returncode,len(data)>500,
                  "chat_keychain",b"chat-keychain" in data,"keychain_api",any(t in data for t in (b"SecItemCopyMatching",b"SecKeychainFindGenericPassword",b"SecKeychainItemCopyContent",b"SecKeychainSearchCopyNext",b"get_generic_password")),
                  "security_framework",b"(in Security)" in data,flush=True)
            del data,r
        except Exception as exc:
            print("PROBE unavailable",round_name,type(exc).__name__,flush=True)

def flag(name):
    return Path("sync-"+phase+"-"+name)
def mark(name):
    flag(name).touch()
    print("MARK",phase,role,name,time.time_ns(),flush=True)
def peer(name):
    for _ in range(480):
        if flag("peer-"+name).exists():return
        if flag("aborted").exists():raise RuntimeError("peer stopped")
        time.sleep(1)
    raise TimeoutError("peer")
def snapshot():
    return {f.relative_to(chat):hashlib.sha256(f.read_bytes()).digest()
            for f in chat.rglob("*") if f.is_file() and (f.name==".vault" or f.suffix==".json")}
failed=[]
prior=None
for phase in ("new","direct","switch","seed","reboot","restart"):
    stage="install"
    print("START",phase,time.time_ns(),flush=True)
    args=SimpleNamespace(evidence=Path("evidence")/role/phase)
    args.evidence.mkdir(parents=True,exist_ok=False)
    try:
        if phase=="new":
            require(not chat.exists(),"dedicated fresh QA profile required")
        if phase in ("direct","switch","seed") and chat.exists():
            # Fresh 0.1.5 seed. Preserve the isolated candidate-only profile separately.
            chat.rename(chat.with_name("saved-before-"+phase))
        if phase in ("reboot","restart"):
            require(prior is not None and snapshot()==prior,"seed archive missing or changed")
        source=Path("old" if PLATFORM=="macos" and phase in ("seed","reboot") else "packages")
        digest=(source/"SHA256SUMS.txt").read_text().split()[0].lower()
        expected=("034b8643c66bf4a0a44ba0c9d89bbec6761677743370b12eaa35c348ca114c0f" if source.name=="old" else
                  "9f913d29f3a09836f70da9ec645d89f45726eb00fabc2845a2e5ab03e124c4b6" if PLATFORM=="macos" else
                  "d97b2959f5d5b5a42a83edd0a63dfc4e11d82de329a2fa0a6945b314dfc224c1")
        require(digest==expected,"package provenance")
        print("PACKAGE",phase,PLATFORM,digest,flush=True)
        exe=install(source,where,digest)
        if PLATFORM=="macos":
            import platform
            require(platform.machine()=="x86_64","Intel required")
            subprocess.run(["lipo",str(exe),"-verify_arch","x86_64"],check=True)
            print("INTEL verified",phase,flush=True)
        if phase in ("reboot","restart"):
            require(snapshot()==prior,"install changed history")
            print("PRESERVED on install",phase,flush=True)
        scenario(exe)
    except Exception as error:
        failed.append(phase)
        print("QA stopped",phase,stage,type(error).__name__,flush=True)
    finally:
        now=snapshot()
        if phase in ("new","direct","switch","seed"):
            valid=len(now)==3 and (chat/".vault").is_file() and all(x.open("rb").read(4)==b"JJH2" for x in chat.rglob("*.json"))
            if not valid:failed.append(phase)
            if valid and phase=="seed":prior=now
            print("SEALED PAIR",phase,valid,flush=True)
        else:
            print("UNCHANGED",phase,prior is not None and now==prior,flush=True)
            if prior is None or now!=prior:failed.append(phase)
        mark("done")
        peer("release")
print("FAILED PHASES",sorted(set(failed)),flush=True)
sys.exit(int(bool(failed)))
