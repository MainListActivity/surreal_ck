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
from build6_observation import alive_roles, append_event, capture_status, connection_states, expected_minutes, meeting_target, publish_capture_status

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
        require(info.get("CFBundleShortVersionString")=="0.1.5" and str(info.get("CFBundleVersion"))==("4" if source.name=="old" else "7"),"installed macOS version/build")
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
            line = "".join(char for char, _ in chars).replace("吉吉客户端合成测试3","吉吉客户端合成测试a")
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
            if stage=="mac-loopback" and (dest.scheme,dest.netloc,dest.path)==('http','127.0.0.1:43123','/auth/callback'):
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
        require(phase in ("new","restart","old","old_restart","reboot","group","seed"),"isolated browser phase")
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
        if phase=="restart" and partner=="c" and os.getenv("PHONE")!="true":
            # Preserve session cookies in the same running system browser.
            subprocess.Popen(["google-chrome","--no-first-run","--no-default-browser-check",
                "--user-data-dir="+str(browser_profile),"--remote-debugging-port=0","about:blank"],
                stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            marker=browser_profile/"DevToolsActivePort"
            for _ in range(100):
                if marker.is_file() and len(marker.read_text().splitlines())>=2:break
                time.sleep(.2)
            port,path=marker.read_text().splitlines()[:2]
            require(port.isdecimal() and re.fullmatch(r"/devtools/browser/[a-f0-9-]+",path),"disposable browser")
            browser=pw.chromium.connect_over_cdp(f"ws://127.0.0.1:{port}{path}")
            context=browser.contexts[0]
        else:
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
    if PLATFORM=="linux" and phase=="restart" and partner=="c" and os.getenv("PHONE")!="true":
        # Minimize the disposable blank tab before returning to the exact
        # login window. Searching by PID can select a hidden toolkit window.
        time.sleep(2)
        for tab in context.pages:
            session=context.new_cdp_session(tab)
            window=session.send("Browser.getWindowForTarget")
            session.send("Browser.setWindowBounds",{"windowId":window["windowId"],"bounds":{"windowState":"minimized"}})
        for _ in range(8):
            subprocess.run(["xdotool","windowactivate",login_window])
            time.sleep(1)
            if subprocess.check_output(["xdotool","getactivewindow"],text=True).strip()==login_window:break
        else:raise RuntimeError("client not foreground after callback")
        return
    browser.close()

def file_buttons(image):
    from PIL import ImageChops
    r,g,b=image.convert("RGB").split()
    mask=ImageChops.multiply(r.point(lambda v:255 if v>240 else 0), b.point(lambda v:255 if v<105 else 0))
    mask=ImageChops.multiply(mask,g.point(lambda v:255 if 185<v<235 else 0))
    def spans(flags):
        start=None
        for i,flag in enumerate(flags+[0]):
            if flag and start is None:
                start=i
            if not flag and start is not None:
                yield start,i
                start=None
    left,top0=(0,490) if PLATFORM=="windows" else (100,620)
    panel=mask.crop((left,top0,650,990))
    for top,bottom in spans(panel.getprojection()[1]):
        if 26<=bottom-top<=42:
            for left,right in spans(panel.crop((0,top,panel.width,bottom)).getprojection()[0]):
                if 50<=right-left<=160:
                    yield ((0 if PLATFORM=="windows" else 100)+(left+right)//2,top0+(top+bottom)//2,right-left)


def transfer_pair():
    import hashlib
    from pathlib import Path
    confirmations={}
    saved_files={}
    if PLATFORM=="linux":
        window_id=subprocess.check_output(["xdotool","getactivewindow"]).strip()
        subprocess.run(["xdotool","windowmove",window_id,"100","30","windowsize",window_id,"1120","930"],check=True)
    time.sleep(1)
    def wait_offer(sender):
        deadline=time.monotonic()+180
        captured=False
        while time.monotonic()<deadline:
            screen=Screen()
            if screen.find("选择位置并接收"):
                return screen,screen.find("选择位置并接收")
            if screen.find(args.nonce+".bin") or screen.find("131071"):
                accept=[(x,y) for x,y,width in file_buttons(screen.image) if 115<=width<=150]
                if len(accept)==1:
                    return screen,accept[0]
            if not captured and (screen.find("对方请求发送文件") or screen.find("接收请求")):
                screen.save(sender+"-pending")
                captured=True
            gui.moveTo(325,min(gui.size().height-64,875))
            gui.scroll(-6)
            time.sleep(.6)
        screen.save(sender+"-offer-timeout")
        raise RuntimeError("offer not visible")
    def select_path(path, label):
        time.sleep(2)
        if PLATFORM=="windows":
            from pywinauto import Desktop
            dialog=Desktop(backend="win32").window(process=current_pid,class_name="#32770")
            dialog.wait("visible enabled",timeout=18)
            dialog.set_focus()
            dialog.child_window(class_name="Edit",found_index=0).set_edit_text(str(path))
            dialog.child_window(control_id=1).click_input()
            dialog.wait_not("visible",timeout=16)
            return
        Screen().save(label+"-dialog")
        active=subprocess.check_output(["xdotool","getactivewindow","getwindowname"],text=True).strip()
        require(active and ("文件" in active or "Open" in active or "Save" in active), "file dialog")
        window=subprocess.check_output(["xdotool","getactivewindow"]).strip()
        def changed():
            return subprocess.check_output(["xdotool","getactivewindow"]).strip()!=window
        def key(keys):
            require(not changed(),"picker focus changed")
            subprocess.run(["xdotool","key","--clearmodifiers",keys],check=True)
            time.sleep(.8)
        def confirm():
            key("Return")
            time.sleep(.8)
            return changed()
        def paste(value):
            subprocess.run(["xclip","-selection","clipboard"],input=str(value).encode(),check=True)
            key("ctrl+a")
            key("BackSpace")
            key("ctrl+v")
        if path.exists():
            key("alt+Home")
            key("ctrl+l")
            paste(path)
            Screen().save(label+"-location")
            if confirm():
                return
            if confirm():
                return
            key("Escape")
            if changed():
                raise RuntimeError("file selection cancelled")
            key("alt+Home")
            # Click the row of the synthetic file, never a match in chat.
            screen=Screen()
            hits=list(screen.matches(path.name)) or list(screen.matches("131.1 kB"))
            rows=[(x,y) for x,y in hits if 450<x<1100 and 420<y<1000]
            require(rows,"missing fixture row")
            gui.doubleClick(*max(rows,key=lambda hit:hit[1]),interval=.12)
            time.sleep(2)
            if changed():
                return
        else:
            # GTK starts with focus on the suggested filename.
            paste(path)
            Screen().save(label+"-destination")
        if confirm():
            return
        if not changed():
            geometry=subprocess.check_output(["xdotool","getwindowgeometry","--shell",window],text=True)
            box=dict(line.split("=",1) for line in geometry.splitlines() if "=" in line)
            require(700<int(box["WIDTH"])<950 and 275<int(box["HEIGHT"])<700,"unexpected GTK chooser")
            gui.click(int(box["X"])+int(box["WIDTH"])-36,int(box["Y"])+int(box["HEIGHT"])-24)
            time.sleep(2)
        if changed():
            return
        Screen().save(label+"-picker-stuck")
        raise RuntimeError("picker did not close")
    for sender in "ab":
        data=hashlib.shake_256((sender+args.nonce).encode()).digest(131071)
        digest=hashlib.sha256(data).hexdigest()
        file=Path.home()/("zz-test-"+sender+"-"+args.nonce+".bin")
        require(not file.exists(),"destination collision")
        started=time.time()
        if args.role==sender:
            file.write_bytes(data)
            print("Sending",sender,len(data),digest,flush=True)
            screen=wait("选择文件",90,True)
            screen.save(sender+"-panel")
            screen.click("选择文件")
            select_path(file,sender)
            screen=wait("待发送",40,True)
            screen.save(sender+"-source")
            require(screen.find("zz-test-"+sender) or screen.find(args.nonce+".bin"),"source label")
            row=screen.find("选择文件")
            require(row,"file control row")
            # The explanatory note repeats the button text. Check both enabled buttons on the same row.
            controls=[(x,y) for x,y,width in file_buttons(screen.image) if abs(y-row[1])<16 and 78<=width<=98]
            require(len(controls)==2 and 87<controls[1][0]-controls[0][0]<106,"file actions")
            gui.click(*controls[1])
            screen=wait("对方已校验",150,True)
            screen.save(sender+"-ack")
            print("Confirmed by recipient",sender,flush=True)
        else:
            screen,accept=wait_offer(sender)
            screen.save(sender+"-offer")
            gui.click(*accept)
            select_path(file,sender)
            screen=wait("已校验并保存",50,True)
            screen.save(sender+"-saved")
            received=file.read_bytes()
            require(received==data,"file mismatch")
            print("Verified received bytes",args.role,len(received),hashlib.sha256(received).hexdigest(),flush=True)
        ended=time.time()
        confirmations[sender]=(started,ended)
        saved_files[file]=digest
        append_event(args.evidence/"time-timeline.jsonl",event="confirmed-transfer",direction="send" if args.role==sender else "receive",
                     bytes=len(data),sha256=digest,started_at_unix=started,confirmed_observed_at_unix=ended)
        time.sleep(5)
    return confirmations,saved_files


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
assert account["email"]=="qa-jiji-cand-1230-"+("a" if role=="a" else partner)+"@qa.maplayer.top"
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
def verify_switch():
    global stage
    stage="workspace"
    def header(label):
        time.sleep(3)
        s=Screen()
        s.save(label+"-start")
        matches=[xy for k in ("cand测试"+label,"测试"+label,"cand测试","cand") for xy in s.matches(k) if xy[0]<gui.size().width*.3 and xy[1]<gui.size().height*.26]
        require(matches,"workspace label")
        gui.click(*matches[0])
        p=wait("退出登录",18)
        p.save(label+"-account")
        return p
    panel=header("a")
    for dest in (partner,"a"):
        label=next((k for k in ("cand测试"+dest,"测试"+dest,"cand1230"+dest) if any(x>gui.size().width*.45 for x,y in panel.matches(k))),None)
        require(label,"target missing")
        candidates=[(abs(y-v),u,v) for x,y in panel.matches(label) for u,v in panel.matches("进入此工作区") if x>gui.size().width*.45 and u>x and abs(y-v)<38]
        require(candidates,"button")
        gui.click(*min(candidates)[1:])
        time.sleep(9)
        s=Screen();s.save("switch-"+dest)
        if s.find("关闭账号面板"):s.click("关闭账号面板")
        time.sleep(2)
        s=Screen();s.save("home-"+dest)
        require(any(x<gui.size().width*.3 for k in ("cand测试"+dest,"测试"+dest) for x,y in s.matches(k)),"wrong workspace")
        require(not any(s.find(v+args.nonce) for v in ("32","84","zz-test-a-","zz-test-b-")),"foreign content")
        print("WORKSPACE HOME",dest,"no prior rows",flush=True)
        if dest!= "a":
            if s.find("文件"):
                hits=[xy for xy in s.matches("文件") if xy[0]<gui.size().width*.16 and xy[1]<gui.size().height*.72]
                if hits:
                    gui.click(*hits[0]);time.sleep(4)
                    f=Screen();f.save("foreign-files")
                    require(not f.find(args.nonce),"foreign receipt")
            panel=header(dest)
    panel=header("a")
    panel.click("退出登录")
    time.sleep(6)
    if PLATFORM=="windows":
        from pywinauto import Desktop
        windows_client(True)
    elif PLATFORM=="macos":
        from AppKit import NSRunningApplication
        NSRunningApplication.runningApplicationWithProcessIdentifier_(current_pid).activateWithOptions_(3)
    else:
        subprocess.run(["xdotool","search","--onlyvisible","--pid",str(current_pid),"windowactivate"],check=False)
    stage="login"
    login=wait(LOGIN,20)
    login.save("signed-out")
    require(not login.find(args.nonce),"visible after logout")
    print("LOGOUT no prior rows",flush=True)

def check_mac_prompt():
    import ApplicationServices as ax
    from AppKit import NSWorkspace
    def attr(obj,key):
        rc,value=ax.AXUIElementCopyAttributeValue(obj,key,None)
        return value if rc==0 else None
    def walk(obj,d=0):
        yield obj
        if d<7:
            for child in attr(obj,"AXChildren") or []:yield from walk(child,d+1)
    for _ in range(14):
        front=NSWorkspace.sharedWorkspace().frontmostApplication()
        if front.bundleIdentifier()=="com.apple.SecurityAgent":
            app=ax.AXUIElementCreateApplication(front.processIdentifier())
            for win in attr(app,"AXWindows") or []:
                nodes=list(walk(win))
                if not any("top.maplayer.collaboration.history" in str(attr(x,"AXValue")) for x in nodes if attr(x,"AXRole")=="AXStaticText"):continue
                deny=[x for x in nodes if attr(x,"AXRole")=="AXButton" and attr(x,"AXTitle") in ("Deny","拒绝")]
                if len(deny)==1:
                    print("KEYCHAIN explicit deny",ax.AXUIElementPerformAction(deny[0],"AXPress")==0,flush=True)
                    return
        time.sleep(1)
    print("KEYCHAIN no matching denial dialog",flush=True)

group_last = None
group_confirmed_links = set()
group_sequence = 0


def group_peer_guard():
    if globals().get("group", False) and any(
        (Path(os.environ["RUNNER_TEMP"]) / ("group-failed-" + r)).exists()
        for r in "abc" if r != role
    ):
        raise RuntimeError("group peer failed before completion")


def exact_hits(screen, labels):
    for table in (screen.block, screen.lines, *screen.extra):
        hits = []
        for words in table.values():
            text = "".join(compact(w["text"]) for w in words)
            if any(text == compact(label) for label in labels):
                left = min(int(w["left"]) for w in words)
                right = max(int(w["left"])+int(w["width"]) for w in words)
                top = min(int(w["top"]) for w in words)
                bottom = max(int(w["top"])+int(w["height"]) for w in words)
                hits.append((round((left+right)/2*screen.scale), round((top+bottom)/2*screen.scale)))
        if hits:
            return hits
    return []


def gold_at(screen, xy):
    # Match the known visible enabled button, not a nearby arbitrary control.
    x,y = (round(c/(screen.scale*2)) for c in xy)
    im = screen.image
    region = im.crop((max(0,x-11),max(0,y-9),min(im.width,x+12),min(im.height,y+10))).convert("RGB")
    pixels = list(region.getdata())
    return bool(pixels) and sum(r>225 and 175<g<245 and b<145 for r,g,b in pixels) > len(pixels)*.22


def group_observe(event, screen=None, force=False, enforce=True):
    global group_last,group_confirmed_links,group_sequence
    screen=screen or Screen()
    base=Path(os.environ["RUNNER_TEMP"])
    lines=[]
    if event in ("link-wait","joined-readback"):
        screen.find("网络中断")
    for table in (screen.lines,screen.block,*screen.extra):
        lines.extend("".join(w["text"] for w in row) for row in table.values())
        lines.append("收到的邀请")
    links=connection_states(lines,role) if screen.client_foreground else {r:"unknown" for r in "abc" if r!=role}
    recovering=bool(screen.client_foreground and screen.find("网络中断") and screen.find("自动重连"))
    ready=bool(screen.client_foreground and screen.find("你已连接所有成员") and screen.find("大家均已加入"))
    # The formal roster only includes peers with a confirmed, non-recovering
    # channel supporting groups (parallel_screen.rs group_peer_ready).
    if screen.client_foreground and not recovering and event in ("link-wait","link-confirmed","joined-readback","joined-confirmed"):
        roster=set(r for r,_ in member_rows(screen,False))
        for r in roster:
            if links.get(r)=="unknown":links[r]="connected"
        if ready and event.startswith("joined"):
            for r in links:
                if links[r]=="unknown" and r in group_confirmed_links:links[r]="connected"
    view="settings" if screen.find("实验功能") else "room" if screen.find(COMPOSE) else "unknown"
    alive=alive_roles(base)
    alive_observed_ns=time.monotonic_ns()
    state=(links,recovering,ready,view,alive,screen.client_foreground)
    if force or state != group_last:
        group_sequence+=1
        name=f"group-state-{group_sequence:04d}"
        screen.save(name)
        append_event(args.evidence/"group-timeline.jsonl", role=role, event=event,
                     links=links,recovering=recovering,joined_ready=ready,view=view,client_foreground=screen.client_foreground,
                     alive=alive,capture_start_ns=screen.capture_start_ns,capture_end_ns=screen.capture_end_ns,
                     alive_observed_ns=alive_observed_ns,
                     screenshot=name+".png" if (args.evidence/(name+".png")).is_file() else None)
        group_last=state
    group_confirmed_links.update(p for p,value in links.items() if value=="connected")
    if enforce and group_confirmed_links and recovering and all(value is True for value in alive.values()):
        raise RuntimeError("observed reconnect while all three clients alive")
    return links,ready,recovering


def barrier(name,others="abc"):
    base=Path(os.environ["RUNNER_TEMP"])
    (base/(name+role)).touch()
    deadline=time.monotonic()+420
    while time.monotonic()<deadline:
        group_peer_guard()
        if all((base/(name+r)).exists() for r in others):return
        group_observe("barrier-"+name)
        time.sleep(1)
    raise RuntimeError("group timeout")


def press_text(label,seconds=35):
    screen=wait(label,seconds,True)
    screen.save(label)
    screen.click(label)
    time.sleep(2)


def press_group_button(labels,heading,seconds):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        group_peer_guard()
        screen=Screen()
        group_observe("button-wait",screen)
        top=screen.find(heading)
        choices=[pt for pt in exact_hits(screen,labels) if top and pt[1]>top[1] and gold_at(screen,pt)]
        if not choices and (top or screen.find("群聊邀请") or screen.find("已加入的群聊") or screen.find("关闭连接设置")):
            candidates=list(enabled_group_actions(screen))
            if len(candidates)==1 and (not top or candidates[0][1]>top[1]):
                choices=candidates
        if len(choices)==1:
            screen.save("group-button-"+labels[0])
            append_event(args.evidence/"group-timeline.jsonl",role=role,event="before-group-action",
                         action="create" if labels[0]=="创建或加入群聊" else "join",
                         alive=alive_roles(Path(os.environ["RUNNER_TEMP"])))
            gui.click(*choices[0])
            time.sleep(2)
            group_observe("button-click",force=True)
            return
        if not top:
            gui.scroll(-3,x=int(gui.size().width*.60),y=int(gui.size().height*.68))
        time.sleep(.6)
    raise RuntimeError("unique enabled group button not found")


def wait_links(peers,seconds=110):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        group_peer_guard()
        links,_,recovering=group_observe("link-wait")
        if not recovering and all(links.get(p)=="connected" for p in peers):
            group_observe("link-confirmed",force=True)
            return
        time.sleep(.6)
    raise RuntimeError("peer connection not visibly confirmed")


def member_rows(screen,invite):
    # Real 44 px controls: white invitation rows inside a grey card, grey
    # roster rows on white. Resolve names from that row only, not the title.
    im=screen.image
    require(im.size==(1440,1600),"group display")
    color=(255,255,255) if invite else (245,246,248)
    start=None
    for y in range(220,1490):
        if im.getpixel((1170,y))[:3]==color:
            if start is None:start=y
            continue
        if start is None:continue
        top,start=start,None
        if not 42<=y-top<=46:continue
        if invite and im.getpixel((1170,top-2))[:3]!=(245,246,248):continue
        region=im.crop((78,top,660,y)).convert("L")
        roles=set()
        for factor in (3,2,4):
            buf=io.BytesIO()
            region.resize((region.width*factor,region.height*factor)).save(buf,format="PNG")
            result=subprocess.run(["tesseract","stdin","stdout","--psm","7","-l","eng"],input=buf.getvalue(),capture_output=True,check=True,timeout=10)
            words=compact(result.stdout.decode())
            roles.update(r for r in "abc" if "1230"+r in words or "123o"+r in words)
            if len(roles)==1:break
        print("Member row",role,"invite" if invite else "roster",top,sorted(roles),flush=True)
        if len(roles)==1:yield roles.pop(),(212,(top+y)//2)


def enabled_group_actions(screen):
    # Left-aligned primary buttons only. Exclude selected member rows,
    # navigation, the top add-channel control, and the underlying composer.
    im=screen.image
    start=None
    for y in range(250,1460):
        strip=[im.getpixel((x,y))[:3] for x in range(89,169,4)]
        if sum(r>232 and 185<g<240 and b<125 for r,g,b in strip)>=6:
            if start is None:start=y
            continue
        if start is not None:
            if 29<=y-start<=50:yield (135,(y+start)//2)
            start=None


def group_round():
    global stage
    stage="group"
    win=subprocess.check_output(["xdotool","getactivewindow"]).strip()
    subprocess.run(["xdotool","windowmove",win,"60","25","windowsize",win,"1260","1490"],check=True)
    time.sleep(3)
    menu=Screen();menu.save("new-session")
    entries=[pt for pt in menu.matches("连接设置") if 400<pt[0]<1100]
    if not entries:
        entries=[pt for pt in menu.matches("收到的邀请") if 400<pt[0]<1100]
    require(len(entries)==1,"unique real connection settings entry")
    gui.click(*entries[0]);time.sleep(3)
    Screen().save("settings")
    press_text("启用多会话",30)
    wait("新增成员连接").save("parallel")
    barrier("online")
    used=False
    peers=[]
    for pair in ("ab","ac","bc"):
        if role in pair:
            if used:
                screen=wait("新增成员连接",40)
                buttons=[pt for pt in screen.matches("新增成员连接") if gold_at(screen,pt)]
                require(len(buttons)==1,"direct channel action")
                gui.click(*buttons[0]);time.sleep(3)
            used=True
        barrier("ready"+pair)
        time.sleep(6)
        if role==pair[0]:
            screen=Screen();screen.save("offer-"+pair)
            dest=pair[1]
            offers=[pt for r,pt in member_rows(screen,True) if r==dest]
            require(len(set(offers))==1,"unique invite")
            gui.click(*offers[0])
        if role==pair[1]:
            deadline=time.monotonic()+120
            while time.monotonic()<deadline:
                group_peer_guard()
                s=Screen()
                group_observe("inbound",s)
                actions=list(enabled_group_actions(s))
                if len(actions)==1 and (s.find("接受邀请") or s.find("拒绝邀请") or s.find("的邀请")):
                    s.save("accept-"+pair)
                    gui.click(*actions[0]);time.sleep(2)
                    break
            else:raise RuntimeError("inbound invite")
        barrier("paired"+pair)
        if role in pair:
            peers.append(pair[1] if role==pair[0] else pair[0])
            wait_links(peers)
        group_observe("pair-confirmed-"+pair,force=True)
    wait_links([p for p in "abc" if p!=role])
    if role=="a":
        for dest in "bc":
            s=Screen()
            s.save("roster-"+dest)
            pts=[pt for r,pt in member_rows(s,False) if r==dest]
            require(len(set(pts))==1,"unique member")
            gui.click(*pts[0]);time.sleep(2)
        press_group_button(("创建或加入群聊",),"创建在线群聊",35)
    else:
        press_group_button(("加入群聊","重新加入"),"群聊邀请与已加入的群聊",150)
    barrier("joined")
    deadline=time.monotonic()+130
    while time.monotonic()<deadline:
        group_peer_guard()
        links,ready,recovering=group_observe("joined-readback")
        if ready and not recovering and all(x=="connected" for x in links.values()):
            break
        time.sleep(.6)
    else:raise RuntimeError("group not actually ready")
    group_observe("joined-confirmed",force=True)
    barrier("joined-confirmed")
    press_text("关闭连接设置")
    s=Screen();s.save("sessions")
    # The verified 1260x1490 desktop layout has three filter pills.
    # Confirm the gold background moves from All to Groups, then require
    # that the two private sessions disappear before selecting the room.
    def warm(screen,x,y):
        r,g,b=screen.image.getpixel((x,y))[:3]
        return r>235 and 210<=g<253 and b<222
    require(s.image.size==(1440,1600) and warm(s,174,236) and not warm(s,330,234),"initial filter")
    gui.click(330,243);time.sleep(2)
    s=Screen();s.save("group-list")
    require(warm(s,330,234) and not warm(s,174,236),"active group filter")
    require(warm(s,177,301) and not warm(s,177,379) and not warm(s,177,457),"one group row")
    gui.click(264,298);time.sleep(2)
    stage="exchange"
    s=wait(COMPOSE);s.save("room")
    require(s.client_foreground and not s.find("暂时不能发送"),"group room")
    barrier("room")
    messages={r:prefix+args.nonce for r,prefix in zip("abc",("36","47","58"))}
    s.click(COMPOSE);gui.write(messages[role],interval=.12);time.sleep(2);gui.press("enter")
    append_event(args.evidence/"group-timeline.jsonl",role=role,event="sent-once",alive=alive_roles(Path(os.environ["RUNNER_TEMP"])))
    deadline=time.monotonic()+65
    while time.monotonic()<deadline:
        group_peer_guard()
        s=Screen()
        composer=s.find(COMPOSE)
        # Read only the active conversation's message area; never a search
        # result, list preview or the unsent composer text.
        hits=[sum(gui.size().width*.35<x<gui.size().width*.98 and gui.size().height*.10<y<(composer[1]-22 if composer else 0)
                  for x,y in s.matches(m)) for m in messages.values()]
        s.save("delivery-screen")
        group_observe("delivery-readback",s)
        if s.client_foreground and composer and hits==[1,1,1] and not any(s.find(k) for k in ("发送失败","暂时不能发送","网络中断")):
            break
        time.sleep(.6)
    else:raise RuntimeError("three distinct message bubbles not confirmed")
    s.save("three")
    require((args.evidence/"three.png").is_file(),"missing three-bubble screenshot")
    append_event(args.evidence/"group-timeline.jsonl",role=role,event="three-readback",counts=hits,
                 alive=alive_roles(Path(os.environ["RUNNER_TEMP"])),screenshot="three.png")
    print("GROUP",role,hits,flush=True)
    barrier("delivered")


def raw_group_capture(pid):
    """Independent from OCR and the application's main test wait.

    The failure/exit marker is shared by the three Xvfb clients. Each watcher
    records its own actual full-screen raw frame while the app still owns the
    foreground, or a specific unavailable reason. No window is focused or
    manipulated by this watcher and no browser/credential page is captured.
    """
    base=Path(os.environ["RUNNER_TEMP"])
    target=args.evidence/"before-group-exit.png"
    def foreground():
        return int(subprocess.check_output(["xdotool","getactivewindow","getwindowpid"],text=True,timeout=3).strip())==pid
    result={"state":"unavailable","reason":"capture-not-started"}
    try:
        if alive_roles(base).get(role) is not True:
            result={"state":"unavailable","reason":"client-already-exited-or-unknown"}
        elif not foreground():
            result={"state":"unavailable","reason":"client-not-foreground"}
        else:
            capture_start=time.monotonic_ns()
            data=subprocess.check_output(["import","-silent","-window","root","png:-"],timeout=8)
            capture_end=time.monotonic_ns()
            if not foreground():
                result={"state":"unavailable","reason":"foreground-changed"}
            elif not data.startswith(b"\x89PNG\r\n\x1a\n"):
                result={"state":"unavailable","reason":"not-a-PNG-frame"}
            else:
                target.write_bytes(data)
                result={"state":"captured","screenshot":target.name,
                        "capture_start_ns":capture_start,"capture_end_ns":capture_end,
                        "alive":alive_roles(base)}
    except subprocess.TimeoutExpired:
        result={"state":"unavailable","reason":"capture-command-timeout"}
    except (OSError,subprocess.CalledProcessError,ValueError) as ex:
        result={"state":"unavailable","reason":type(ex).__name__}
    published=publish_capture_status(base,role,result)
    append_event(args.evidence/"group-capture.jsonl",role=role,event="raw-before-exit",
                 accepted=published,**result)
    # A late frame cannot be counted as a pre-release witness.
    if not published and target.is_file():
        target.rename(args.evidence/"late-group-frame-not-used.png")


def group_capture_watcher(pid,stop):
    base=Path(os.environ["RUNNER_TEMP"])
    while not stop.wait(.2):
        if (base/"group-exit-request").exists() or any((base/("group-failed-"+r)).exists() for r in "abc"):
            raw_group_capture(pid)
            return


def group_prepare_exit(event,watcher):
    """Release the three clients together only after every live client has
    a raw frame or an explicit unavailable result. Business deadlines stay
    unchanged: this is a bounded post-result evidence/cleanup interval.
    """
    base=Path(os.environ["RUNNER_TEMP"])
    if event=="failure":
        (base/("group-failed-"+role)).touch()
    (base/"group-exit-request").touch()
    # The independent capture worker does not wait for OCR (up to multiple
    # 45s subprocesses). Its own commands are bounded at 3 + 8 + 3 seconds.
    deadline=time.monotonic()+45
    while time.monotonic()<deadline:
        if all(capture_status(base,r) is not None for r in "abc"):
            break
        time.sleep(.2)
    # If the worker was unavailable or a process had already exited, record
    # that fact before permitting any intentional termination. The other
    # screenshots are not evidence that this missing role was captured.
    for r in "abc":
        if capture_status(base,r) is None:
            alive=alive_roles(base).get(r)
            reason="capture-worker-no-receipt-within-cleanup-window" if alive is True else "client-not-started-or-already-exited" if alive is False else "client-liveness-unknown"
            publish_capture_status(base,r,{"state":"unavailable","reason":reason})
    evidence={r:capture_status(base,r) for r in "abc"}
    require(all(v is not None for v in evidence.values()),"group cleanup receipts unavailable")
    # The capture protocol is shared by all three roles. Release only once
    # every definitive status is present; no role terminates first during
    # another role's capture. A worker returning late is not counted.
    (base/"group-exit-release").touch()
    watcher.join(timeout=1)
    complete=all(v["state"]=="captured" for v in evidence.values())
    append_event(args.evidence/"group-timeline.jsonl",role=role,event="exit-intent",
                 evidence_complete=complete,peer_evidence=evidence,alive=alive_roles(base))
    return complete

def header():
    s=Screen()
    if not s.find("关闭账号面板") and not s.find("清除当前账号"):
        if PLATFORM=="macos" and not any(s.find(k) for k in ("cand","测试a")):
            gui.press("esc");time.sleep(2);s=Screen();s.save("before-header")
        pts=[pt for k in ("cand测试","cand","测试a") for pt in s.matches(k) if pt[0]<gui.size().width*.3 and pt[1]<gui.size().height*.26]
        if not pts and PLATFORM=="windows" and s.image.size[0]==1024:pts=[(64,48)]
        if not pts and PLATFORM=="macos":
            from AppKit import NSWorkspace
            import Quartz
            require(NSWorkspace.sharedWorkspace().frontmostApplication().processIdentifier()==current_pid,"front")
            w=next(w for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0) if w.get("kCGWindowOwnerPID")==current_pid and w["kCGWindowBounds"]["Width"]>500)
            pts=[(w["kCGWindowBounds"]["X"]+68,w["kCGWindowBounds"]["Y"]+56)]
        require(pts,"account header")
        gui.click(*pts[0]);time.sleep(3)
    s=Screen();s.save("account")
    return s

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


def restore_default():
    if PLATFORM=="windows":
        app=windows_client(True)
        app.restore()
        # Move without resizing. The runner can restore the right edge off screen.
        import ctypes
        require(ctypes.windll.user32.SetWindowPos(app.handle,0,8,8,0,0,0x0001|0x0004),"position default window")
        app.set_focus()
    elif PLATFORM=="linux":
        wid=subprocess.check_output(["xdotool","getactivewindow"]).strip()
        client_bounds()
        x,y,w,h=default_bounds
        subprocess.run(["xdotool","windowmove",wid,str(x),str(y),"windowsize",wid,str(w),str(h)],check=True)
    time.sleep(2)
    actual=client_bounds()
    require(abs(actual[2]-default_bounds[2])<=4 and abs(actual[3]-default_bounds[3])<=4,"default viewport restored")
    append_event(args.evidence/"clear-timeline.jsonl",event="default-viewport",width=actual[2],height=actual[3])


def confirmation_at(label):
    s=header()
    for _ in range(6):
        if (s.find("清除当前账号") or s.find("全部本机记录")) and (PLATFORM!="windows" or _>0):
            break
        x,y,w,h=client_bounds()
        gui.moveTo(x+int(w*.85),y+int(h*.88))
        time.sleep(.5)
        gui.scroll(-6)
        time.sleep(1);s=Screen()
    else:raise RuntimeError("account scope")
    scope="清除当前账号全部本机记录"
    points=list(s.matches(scope))
    if not points:
        # The small viewport can wrap the visible scope label.
        points=list(s.matches("清除当前账号")) or list(s.matches("全部本机记录"))
    require(len(points)==1,"unique current-account clear action")
    s.save(label+"-scope")
    gui.click(*points[0])
    time.sleep(1);Screen().save(label+"-initial")
    s=Screen()
    if not s.find("永久清除"):s=wait("永久清除",12)
    s.save(label+"-confirmation")
    require((args.evidence/(label+"-confirmation.png")).is_file(),"missing confirmation screenshot")
    x,y,w,h=client_bounds()
    def in_client(pt):return pt is not None and x+4<pt[0]<x+w-4 and y+4<pt[1]<y+h-4
    confirms=[p for p in s.matches("永久清除") if in_client(p) and p[0]>x+w*.71]
    cancels=[p for p in s.matches("取消") if in_client(p) and any(abs(p[1]-q[1])<22 for q in confirms)]
    if PLATFORM=="windows" and (w,h)==(916,549) and s.find("永久清除"):
        # The warning repeats the action wording. Require both complete
        # 163x44 outlines on the same footer row, including bottom edges.
        from PIL import Image
        crop=Image.open(args.evidence/(label+"-confirmation.png")).convert("L")
        edges=[(u,v) for u in (549,711,720,882) for v in (479,506)]
        edges.extend((u,v) for u in (590,740) for v in (472,515))
        if x>=0 and y>=0 and 887<=crop.width<=w and 520<=crop.height<=h and all(186<crop.getpixel(pt)<245 for pt in edges):
            require(all(crop.crop((u-45,480,u+45,507)).getextrema()[0]<150 for u in (630,801)),"footer labels")
            cancels=[(x+630,y+493)]
            confirms=[(x+801,y+493)]
    require(len(confirms)==len(cancels)==1 and abs(confirms[0][1]-cancels[0][1])<40,
            "confirmation and cancel both visible in same unscrolled viewport")
    append_event(args.evidence/"clear-timeline.jsonl",event=label,width=w,height=h,controls=2)
    return confirms[0],cancels[0]


def clear_account():
    restore_default()
    original=snapshot()
    _,cancel=confirmation_at("default-cancel")
    gui.click(*cancel);time.sleep(2)
    require(snapshot()==original,"cancel must preserve local records")
    require(not Screen().find("确认永久清除"),"second confirmation cancelled")
    if PLATFORM=="linux":
        wid=subprocess.check_output(["xdotool","getactivewindow"]).strip()
        subprocess.run(["xdotool","windowsize",wid,"480","360"],check=True)
        time.sleep(2)
        bounds=client_bounds()
        require(abs(bounds[2]-480)<=4 and abs(bounds[3]-360)<=4,"actual minimum review viewport")
        _,cancel=confirmation_at("minimum-cancel")
        gui.click(*cancel);time.sleep(2)
        require(snapshot()==original,"minimum viewport cancel must preserve local records")
        restore_default()
    confirm,_=confirmation_at("default-final")
    gui.click(*confirm)
    time.sleep(3);Screen().save("cleared")
    remaining=snapshot()
    print("CLEAR",PLATFORM,"marker",any(chat.glob(".cleared-*")),"remaining",len(remaining),flush=True)
    require(any(chat.glob(".cleared-*")) and remaining=={Path(".vault"):original[Path(".vault")]},"clear readback")
    for path,digest in globals().get("verified_saved_files",{}).items():
        require(path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest()==digest,"separately saved synthetic file retained")


def logout():
    global stage
    stage="logout"
    windows_client(True).maximize();time.sleep(2)
    s=header()
    x,y,w,h=client_bounds()
    gui.moveTo(x+int(w*.87),y+int(h*.85));time.sleep(.4);gui.scroll(15)
    time.sleep(2)
    s=Screen();s.save("exit-button")
    options=list(s.matches("退出登录"))
    if not options:options=list(s.matches("退出登"))
    if not options and s.find("关闭账号面板"):
        # Exit is the only enabled gold button beside browser login.
        login=s.find("在浏览器中登录") or s.find("浏览器中")
        if login:
            pts=[xx for xx in range(login[0]+45,min(x+w,login[0]+235),4) if gold_at(s,(xx,login[1]))]
            if pts and 54<max(pts)-min(pts)<141:options=[((min(pts)+max(pts))//2,login[1])]
    if not options and (w,h)==(916,549) and gold_at(s,(x+748,y+253)) and gold_at(s,(x+792,y+253)):
        options=[(x+768,y+253)]
    if not options:
        # Use the only small gold control above both full workspace buttons.
        pts=[]
        for yy in range(y+120,min(y+h, y+420),6):
            xs=[xx for xx in range(x+w-320,x+w-15,6) if gold_at(s,(xx,yy))]
            if xs and 58<max(xs)-min(xs)<103:pts.append(((max(xs)+min(xs))//2,yy))
        if pts and max(v for u,v in pts)-min(v for u,v in pts)<42:options=[pts[len(pts)//2]]
    require(len(options)==1,"unique visible logout")
    gui.click(*options[0])
    deadline=time.monotonic()+20
    while time.monotonic()<deadline:
        try:
            windows_client(True,timeout=max(.1,deadline-time.monotonic()))
            shown=Screen()
            if shown.find(LOGIN):
                shown.save("logged-out")
                require(not shown.find(args.nonce),"private content")
                print("WINDOWS LOGOUT OK",flush=True)
                return
        except Exception:
            pass
        time.sleep(1)
    raise RuntimeError("actual Windows logout not witnessed")


def meeting():
    global stage
    stage="workspace"
    if PLATFORM=="windows":windows_client(True).maximize();time.sleep(2)
    s=Screen()
    if s.find("关闭账号面板"):s.click("关闭账号面板");time.sleep(2)
    elif s.find("清除当前账号"):gui.press("esc");time.sleep(2)
    x,y,w,h=client_bounds()
    # The Mac window is centered; use its actual bounds, not the left 18%
    # of the monitor. Restrict to its navigation column.
    nav=[p for p in exact_hits(Screen(),("会议",)) if x<p[0]<x+min(96,w*.21) and y<p[1]<y+h*.95]
    if not nav:
        nav=[p for p in Screen().matches("会议") if x<p[0]<x+min(96,w*.21) and y<p[1]<y+h*.95]
    if not nav and PLATFORM=="macos" and (w,h)==(1100,788):
        # The second rail control in the verified 1100x788 Mac layout.
        # Require the actual native meeting page after selection.
        nav=[(x+36,y+270)]
    require(len(nav)==1,"unique meeting nav")
    gui.click(*nav[0]);time.sleep(3)
    Screen().save("meeting-selected")
    s=Screen();s.save("home-meeting")
    require(s.find("快速会议") or s.find("加入会议") or s.find("网页版会议"),"meeting page")
    require((args.evidence/"home-meeting.png").is_file(),"meeting home screenshot")
    if PLATFORM=="macos":
        require(s.find("发起会议") and s.find("输入会议号") and not s.find("原生会议暂未开放"),"Mac native meeting entry")
        print("MAC NATIVE MEETING HOME OK (no room created)",flush=True)
        return
    require((s.find("暂未开放") or s.find("网页版可发起")) and not s.find("输入会议号"),"non-Mac must be web-only")
    buttons=[pt for pt in exact_hits(s,("打开网页版会议","在浏览器打开工作区会议")) if gold_at(s,pt)]
    if not buttons:
        buttons=[pt for pt in s.matches("网页版会议") if gold_at(s,pt)]
    if not buttons:
        # The only large gold action within the pale quick meeting card.
        pts=[(xx,yy) for xx in range(x+int(.36*w),x+int(.72*w),12)
             for yy in range(y+int(.18*h),y+int(.52*h),8)
             if gold_at(s,(xx,yy))]
        if pts:
            xs,ys=zip(*pts)
            if 55<max(xs)-min(xs)<220 and 8<max(ys)-min(ys)<80:
                buttons=[((min(xs)+max(xs))//2,(min(ys)+max(ys))//2)]
    require(len(buttons)==1,"unique web meeting action")
    s.save("web-meeting-entry")
    if PLATFORM=="linux":
        profile=Path(os.environ["JIJI_TEST_PROFILE"]+"-"+phase)
        marker=profile/"DevToolsActivePort"
        if phase!="restart":marker.unlink(missing_ok=True)
    clicked=time.monotonic()
    gui.click(*buttons[0])
    deadline=clicked+25
    stage="pages"
    if PLATFORM=="windows":
        import ctypes,psutil
        from pywinauto import Desktop
        sampled=set()
        while time.monotonic()<deadline:
            hwnd=ctypes.windll.user32.GetForegroundWindow()
            pid=ctypes.c_ulong()
            ctypes.windll.user32.GetWindowThreadProcessId(hwnd,ctypes.byref(pid))
            try:
                process=psutil.Process(pid.value).name().lower()
                foreground="client" if pid.value==current_pid else "browser" if process in ("msedge.exe","chrome.exe") else "other"
                if foreground not in sampled:
                    sampled.add(foreground)
                    screenshot=None
                    if foreground in ("client","browser"):
                        actual=Screen()
                        if not actual.find("密码") and ctypes.windll.user32.GetForegroundWindow()==hwnd:
                            screenshot=f"web-after-click-{foreground}.png"
                            actual.image.save(args.evidence/screenshot)
                    append_event(args.evidence/"desktop-web-timeline.jsonl",event="foreground",foreground=foreground,
                                 elapsed_ms=round((time.monotonic()-clicked)*1000),screenshot=screenshot)
                if foreground!="browser":
                    time.sleep(.5);continue
                browser=Desktop(backend="uia").window(handle=hwnd)
                urls=[]
                for control in browser.descendants(control_type="Document")+browser.descendants(control_type="Edit"):
                    try:urls.append(control.iface_value.CurrentValue)
                    except Exception:pass
                count=sum(meeting_target(u) for u in set(urls))
                frame=Screen()
                if count==1 and ((frame.find("会议号") and frame.find("加入")) or (frame.find("meeting code") and frame.find("Join"))):
                    frame.image.save(args.evidence/"web-meeting.png")
                    append_event(args.evidence/"desktop-web-timeline.jsonl",event="confirmed",foreground="browser",target_count=count)
                    print("WINDOWS WEB MEETING OK",flush=True)
                    return
            except (psutil.NoSuchProcess, RuntimeError):
                pass
            time.sleep(.5)
    else:
        while time.monotonic()<deadline:
            if marker.is_file():break
            time.sleep(.3)
        if not marker.is_file():
            try:
                client_bounds()
                Screen().image.save(args.evidence/"web-after-click-client.png")
                append_event(args.evidence/"desktop-web-timeline.jsonl",event="no-browser-readback",foreground="client",
                             screenshot="web-after-click-client.png")
            except Exception:
                append_event(args.evidence/"desktop-web-timeline.jsonl",event="no-browser-readback",foreground="unknown")
            raise RuntimeError("Linux actual browser did not open/readback unavailable")
        port,path=marker.read_text().splitlines()[:2]
        require(port.isdecimal() and re.fullmatch(r"/devtools/browser/[a-f0-9-]+",path),"disposable browser")
        with sync_playwright() as pw:
            browser=pw.chromium.connect_over_cdp(f"ws://127.0.0.1:{port}{path}",timeout=max(1,int((deadline-time.monotonic())*1000)))
            while time.monotonic()<deadline:
                visible=[p for c in browser.contexts for p in c.pages if meeting_target(p.url) and p.evaluate("document.visibilityState")=="visible"]
                for tab in [t for ctx in browser.contexts for t in ctx.pages if urlsplit(t.url).hostname=="l.maplayer.top"]:
                    dest=urlsplit(tab.url)
                    route=next((k for k in ("login","callback","meeting","dashboard","office","docs","cases","settings","welcome","onboarding") if k in dest.path.split("/")),"other")
                    append_event(args.evidence/"desktop-web-timeline.jsonl",event="site",route=route,fragment=bool(dest.fragment),active=tab.evaluate("document.visibilityState")=="visible")
                    if route=="login" and time.monotonic()-clicked>4:
                        sign=tab.get_by_role("button",name=re.compile("^(Sign in|登录)$"))
                        if sign.count()==1 and sign.is_visible() and sign.is_enabled():
                            sign.click(timeout=3000)
                    if not visible and time.monotonic()-clicked>8 and route not in ("login","callback") and not tab.locator('input[type=password]').count():
                        tab.screenshot(path=str(args.evidence/"site-after.png"))
                append_event(args.evidence/"desktop-web-timeline.jsonl",event="browser",target_count=len(visible),
                    pages=[("meeting" if meeting_target(p.url) else "auth" if urlsplit(p.url).hostname in ("auth.maplayer.top","o.maplayer.top") else "workspace" if urlsplit(p.url).hostname=="l.maplayer.top" else "other") for c in browser.contexts for p in c.pages])
                if len(visible)==1:
                    page=visible[0]
                    controls=page.get_by_text(re.compile("加入会议|加入房间|^加入$|^Join$|Join meeting"))
                    pid=subprocess.check_output(["xdotool","getactivewindow","getwindowpid"],text=True).strip()
                    proc_name=Path(f"/proc/{pid}/comm").read_text().strip()
                    if page.get_by_text(re.compile("加入会议|加入房间|^加入$|^Join$|Join meeting")).count():
                        page.screenshot(path=str(args.evidence/"web-meeting-visible.png"))
                    if proc_name in ("chrome","chromium") and any(controls.nth(i).is_visible() for i in range(controls.count())):
                        page.screenshot(path=str(args.evidence/"web-meeting.png"))
                        append_event(args.evidence/"desktop-web-timeline.jsonl",event="confirmed",foreground="browser",target_count=1)
                        print("LINUX WEB MEETING OK",flush=True)
                        return
                time.sleep(.5)
    raise RuntimeError("actual browser meeting page not verified")

def nav_click(label):
    x,y,w,h=client_bounds()
    choices=[p for p in exact_hits(Screen(),(label,)) if x<p[0]<x+min(96,w*.21) and y<p[1]<y+h]
    require(len(choices)==1,"unique actual navigation "+label)
    gui.click(*choices[0]);time.sleep(2)


def time_readback(screen,marker,interval,surface,full_date=False,area=None):
    positions=[p for p in screen.matches(marker) if area is None or area(*p)]
    require(len(positions)==1,"unique time reference in "+surface)
    px,py=positions[0]
    labels=expected_minutes(*interval,"America/Phoenix",full_date)
    utc_labels=expected_minutes(*interval,"UTC",full_date)
    require(labels.isdisjoint(utc_labels),"ambiguous local/UTC test window")
    observed=[]
    for label in labels:
        for x,y in screen.matches(label):
            same_row=(0<=y-py<=64 and any(abs(y-yy)<14 for _,yy in screen.matches("确认时间"))) if full_date else abs(y-py)<70
            if same_row and abs(x-px)<500 and (area is None or area(x,y)):
                observed.append(label)
    require(len(set(observed))==1 and not screen.find("UTC") and not screen.find("时间未确认"),
            "expected actual local timestamp not witnessed: "+surface)
    screen.save("timezone-"+surface)
    require((args.evidence/("timezone-"+surface+".png")).is_file(),"time screenshot")
    append_event(args.evidence/"time-timeline.jsonl",event="time-readback",surface=surface,
                 local_label=observed[0],expected_local=sorted(labels),expected_utc=sorted(utc_labels),zone="America/Phoenix")


def search_header_icon():
    # Match the actual shipped Lucide search glyph in the real installed app
    # header. No fixture/debug API or arbitrary coordinate click. The subsequent
    # history title/input/results are independent required UI evidence.
    from PIL import Image,ImageChops
    asset=Path(__file__).resolve().parents[2]/"native-client/assets/icons/search.svg"
    svg=asset.read_bytes().replace(b"currentColor",b"#484c55")
    data=subprocess.check_output(["convert","-background","none","svg:-","-resize","20x20","png:-"],input=svg)
    icon=Image.open(io.BytesIO(data)).convert("RGBA").getchannel("A").point(lambda a:255 if a>70 else 0)
    box=icon.getbbox()
    require(box,"search glyph template")
    expected=icon.crop(box).resize((24,24)).point(lambda a:255 if a>100 else 0)
    s=Screen()
    x,y,w,h=client_bounds()
    scale=s.scale*2
    rect=tuple(round(v/scale) for v in (x+w*.58,y+14,x+w-14,y+min(110,h*.18)))
    crop=s.image.crop(rect).convert("L").point(lambda v:255 if v<145 else 0)
    # Connected components of dark strokes. Match only an actual glyph-sized
    # component to the SVG silhouette; reject absent or ambiguous results.
    cw,ch=crop.size
    pix=crop.load()
    visited=set();candidates=[]
    for cy in range(ch):
        for cx in range(cw):
            if not pix[cx,cy] or (cx,cy) in visited:continue
            stack=[(cx,cy)];visited.add((cx,cy));points=[]
            while stack:
                sx,sy=stack.pop();points.append((sx,sy))
                for xx in range(max(0,sx-1),min(cw,sx+2)):
                    for yy in range(max(0,sy-1),min(ch,sy+2)):
                        if pix[xx,yy] and (xx,yy) not in visited:
                            visited.add((xx,yy));stack.append((xx,yy))
            xa,ya=min(p[0] for p in points),min(p[1] for p in points)
            xb,yb=max(p[0] for p in points)+1,max(p[1] for p in points)+1
            if not (12<=xb-xa<=27 and 12<=yb-ya<=27):continue
            actual=crop.crop((xa,ya,xb,yb)).resize((24,24)).point(lambda a:255 if a>100 else 0)
            intersection=sum(1 for v in ImageChops.darker(expected,actual).getdata() if v)
            union=sum(1 for v in ImageChops.lighter(expected,actual).getdata() if v)
            if union:
                candidates.append((intersection/union,(round((rect[0]+(xa+xb)/2)*scale),round((rect[1]+(ya+yb)/2)*scale))))
    candidates.sort(reverse=True)
    require(candidates and candidates[0][0]>=.48 and (len(candidates)==1 or candidates[0][0]-candidates[1][0]>=.08),"unique actual chat search glyph")
    gui.click(*candidates[0][1])


def peer_title():
    s=Screen()
    x,y,w,h=client_bounds()
    names=("1230"+partner,"测试"+partner)
    hits=[p for name in names for p in s.matches(name) if x+w*.34<p[0]<x+w*.77 and y<p[1]<y+min(125,h*.24)]
    require(len(set(hits))==1,"unique actual conversation title")
    gui.click(*hits[0])


def open_private_chat():
    nav_click("消息")
    s=Screen()
    if s.find("输入关键词") or s.find("会话文件"):
        nav_click("文件")
        nav_click("消息")
        s=Screen()
        require(not s.find("输入关键词") and not s.find("会话文件"),"real sidebar closed before private chat")
    if s.find(COMPOSE):return
    x,y,w,h=client_bounds()
    hits=[p for name in ("1230"+partner,"测试"+partner) for p in s.matches(name)
          if x+w*.05<p[0]<x+w*.40 and y+h*.10<p[1]<y+h*.9]
    require(len(set(hits))==1,"unique private session")
    gui.click(*hits[0])
    wait(COMPOSE,20)


def verify_message_times(outgoing,interval):
    from datetime import datetime
    actual=datetime.now().astimezone()
    offset=actual.utcoffset()
    require(os.getenv("TZ")=="America/Phoenix" and offset and int(offset.total_seconds())==-7*3600,
            "actual non-UTC Linux process timezone")
    append_event(args.evidence/"time-timeline.jsonl",event="device-zone",zone="America/Phoenix",offset_seconds=int(offset.total_seconds()))
    s=wait(outgoing,20)
    x,y,w,h=client_bounds()
    thread=lambda xx,yy:x+w*.35<xx<x+w and y+h*.08<yy<y+h*.87
    listing=lambda xx,yy:x+w*.04<xx<x+w*.38 and y+h*.08<yy<y+h*.85
    time_readback(s,outgoing,interval,"message",area=thread)
    # The Linux participant sends after the peer; the latest preview is this
    # precise known new-build message. Verify its local list timestamp too.
    time_readback(s,outgoing,interval,"session-list",area=listing)
    search_header_icon()
    s=wait("输入关键词",15)
    search_field=s.find("输入关键词")
    require(search_field,"actual search field")
    s.click("输入关键词");gui.write(outgoing,interval=.06)
    deadline=time.monotonic()+30
    while time.monotonic()<deadline:
        s=Screen()
        x,y,w,h=client_bounds()
        sidebar=lambda xx,yy:x+w*.60<xx<x+w and search_field[1]+20<yy<y+h*.9
        try:
            time_readback(s,outgoing,interval,"history",area=sidebar)
            break
        except RuntimeError:
            time.sleep(.5)
    else:raise RuntimeError("local history time readback")
    open_private_chat()


def verify_file_times(confirmations):
    # Only completed, byte-verified private transfers are eligible; no
    # open/download action and no group file capability.
    def both_visible(prefix,area,deadline):
        while time.monotonic()<deadline:
            screen=Screen()
            try:
                for sender,interval in confirmations.items():
                    time_readback(screen,"zz-test-"+sender+"-"+args.nonce+".bin",interval,prefix+sender,True,area)
                return
            except RuntimeError:
                time.sleep(.5)
        raise RuntimeError("both confirmed file times not visible: "+prefix)
    peer_title()
    s=wait("会话文件",20)
    s.click("会话文件")
    x,y,w,h=client_bounds()
    sidebar=lambda xx,yy:x+w*.60<xx<x+w and y+65<yy<y+h
    both_visible("conversation-file-",sidebar,time.monotonic()+25)
    nav_click("文件")
    x,y,w,h=client_bounds()
    file_area=lambda xx,yy:x+w*.20<xx<x+w and y+h*.08<yy<y+h
    both_visible("file-main-",file_area,time.monotonic()+25)
    open_private_chat()

def new_build_private_time_round():
    global verified_saved_files
    # One known current-build message per peer, deliberately ordered so the
    # Linux sender's actual event is the last session-list preview.
    outgoing=("54" if role=="a" else "65")+args.nonce
    incoming=("65" if role=="a" else "54")+args.nonce
    if role=="a":wait(incoming,65)
    s=wait(COMPOSE,35)
    s.click(COMPOSE);gui.write(outgoing,interval=.07)
    started=time.time();gui.press("enter")
    s=wait(outgoing,45)
    s=wait(COMPOSE,20)
    interval=(started,time.time())
    x,y,w,h=client_bounds()
    composer=s.find(COMPOSE)
    require(composer and len([p for p in s.matches(outgoing) if x+w*.34<p[0]<x+w and y<p[1]<composer[1]-22])==1
            and not s.find("发送失败"),"actual new-build message bubble")
    if role=="b":wait(incoming,65)
    else:verify_message_times(outgoing,interval)
    confirmations,verified_saved_files=transfer_pair()
    if role=="a":
        verify_file_times(confirmations)
        # Release the peer only after the real time/file readback, using the
        # same legitimate private chat UI rather than a backend operation.
        s=wait(COMPOSE,20)
        s.click(COMPOSE);gui.write("76"+args.nonce,interval=.07);gui.press("enter")
        wait("76"+args.nonce,45)
    else:
        wait("76"+args.nonce,240)
    for path,digest in verified_saved_files.items():
        require(hashlib.sha256(path.read_bytes()).hexdigest()==digest,"saved file preserved")

def finish():
    global stage
    stage="workspace"
    for fn in [clear_account]+([] if PLATFORM=="windows" and os.getenv("REVIEW")=="desktop" else [meeting,logout] if PLATFORM=="windows" else [meeting]):
        try:fn()
        except Exception as ex:
            print("CHECK STOP",fn.__name__,type(ex).__name__,[f.lineno for f in traceback.extract_tb(ex.__traceback__) if f.filename==__file__],flush=True)
            fail.append(fn.__name__)
            Screen().save(fn.__name__+"-stop")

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
        wait(LOGIN,35).save("open")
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
            mac_authenticate(account)
            from AppKit import NSRunningApplication
            NSRunningApplication.runningApplicationWithProcessIdentifier_(proc.pid).activateWithOptions_(3)
            time.sleep(2)
        if group:(home.parent/("auth-"+role)).touch()
        if role=="a":sync("login",False)
        stage="workspace"
        print(phase,role,"callback",flush=True)
        marker=chat.parent/".local-chat-notice-dismissed"
        if phase in ("restart","reboot"):print("NOTICE retained",role,marker.is_file(),flush=True)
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
                for target in ("吉吉cand测试a","cand测试a","cand1230a"):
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
        if phase=="restart":
            append_event(args.evidence/"clear-timeline.jsonl",event="actual-workspace-default",
                         width=default_bounds[2],height=default_bounds[3])
            Screen().save("actual-workspace-default")
            require((args.evidence/"actual-workspace-default.png").is_file(),"default work-area screenshot")
        if PLATFORM=="windows":
            windows_client(True).maximize()
            time.sleep(2)
        if phase=="restart" and partner=="b":
            require(before==snapshot(),"archive changed")
            print("CIPHERTEXT PRESERVED, CROSS-SIGN AUTHORIZATION MANUAL",role,flush=True)
            if PLATFORM=="macos":
                if s.find("关闭连接设置"):s.click("关闭连接设置");time.sleep(3)
                finish()
            return
        stage="invite"
        if os.getenv("PHONE")=="true":
            for _ in range(500):
                if (Path(os.environ["RUNNER_TEMP"])/("failed-"+phase)).exists():raise RuntimeError("peer stopped")
                if (Path(os.environ["RUNNER_TEMP"])/("phone-"+phase)).exists():break
                time.sleep(1)
            else:raise RuntimeError("phone not ready")
        sync("ready")
        s.click("使用会议中继" if paired else "连接团队会话")
        if os.getenv("PHONE")=="true":
            wait("邀请此成员",55,True)
            (Path(os.environ["RUNNER_TEMP"])/("linux-"+phase)).touch()
        if role=="a" and os.getenv("PHONE")!="true":
            time.sleep(78 if paired and partner=="b" else 12)
            s=wait("邀请此成员",45,True)
            s.save("members")
            for label in ("cand测试"+partner,"cand1230"+partner,"测试"+partner,"1230"+partner):
                if s.find(label):
                    s.click("邀请此成员",label);break
            else:raise RuntimeError("member")
        else:
            s=wait("查看邀请详情",165,True)
            s.save("invitation")
            s.click("查看邀请详情")
            if PLATFORM=="macos":
                time.sleep(3)
                s=Screen()
                s.save("confirm")
                require(any(s.find(n) for n in ("cand1230a","1230a","测试a")),"sender")
                # Confirm buttons have the same 112x32 shape and an 8px gap.
                im=s.image.convert("RGB")
                step=s.scale*2
                def gold(x,y):
                    r,g,b=im.getpixel((round(x/step),round(y/step)))
                    return r>228 and 175<g<240 and b<124
                choices=[]
                for y in range(200,gui.size().height-10,3):
                    for x in range(66,gui.size().width-198,3):
                        if gold(x-43,y) and gold(x+43,y) and not gold(x+60,y) and gold(x+77,y) and gold(x+163,y) and not gold(x-61,y):
                            choices.append((x,y))
                require(choices and choices[-1][1]-choices[0][1]<40,"two invite controls")
                gui.click(*choices[len(choices)//2])
            elif PLATFORM=="windows" and phase!="old":
                time.sleep(4)
                s=Screen()
                require(any(s.find(n) for n in ("cand1230a","1230a","测试a")),"sender")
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
                require(any(s.find(n+sender) for n in ("cand测试","cand1230","测试","1230")),"sender")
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
        if phase not in ("old","old_restart"):
            time.sleep(7)
            s=Screen();s.save("accepted")
            if s.find("关闭连接设置"):s.click("关闭连接设置")
        s=wait(COMPOSE,80,True);s.save("connected")
        if phase=="old_restart":
            time.sleep(10)
            s=Screen();s.save("after-reconnect")
            assert not s.find("3223456789") and not s.find("8423456789")
            print("OLD_REOPEN",role,"prior messages absent",flush=True)
        if phase in ("restart","reboot"):
            for text in ["32"+os.environ["ROUND"],"84"+os.environ["ROUND"]]:require(s.find(text),"missing restart")
            print("RESTORED",role,flush=True)
            outgoing=("54" if role=="a" else "65")+args.nonce
            incoming=("65" if role=="a" else "54")+args.nonce
            if role=="a":wait(incoming,110)
            s=wait(COMPOSE,30);s.click(COMPOSE);gui.write(outgoing,interval=.07);gui.press("enter")
            s=wait(incoming,75);time.sleep(2);s=Screen();s.save("build7-both")
            require(s.find(outgoing) and s.find(incoming) and not s.find("发送失败"),"build7 exchange")
            print("BOTH BUILD7",role,flush=True)
            if PLATFORM=="windows":
                from windows7 import matrix
                app=windows_client(True)
                matrix(app,args.evidence,"private")
                matrix(app,args.evidence,"file")
                app.maximize();time.sleep(2)
                panel=header()
                require(panel.find("关闭账号面板") or panel.find("退出登录"),"account open")
                matrix(app,args.evidence,"account")
                app.maximize();time.sleep(2)
                s=Screen()
                if s.find("关闭账号面板"):
                    s.click("关闭账号面板");time.sleep(2)
                    s=Screen()
                    hits=[pt for pt in s.matches("在线群聊") if pt[0]<gui.size().width*.40]
                    if len(hits)==1:
                        gui.click(*hits[0]);time.sleep(2)
                        matrix(app,args.evidence,"group-filter")
                meeting()
            elif os.getenv("PHONE")!="true":
                meeting()
                time.sleep(70)
            else:time.sleep(25 if os.getenv("PHONE")=="true" else 105)
            return
        outgoing=("32" if role=="a" else "84")+args.nonce
        incoming=("84" if role=="a" else "32")+args.nonce
        s.click(COMPOSE);gui.write(outgoing,interval=.07);time.sleep(2)
        if phase in ("old","old_restart"):
            for _ in range(26):
                draft=Screen()
                buttons=[xy for xy in draft.action_buttons(True) if 0<xy[1]-s.find(COMPOSE)[1]<150]
                if len(buttons)==1:break
                time.sleep(1)
            else:raise RuntimeError("send disabled")
            draft.save("draft")
            gui.click(*buttons[0])
        else:
            Screen().save("draft")
            gui.press("enter")
        s=wait(incoming,60);s.save("both")
        require(s.find(outgoing) and not s.find("发送失败"),"delivery")
        print("BOTH",phase,role,flush=True)
        if phase=="seed" and os.getenv("REVIEW")=="remaining":
            if PLATFORM=="windows":
                from windows7 import matrix
                app=windows_client(True)
                matrix(app,args.evidence,"private")
                matrix(app,args.evidence,"file")
                app.maximize();time.sleep(2)
                panel=header()
                panel.save("account-open-check")
                matrix(app,args.evidence,"account")
                app.maximize();time.sleep(2)
                s=Screen()
                if s.find("关闭账号面板"):
                    s.click("关闭账号面板");time.sleep(2)
                    s=Screen()
                    hits=[pt for pt in s.matches("在线群聊") if pt[0]<gui.size().width*.40]
                    if len(hits)==1:
                        gui.click(*hits[0]);time.sleep(2)
                        matrix(app,args.evidence,"group-filter")
                meeting()
            else:time.sleep(185)
            return
        if phase=="seed":
            time.sleep(8);audit()
            return
        if os.getenv("PHONE")=="true":time.sleep(35)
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
        if proc.poll() is None:proc.terminate();proc.wait(15)
        if group:
            append_event(args.evidence/"group-timeline.jsonl",role=role,event="client-exited",alive=alive_roles(Path(os.environ["RUNNER_TEMP"])))
        audit()
        if group and not complete and group_outcome=="success":
            raise RuntimeError("group final evidence incomplete")
fail=[]
def snapshot():
    return {x.relative_to(chat):hashlib.sha256(x.read_bytes()).digest() for x in chat.rglob("*") if x.is_file() and (x.suffix in (".file",".json") or x.name==".vault")}
for phase in (["group"] if group else ["seed"] if partner=="b" or os.getenv("REVIEW")=="remaining" else ["new","restart"]):
    args=SimpleNamespace(role=role,nonce=os.environ["ROUND"],evidence=Path("evidence")/role/phase)
    args.evidence.mkdir(parents=True)
    source=Path("old" if phase=="new" and PLATFORM=="windows" else "packages")
    digest=(source/"SHA256SUMS.txt").read_text().split()[0].lower()
    print("PACKAGE",phase,role,digest,flush=True)
    if phase=="restart":
        before=snapshot()
        require(len(before)>=3 and (chat/".vault").is_file(),"no prior archive")
    exe=install(source,where,digest)
    if phase=="restart":require(snapshot()==before,"install altered history")
    audit()
    try:scenario(exe)
    except Exception:fail.append(phase)
    sync("end")
    time.sleep(4)
print("failed stages",fail)
sys.exit(bool(fail))
